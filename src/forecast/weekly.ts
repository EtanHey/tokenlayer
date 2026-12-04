#!/usr/bin/env bun
// The weekly backtest of the dashboard's hour-of-week prediction (launchd: com.tokenlayer.forecast, docs/forecast.md).
// Reads 30 days of numeric meter history (SELECT only), replays the #294 evaluator at every hourly origin, and writes
// one compact score file the dashboard shows per meter. A failed run never replaces the last valid file; it appends a
// dated failure line instead. Output holds aggregates only: no readings, no addresses, no raw errors.
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseExport, planSeries, scoreSeries, type Row, type Series } from "../../scripts/forecast-backtest/evaluate";
import { HOUR } from "./seasonal";
import { HORIZONS, forecastDir, runsFile, scoresFile, type HorizonScore, type ScoreFile, type SeriesScore } from "./scores";

export const WINDOW_DAYS = 30;
const DAY = 24 * HOUR;
type Query = { queryJSON<T>(sql: string): Promise<T[]> };

/** Every Claude reading in the window, at its own clock, with its earliest receipt (when it was known). */
export const claudeSQL = (from: number, cutoff: number) => `SELECT credential, w.1 AS meter, toUnixTimestamp64Milli(ts) AS at,
 argMin(toFloat64OrNull(ratelimit[w.2]), ingested_at) AS u, argMin(ratelimit[w.3], ingested_at) AS reset,
 toUnixTimestamp64Milli(min(ingested_at)) AS available
 FROM tokenlayer.proxy_usage
 ARRAY JOIN [('weekly', 'anthropic-ratelimit-unified-7d-utilization', 'anthropic-ratelimit-unified-7d-reset'),
 ('fable', 'anthropic-ratelimit-unified-7d_oi-utilization', 'anthropic-ratelimit-unified-7d_oi-reset')] AS w
 WHERE ts >= fromUnixTimestamp64Milli(${from}) AND ts < fromUnixTimestamp64Milli(${cutoff})
 AND provider = 'claude' AND mapContains(ratelimit, w.2)
 GROUP BY credential, meter, ts ORDER BY credential, meter, at SETTINGS max_execution_time=60`;
/** Codex, Grok Build and Antigravity readings. The table keeps no receipt time, so these replays are estimates. */
export const vendorSQL = (from: number, cutoff: number) => `SELECT vendor, window, toUnixTimestamp64Milli(observed_at) AS at,
 pct, toUnixTimestamp64Milli(reset_at) AS reset
 FROM tokenlayer.vendor_usage FINAL
 WHERE observed_at >= fromUnixTimestamp64Milli(${from}) AND observed_at < fromUnixTimestamp64Milli(${cutoff})
 AND pct BETWEEN 0 AND 100
 ORDER BY vendor, window, at SETTINGS max_execution_time=60`;

const toMs = (v: unknown) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 1e11 ? n : n * 1000;
};
/** The dashboard key and the evaluator's meter name for one vendor_usage series. */
export function vendorMeter(vendor: string, window: string | null): { key: string; provider: Series["provider"]; meter: string } | null {
  const w = window ?? "other";
  const binding = (p: Series["provider"]) => ({ key: `${vendor}/${w}`, provider: p,
    meter: `binding-${["5h", "7d", "30d", "monthly"].includes(w) ? w : "other"}` });
  if (vendor === "codex" || vendor === "cursor") return binding(vendor);
  const agy = /^antigravity-(gemini|other)-(weekly|5h)$/.exec(vendor);
  if (agy) return { key: `${vendor}/${w}`, provider: "antigravity", meter: `${agy[1]}-${agy[2]}` };
  const pool = /^antigravity-(gemini|other)$/.exec(vendor);
  if (pool) return { key: `${vendor}/${w}`, provider: "antigravity", meter: pool[1]! };
  if (vendor === "antigravity") return binding("antigravity");
  return null;
}

/** Keep the earliest-known version of each timestamp; drop a timestamp whose versions disagree at one receipt. */
function dedupe(rows: Row[]): Row[] {
  rows.sort((a, b) => a.at - b.at || a.available - b.available);
  const out: Row[] = [];
  for (let i = 0; i < rows.length;) {
    let j = i + 1, tied = false;
    while (j < rows.length && rows[j]!.at === rows[i]!.at) {
      if ((rows[j]!.pct !== rows[i]!.pct || rows[j]!.reset !== rows[i]!.reset) && rows[j]!.available === rows[i]!.available) tied = true;
      j++;
    }
    if (!tied) out.push(rows[i]!);
    i = j;
  }
  return out;
}

