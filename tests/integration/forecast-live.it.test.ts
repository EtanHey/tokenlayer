// The dashboard's live forecast reads on a real local ClickHouse (synthetic rows only): the lossless subset gives the
// same line as every raw reading, including an intrahour drop, a reset and repeated values; the incremental top-up
// equals a full read; and the weekly job publishes from the same tables.
import { afterAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, test } from "../support/clickhouse-gate";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { applySchema } from "../../src/lib/schema";
import { claudeLiveSQL, claudeObservation, claudeSQL, groupObservations, liveClaudeHistory, vendorLiveSQL, vendorObservation, vendorSQL } from "../../src/forecast/history";
import { FRESH_MINUTES, HOUR, MIN, historyFrom, seasonalPath, type SeasonalPath } from "../../src/forecast/seasonal";
import { weeklyRun } from "../../src/forecast/weekly";
import { readScores } from "../../src/forecast/scores";
import { meter } from "../forecast/fixtures";

let local: LocalClickHouse;
const dir = mkdtempSync(join(tmpdir(), "tl-forecast-live-"));
const now = Math.floor(Date.now() / MIN) * MIN - 30_000;
const dt = (t: number) => new Date(t).toISOString().replace("T", " ").replace("Z", "");
const A = "aaaaaaaaaaaaaaaa";
const insertClaude = (rows: { at: number; pct: number; reset: number | null }[], lag = 15_000, id = "x", credential = A) =>
  local.client.insert("proxy_usage", rows.map((r, i) => ({ credential, provider: "claude", execution_id: `synthetic-${id}-${i}`, hub: "it",
    ts: dt(r.at), ingested_at: dt(r.at + lag), ratelimit: {
      "anthropic-ratelimit-unified-7d-utilization": (Math.round(r.pct) / 100).toFixed(2),
      "anthropic-ratelimit-unified-7d-reset": r.reset === null ? "" : String(r.reset / 1000) } })));
beforeAll(async () => {
  local = await startLocalClickHouse({ prepare: applySchema });
  // One reading a minute for 31 days, values rounded to whole percents (many repeats), a weekly reset, and in every
  // earlier week a 10-minute dip in the same hour (an intrahour drop the forecast must see).
  const raw = meter({ from: now - 31 * 24 * HOUR, to: now - MIN, everyMin: 1, firstReset: now + 30 * HOUR });
  const dipped = raw.map(r => (Math.floor(r.at / MIN) % (168 * 60)) === (Math.floor((now + 20 * HOUR) / MIN) % (168 * 60)) ? { ...r, pct: r.pct - 6 } : r);
  await insertClaude(dipped);
  const v = meter({ from: now - 30 * 24 * HOUR + 1000, to: now - MIN, everyMin: 2, firstReset: now + 3 * HOUR, periodH: 5 });
  await local.client.insert("vendor_usage", v.map(r => ({ vendor: "codex", observed_at: dt(r.at), pct: Math.round(r.pct), window: "5h", reset_at: dt(r.reset!) })));
  await local.client.exec("OPTIMIZE TABLE tokenlayer.vendor_usage FINAL");
}, 60_000);
afterAll(async () => { await local?.stop(); rmSync(dir, { recursive: true, force: true }); });

test("the dashboard's lossless subset gives the same line as every raw reading, at a small fraction of the rows", async () => {
  const from = historyFrom(now), cutoff = now + 1;
  const raw = await local.client.queryJSON<any>(claudeSQL(from, cutoff)), live = await local.client.queryJSON<any>(claudeLiveSQL(from, cutoff));
  expect(live.length).toBeLessThan(raw.length / 5);
  const key = (r: any) => `${r.credential}/${r.meter}`;
  const a = groupObservations(raw, key, r => claudeObservation(r, cutoff)).get(`${A}/weekly`)!;
  const b = groupObservations(live, key, r => claudeObservation(r, cutoff)).get(`${A}/weekly`)!;
  const opts = { claude: true, freshMinutes: FRESH_MINUTES, horizonHours: 240 };
  // At the present (the only origin the dashboard draws from). The subset is not lossless for a past origin, which is
  // why the weekly replay reads every row.
  const x = seasonalPath(a, now, opts) as SeasonalPath, y = seasonalPath(b, now, opts);
  expect(y).toEqual(x);
  expect(x.points!.length).toBeGreaterThan(10);
  // The dip hour stops the line (no flat run through it).
  expect(x.stop.why).toBe("support");
  expect(x.stop.at).toBeLessThanOrEqual(now + 21 * HOUR);
  const vr = await local.client.queryJSON<any>(vendorSQL(from, cutoff)), vl = await local.client.queryJSON<any>(vendorLiveSQL(from, cutoff));
  expect(vl.length).toBeLessThan(vr.length);
  const vk = (r: any) => `${r.vendor}/${r.window}`;
  const vo = { claude: false, freshMinutes: FRESH_MINUTES, horizonHours: 240 };
  expect(seasonalPath(groupObservations(vl, vk, vendorObservation).get("codex/5h")!, now, vo))
    .toEqual(seasonalPath(groupObservations(vr, vk, vendorObservation).get("codex/5h")!, now, vo));
}, 60_000);

