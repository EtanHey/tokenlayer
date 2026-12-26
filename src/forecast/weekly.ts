#!/usr/bin/env bun
// The weekly backtest of the dashboard's hour-of-week prediction (launchd: com.tokenlayer.forecast, docs/forecast.md).
// Reads 30 days of numeric meter history (SELECT only), replays the #294 evaluator at every hourly origin, and writes
// one compact score file the dashboard shows per meter. A failed run never replaces the last valid file; it appends a
// dated failure line instead. Output holds aggregates only: no readings, no addresses, no raw errors.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { mature, parseExport, planSeries, scoreSeries, type Row, type Series } from "../../scripts/forecast-backtest/evaluate";
import { HOUR, WINDOW_DAYS } from "./seasonal";
import { claudeObservation, claudeSQL, groupObservations, vendorObservation, vendorSQL, type ClaudeRow, type VendorRow } from "./history";
import { HORIZONS, forecastDir, runsFile, scoresFile, type HorizonScore, type ScoreFile, type SeriesScore } from "./scores";

export { WINDOW_DAYS } from "./seasonal";
export { claudeSQL, vendorSQL } from "./history";
const DAY = 24 * HOUR;
type Query = { queryJSON<T>(sql: string): Promise<T[]> };

/** The dashboard key and the evaluator's meter name for one vendor_usage series. An M1 meter kept apart (`codex-m1`,
 * src/dashboard/vendor-history.ts) is the same kind of meter. Its key keeps the suffix, so its readings stay its own. */
export function vendorMeter(vendor: string, window: string | null): { key: string; provider: Series["provider"]; meter: string } | null {
  const w = window ?? "other";
  const binding = (p: Series["provider"]) => ({ key: `${vendor}/${w}`, provider: p,
    meter: `binding-${["5h", "7d", "30d", "monthly"].includes(w) ? w : "other"}` });
  const kind = vendor.replace(/-m1$/, "");
  if (kind === "codex" || kind === "cursor") return binding(kind);
  const agy = /^antigravity-(gemini|other)-(weekly|5h)$/.exec(vendor);
  if (agy) return { key: `${vendor}/${w}`, provider: "antigravity", meter: `${agy[1]}-${agy[2]}` };
  const pool = /^antigravity-(gemini|other)$/.exec(kind);
  if (pool) return { key: `${vendor}/${w}`, provider: "antigravity", meter: pool[1]! };
  if (kind === "antigravity") return binding("antigravity");
  return null;
}

/** The evaluator's envelope, and which dashboard key each series is. Segments are local ordinals, never hashes. */
export async function exportHistory(ch: Query, cutoff: number) {
  const from = cutoff - WINDOW_DAYS * DAY + 1;
  const [claude, vendors] = await Promise.all([
    ch.queryJSON<ClaudeRow>(claudeSQL(from, cutoff)),
    ch.queryJSON<VendorRow>(vendorSQL(from, cutoff)),
  ]);
  const groups = new Map<string, { provider: Series["provider"]; meter: string; qualified: boolean; rows: Row[] }>();
  const add = (key: string, provider: Series["provider"], meter: string, qualified: boolean, rows: Row[]) =>
    groups.set(key, { provider, meter, qualified, rows });
  for (const [key, rows] of groupObservations(claude, r => `claude/${r.meter}/${r.credential}`, r => claudeObservation(r, cutoff)))
    add(key, "claude", key.split("/")[1]!, true, rows);
  const meters = new Map<string, ReturnType<typeof vendorMeter>>();
  for (const [key, rows] of groupObservations(vendors, r => {
    const m = vendorMeter(r.vendor, r.window);
    if (m) meters.set(m.key, m);
    return m?.key ?? null;
  }, vendorObservation)) add(key, meters.get(key)!.provider, meters.get(key)!.meter, false, rows);
  const ordinals = new Map<string, number>(), keys: string[] = [], qualified: boolean[] = [];
  const series: Series[] = [];
  for (const [key, g] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const rows = g.rows.filter(r => r.at >= from && r.at < cutoff);
    if (!rows.length) continue;
    const id = `${g.provider}/${g.meter}`, segment = (ordinals.get(id) ?? 0) + 1;
    ordinals.set(id, segment);
    series.push({ provider: g.provider, meter: g.meter, segment, start: rows[0]!.at, end: cutoff, rows });
    keys.push(key); qualified.push(g.qualified);
  }
  return { envelope: parseExport({ cutoff, series }), keys, qualified };
}