/** The evaluator's envelope, and which dashboard key each series is. Segments are local ordinals, never hashes. */
export async function exportHistory(ch: Query, cutoff: number) {
  const from = cutoff - WINDOW_DAYS * DAY + 1;
  const [claude, vendors] = await Promise.all([
    ch.queryJSON<{ credential: string; meter: string; at: number; u: number | null; reset: unknown; available: number }>(claudeSQL(from, cutoff)),
    ch.queryJSON<{ vendor: string; window: string | null; at: number; pct: number; reset: unknown }>(vendorSQL(from, cutoff)),
  ]);
  const groups = new Map<string, { provider: Series["provider"]; meter: string; qualified: boolean; rows: Row[] }>();
  const add = (key: string, provider: Series["provider"], meter: string, qualified: boolean, row: Row) => {
    const g = groups.get(key) ?? { provider, meter, qualified, rows: [] };
    g.rows.push(row);
    groups.set(key, g);
  };
  for (const r of claude) {
    const at = Number(r.at), available = Number(r.available), pct = r.u === null ? NaN : Number(r.u) * 100;
    if (!/^[a-f0-9]{16}$/.test(r.credential) || (r.meter !== "weekly" && r.meter !== "fable") ||
        !Number.isSafeInteger(at) || !Number.isFinite(pct) || pct < 0 || pct > 100) continue;
    add(`claude/${r.meter}/${r.credential}`, "claude", r.meter, true,
      { at, available: Math.min(cutoff, Math.max(at, available)), pct, reset: toMs(r.reset) });
  }
  for (const r of vendors) {
    const m = vendorMeter(r.vendor, r.window), at = Number(r.at), pct = Number(r.pct);
    if (!m || !Number.isSafeInteger(at) || !Number.isFinite(pct)) continue;
    add(m.key, m.provider, m.meter, false, { at, available: at, pct, reset: toMs(r.reset) });
  }
  const ordinals = new Map<string, number>(), keys: string[] = [], qualified: boolean[] = [];
  const series: Series[] = [];
  for (const [key, g] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const rows = dedupe(g.rows.filter(r => r.at >= from && r.at < cutoff));
    if (!rows.length) continue;
    const id = `${g.provider}/${g.meter}`, segment = (ordinals.get(id) ?? 0) + 1;
    ordinals.set(id, segment);
    series.push({ provider: g.provider, meter: g.meter, segment, start: rows[0]!.at, end: cutoff, rows });
    keys.push(key); qualified.push(g.qualified);
  }
  return { envelope: parseExport({ cutoff, series }), keys, qualified };
}

const round = (n: number | null | undefined, d = 2) => n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d;
/** One meter's seasonal error per horizon, from the evaluator's cells. */
export function summarize(s: Series, qualified: boolean): SeriesScore {
  const cells = scoreSeries(s, planSeries(s));
  const horizons = Object.fromEntries(HORIZONS.map(h => {
    const c = cells.find(x => x.horizon === h)!;
    const seasonal = c.available.seasonal, vs = c.seasonalVsPace;
    const paces = [vs.mae.pace1, vs.mae.pace3, vs.mae.pace6].filter((x): x is number => x !== null && x !== undefined);
    const score: HorizonScore = { n: seasonal.n, mae: round(seasonal.mae), coverage: round(c.eligible ? seasonal.n / c.eligible : null, 3),
      pace_mae: round(vs.n && paces.length ? Math.min(...paces) : null), paired: vs.n,
      completed_cycles: c.cycles.filter(x => x.completed && x.available.seasonal.n > 0).length };
    return [h, score];
  })) as SeriesScore["horizons"];
  return { qualified, observations: s.rows.length, horizons };
}

function writeAtomic(path: string, data: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, path);
}

/** One weekly run. On success the score file is replaced whole; on failure it is left as it was. */
export async function weeklyRun(o: { ch: Query; dir?: string; now?: number }): Promise<{ ok: boolean; series: number }> {
  const dir = o.dir ?? forecastDir(), now = o.now ?? Date.now();
  const cutoff = Math.floor(now / HOUR) * HOUR;
  let stage = "read";
  try {
    const { envelope, keys, qualified } = await exportHistory(o.ch, cutoff);
    stage = "score";
    const series: Record<string, SeriesScore> = {};
    envelope.series.forEach((s, i) => { series[keys[i]!] = summarize(s, qualified[i]!); });
    stage = "write";
    const file: ScoreFile = { version: 1, method: "hour-of-week", scored_at: new Date(now).toISOString(),
      cutoff: new Date(cutoff).toISOString(), window_days: WINDOW_DAYS, series };
    writeAtomic(scoresFile(dir), JSON.stringify(file) + "\n");
    appendFileSync(runsFile(dir), JSON.stringify({ at: file.scored_at, ok: true, series: keys.length }) + "\n", { mode: 0o600 });
    return { ok: true, series: keys.length };
  } catch {
    // Error text can carry query fragments or values: record only the stage.
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      appendFileSync(runsFile(dir), JSON.stringify({ at: new Date(now).toISOString(), ok: false, stage }) + "\n", { mode: 0o600 });
    } catch { /* nothing more to record */ }
    return { ok: false, series: 0 };
  }
}

if (import.meta.main) {
  const { writeOut, installErrorHandlers, registerSecrets } = await import("../lib/egress");
  installErrorHandlers();
  const { ClickHouse } = await import("../lib/clickhouse");
  const { loadEnvFiles } = await import("../lib/env");
  const files = (process.env.TOKENLAYER_ENV_FILES ?? "").split(":").filter(Boolean);
  const env = loadEnvFiles(files);
  registerSecrets(env); // anything printed passes the redaction choke point, the loaded passwords included
  const r = await weeklyRun({ ch: ClickHouse.fromEnv(env) });
  writeOut(JSON.stringify({ at: new Date().toISOString(), ok: r.ok, series: r.series }));
  process.exitCode = r.ok ? 0 : 1;
}