test("between full reads, newly ingested rows are added; a late reading dated in the past forces a full read", async () => {
  const sql: string[] = [];
  const ch = { queryJSON: <T>(q: string) => { sql.push(q); return local.client.queryJSON<T>(q); } };
  const read = liveClaudeHistory(ch);
  const first = (await read(now))!.get(`${A}/weekly`)!;
  // A new reading arrives: one top-up read, and the set equals a fresh full read.
  await insertClaude([{ at: now + 20_000, pct: 50, reset: now + 30 * HOUR }], 5_000, "new");
  const later = now + 40_000;
  const topped = (await read(later))!.get(`${A}/weekly`)!;
  expect(sql.at(-1)).toContain("ingested_at >= fromUnixTimestamp64Milli");
  expect(topped.length).toBe(first.length + 1);
  // The same line as a fresh full read (the top-up may keep a repeat the full read drops; never the reverse).
  const full = (await liveClaudeHistory(local.client)(later))!.get(`${A}/weekly`)!;
  const opts = { claude: true, freshMinutes: FRESH_MINUTES, horizonHours: 240 };
  expect(seasonalPath(topped, later, opts)).toEqual(seasonalPath(full, later, opts));
  expect(new Set(topped.map(r => r.at)).size).toBeGreaterThanOrEqual(full.length);
  // A reading taken earlier but ingested only now (a drained backlog) lands inside the cached history: full read.
  await insertClaude([{ at: now - 3 * HOUR + 7_000, pct: 1, reset: now + 30 * HOUR }], 3 * HOUR + 50_000, "late");
  const after = (await read(later + 60_000))!.get(`${A}/weekly`)!;
  expect(sql.at(-1)).toContain("lagInFrame(state)");
  expect(after.some(r => r.at === now - 3 * HOUR + 7_000)).toBe(true);
}, 60_000);

test("the weekly job reads the same tables and publishes a version-2 score file", async () => {
  const out = await weeklyRun({ ch: local.client, dir, now: now - 3 * HOUR });
  expect(out).toEqual({ ok: true, series: 2 });
  const s = readScores(dir).scores!;
  expect(s.version).toBe(2);
  const h = s.series[`claude/weekly/${A}`]!.horizons["6h"];
  expect(h.eligible).toBeGreaterThanOrEqual(h.targets!);
  expect(h.n).toBeGreaterThan(0);
}, 60_000);

test("a forecast sees arrivals through its frozen origin, before full-read compression or cache top-up", async () => {
  const origin = Math.floor(now / HOUR) * HOUR + 30 * MIN;
  const credential = "bbbbbbbbbbbbbbbb";
  const key = credential + "/weekly";
  const read = liveClaudeHistory(local.client);
  await read(origin - 5 * MIN);
  const row = (minutesAgo: number) => ({ at: origin - minutesAgo * MIN, pct: 50, reset: origin + HOUR });
  const known = [row(4), row(3), row(2)];
  await insertClaude(known.slice(0, 2), 0, "prior", credential);
  await insertClaude([known[2]!], 2 * MIN, "at-cutoff", credential);
  // This identical later reading could displace the last known anchor during full-read compression.
  const late = row(1);
  await insertClaude([late], MIN + 1, "after-cutoff", credential);
  for (const readHistory of [read, liveClaudeHistory(local.client)]) {
    const atOrigin = (await readHistory(origin))!.get(key)!;
    expect(atOrigin.at(-1)).toMatchObject({ at: known[2]!.at, available: origin });
    const afterArrival = (await readHistory(origin + 1))!.get(key)!;
    expect(afterArrival.at(-1)).toMatchObject({ at: late.at, available: origin + 1 });
  }
  expect(claudeObservation({ credential, meter: "weekly", ...late, u: 0.5, available: origin + 1 }, origin)).toBeNull();
}, 60_000);