const round = (n: number | null | undefined, d = 2) => n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d;
const share = (a: number, b: number) => round(b ? a / b : null, 3);
/** One meter's error per horizon from the evaluator's cells: separate eligible, target, predicted and matched counts,
 * and the hour-of-week and pace errors on the same paired targets. */
export function summarize(s: Series, qualified: boolean): SeriesScore {
  const plan = planSeries(s), cells = scoreSeries(s, plan);
  const horizons = Object.fromEntries(HORIZONS.map(h => {
    const c = cells.find(x => x.horizon === h)!;
    const seasonal = c.available.seasonal, vs = c.seasonalVsPace;
    const predicted = plan.tickets.filter(t => t.horizon === h && mature(t, s) && t.forecast.seasonal !== null).length;
    const pace = [vs.mae.pace1, vs.mae.pace3, vs.mae.pace6].map(x => vs.n ? round(x) : null);
    const known = pace.filter((x): x is number => x !== null);
    const score: HorizonScore = { eligible: c.eligible, targets: c.labeled, predicted, n: seasonal.n, mae: round(seasonal.mae),
      target_coverage: share(c.labeled, c.eligible), prediction_coverage: share(seasonal.n, c.labeled),
      paired: vs.n, paired_mae: vs.n ? round(vs.mae.seasonal) : null,
      pace1_mae: pace[0]!, pace3_mae: pace[1]!, pace6_mae: pace[2]!, pace_mae: known.length ? Math.min(...known) : null,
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

/**
 * One weekly run. It succeeds only when the new score file is in place AND its receipt line is appended; the receipt
 * is the commit point. If anything fails, including the receipt append after the file was replaced, the previous
 * score file is put back (or the new one removed when there was none), a failure line is attempted, and the run
 * reports failure. So the file the dashboard reads and the run's reported result always agree.
 */
export async function weeklyRun(o: { ch: Query; dir?: string; now?: number }): Promise<{ ok: boolean; series: number }> {
  const dir = o.dir ?? forecastDir(), now = o.now ?? Date.now();
  const cutoff = Math.floor(now / HOUR) * HOUR;
  const path = scoresFile(dir);
  let stage = "read", previous: string | null | undefined;
  try {
    const { envelope, keys, qualified } = await exportHistory(o.ch, cutoff);
    stage = "score";
    const series: Record<string, SeriesScore> = {};
    envelope.series.forEach((s, i) => { series[keys[i]!] = summarize(s, qualified[i]!); });
    stage = "write";
    const file: ScoreFile = { version: 2, method: "hour-of-week", scored_at: new Date(now).toISOString(),
      cutoff: new Date(cutoff).toISOString(), window_days: WINDOW_DAYS, series };
    previous = existsSync(path) ? readFileSync(path, "utf8") : null;
    writeAtomic(path, JSON.stringify(file) + "\n");
    stage = "receipt";
    appendFileSync(runsFile(dir), JSON.stringify({ at: file.scored_at, ok: true, series: keys.length }) + "\n", { mode: 0o600 });
    return { ok: true, series: keys.length };
  } catch {
    // Put the last valid result back before saying anything else.
    if (previous !== undefined) try {
      if (previous === null) rmSync(path, { force: true }); else writeAtomic(path, previous);
    } catch { stage = `${stage}-restore`; }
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
