// The served forecast against the weekly replay, from ONE raw dataset, through both production entry points:
// GET /api/overview (createHandler) and readVendorsWithHistory on one side; exportHistory + the #294 evaluator on the
// other. At the same hourly origin they give the same prediction at every horizon, or both abstain.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fakeHub, state } from "../fable/fixtures";
import { createHandler } from "../../src/dashboard/server";
import { labelHash } from "../../src/lib/hash";
import { HOUR, MIN } from "../../src/forecast/seasonal";
import type { ScoreFile } from "../../src/forecast/scores";
import { exportHistory } from "../../src/forecast/weekly";
import { planSeries } from "../../scripts/forecast-backtest/evaluate";
import { readVendorsWithHistory } from "../../src/dashboard/vendor-history";
import { VENDOR_IDS } from "../../src/usage/vendor-transfer";
import { meter } from "./fixtures";

const dir = mkdtempSync(tmpdir() + "/tl-forecast-api-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const A = labelHash("a"), B = labelHash("b");
// An hour tick: the replay's origins are hour ticks.
const origin = Math.floor(Date.now() / HOUR) * HOUR - 3 * HOUR;
const h = { eligible: 140, targets: 130, predicted: 125, n: 120, mae: 1.8, target_coverage: 0.929, prediction_coverage: 0.923,
  paired: 60, paired_mae: 1.7, pace1_mae: 2.9, pace3_mae: 2.4, pace6_mae: 2.6, pace_mae: 2.4, completed_cycles: 3 };
const empty = { eligible: 0, targets: 0, predicted: 0, n: 0, mae: null, target_coverage: null, prediction_coverage: null,
  paired: 0, paired_mae: null, pace1_mae: null, pace3_mae: null, pace6_mae: null, pace_mae: null, completed_cycles: 0 };
const scoredAt = new Date(origin - 4 * 24 * HOUR).toISOString();
const scores: ScoreFile = { version: 2, method: "hour-of-week", scored_at: scoredAt, cutoff: scoredAt, window_days: 30,
  series: { [`claude/weekly/${A}`]: { qualified: true, observations: 900, horizons: { "6h": h, "24h": { ...h, n: 12, mae: 4.1 }, reset: empty } },
    "codex/7d": { qualified: false, observations: 900, horizons: { "6h": { ...h, mae: 0.4 }, "24h": h, reset: h } } } };

/** Account a: 30 days of readings every 10 min from :03, each ingested 90 s later, plus an intrahour drop in the
 * same hour (origin + 22 h) of every earlier week. Account b: no readings. Fable: a's readings at half the level. */
function claudeRows(o: { lastAt?: number } = {}) {
  const raw = meter({ from: origin - 30 * 24 * HOUR + HOUR + 3 * MIN, to: o.lastAt ?? origin + 30 * HOUR, everyMin: 10, firstReset: origin + 40 * HOUR });
  const drop = (r: { at: number; pct: number }) => [1, 2, 3, 4].some(w => r.at > origin + 22 * HOUR - w * 168 * HOUR && r.at < origin + 22 * HOUR + 40 * MIN - w * 168 * HOUR);
  return ["weekly", "fable"].flatMap(m => raw.map(r => ({ credential: A, meter: m, at: r.at,
    u: (m === "weekly" ? (drop(r) ? r.pct - 5 : r.pct) : r.pct / 2) / 100, reset: String(r.reset! / 1000), available: r.at + 90_000 })));
}
type Rows = ReturnType<typeof claudeRows>;
/** What ClickHouse holds at `at`: readings taken and ingested by then (the dashboard's queries filter the same way). */
const asOf = (rows: Rows, at: number) => rows.filter(r => r.at <= at && r.available <= at);

function handler(rows: Rows, now: number, o: { failSeasonal?: boolean; hubReset?: number } = {}) {
  writeFileSync(dir + "/state.json", JSON.stringify(state()));
  const hub = fakeHub();
  // The hub's current reset for both meters (the rough line must be in, and bounded by, that cycle).
  if (o.hubReset) for (const c of hub.obs) Object.assign(c.quota!.signals!, { "Anthropic-Ratelimit-Unified-7d-Reset": String(o.hubReset / 1000),
    "Anthropic-Ratelimit-Unified-7d_oi-Reset": String(o.hubReset / 1000) });
  return createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "s", hub: hub as any,
    path: dir + "/state.json", events: dir + "/events.jsonl", m4: async () => ({ state: "missing", usage: null, fetched_at: null }),
    forecastScores: () => ({ scores, last: { at: scoredAt, ok: true } }),
    ch: { queryJSON: async (sql: string) => {
      if (sql.includes("tokenlayer.proxy_usage") && sql.includes(" AS available")) {
        if (o.failSeasonal) throw Error("detail");
        return asOf(rows, now) as any;
      }
      if (sql.includes("AS now")) return [{ now }] as any;
      return [];
    } } });
}
const overview = async (rows: Rows, now: number, o = {}) =>
  (await (await handler(rows, now, o))(new Request("https://dash.test/api/overview", { headers: { "Tailscale-User-Login": "owner" } }))).json();
/** The weekly check's replay at `at`, from the same rows, as the scheduled job reads them. */
async function replay(rows: Rows, key: string, at: number) {
  const ch = { async queryJSON<T>(sql: string): Promise<T[]> { return (sql.includes("proxy_usage") ? rows : []) as T[]; } };
  const { envelope, keys } = await exportHistory(ch, at + HOUR);
  const s = envelope.series[keys.indexOf(key)]!;
  return planSeries(s).tickets.filter(t => t.origin === at);
}

test("served and replayed: the same Claude prediction at every horizon from the same raw readings", async () => {
  const rows = claudeRows();
  const body = await overview(rows, origin);
  for (const meterName of ["weekly", "fable"] as const) {
    const served = body.forecast.accounts.find((x: any) => x.credential === A)[meterName];
    const tickets = await replay(rows, `claude/${meterName}/${A}`, origin);
    expect(tickets.map(t => t.horizon).sort()).toEqual(["24h", "6h", "reset"]);
    // A replay with no prediction (the drop hour) is a served line that stops before that target.
    for (const t of tickets) {
      const at = served.points.find((p: any) => p.t === t.nominal);
      expect({ meter: meterName, horizon: t.horizon, v: at ? at.v : null }).toEqual({ meter: meterName, horizon: t.horizon, v: t.forecast.seasonal });
      if (!at) expect(served.stop.at).toBeLessThan(t.nominal);
    }
    const predicted = tickets.filter(t => t.forecast.seasonal !== null).map(t => t.horizon).sort();
    expect(predicted).toEqual(meterName === "weekly" ? ["6h"] : ["24h", "6h", "reset"]);
  }
});

test("served and replayed: both abstain at a stale origin, and the drop week's hour stops both lines", async () => {
  // The last reading is 20 minutes before the origin: the replay skips this origin, the card has no line.
  const rows = claudeRows({ lastAt: origin - 20 * MIN });
  expect(await replay(rows, `claude/weekly/${A}`, origin)).toEqual([]);
  const served = (await overview(rows, origin)).forecast.accounts.find((x: any) => x.credential === A).weekly;
  expect(served).toMatchObject({ points: null, reason: "no reading in the last 10 minutes" });
  // Every earlier week's origin + 22 h hour holds a drop: the replay's 24 h prediction from origin + 1 h has no rate there.
  const full = claudeRows(), later = origin + 1 * HOUR;
  const tickets = await replay(full, `claude/weekly/${A}`, later);
  const servedLater = (await overview(full, later)).forecast.accounts.find((x: any) => x.credential === A).weekly;
  expect(tickets.find(t => t.horizon === "24h")!.forecast.seasonal).toBeNull();
  expect(servedLater.stop.why).toBe("support");
  expect(servedLater.stop.at).toBeLessThan(later + 24 * HOUR);
  expect(tickets.find(t => t.horizon === "6h")!.forecast.seasonal).toBe(servedLater.points.find((p: any) => p.t === later + 6 * HOUR).v);
});

test("each account's line and error are its own; an account with no readings says why", async () => {
  const body = await overview(claudeRows(), origin);
  const a = body.forecast.accounts.find((x: any) => x.credential === A), b = body.forecast.accounts.find((x: any) => x.credential === B);
  expect(a.weekly.measured).toMatchObject({ scored_at: scores.scored_at, qualified: true });
  expect(a.weekly.measured.horizons["6h"]).toEqual({ ...h, thin: false });
  expect(a.weekly.measured.horizons["24h"].thin).toBe(true); // 12 checks
  expect(b.weekly).toMatchObject({ points: null, reason: "no readings yet" });
  expect(b.weekly.measured).toEqual({ scored_at: null, reason: "this meter was not in the last weekly check" });
  expect(a.fable.measured.scored_at).toBeNull();
  expect(Object.keys(body.burn[0].weekly)).toContain("per_hour");
});

test("a failed history read says the forecast is unavailable and leaves the rest of the overview intact", async () => {
  const body = await overview(claudeRows(), origin, { failSeasonal: true });
  expect(body.forecast).toEqual({ error: "Forecast history unavailable" });
  expect(Array.isArray(body.accounts)).toBe(true);
  expect(JSON.stringify(body)).not.toContain("detail");
});

test("served and replayed: Codex's line per window, from that window's own readings, matches the replay", async () => {
  const seven = meter({ from: origin - 30 * 24 * HOUR + HOUR + 4 * MIN, to: origin, everyMin: 5, firstReset: origin + 50 * HOUR })
    .map(r => ({ vendor: "codex", window: "7d", at: r.at, pct: r.pct, reset: r.reset }));
  // Earlier, the 5-hour window was the binding one for a day; its readings are its own series.
  const five = meter({ from: origin - 20 * 24 * HOUR, to: origin - 19 * 24 * HOUR, everyMin: 5, firstReset: origin - 19 * 24 * HOUR + HOUR, periodH: 5 })
    .map(r => ({ vendor: "codex", window: "5h", at: r.at, pct: r.pct, reset: r.reset }));
  const rows = [...seven, ...five];
  const ch = { async queryJSON<T>(sql: string): Promise<T[]> { return (sql.includes("vendor_usage") && sql.includes("lagInFrame") || /^SELECT vendor, window, toUnix/.test(sql.trim()) ? rows : []) as T[]; } };
  const iso = (t: number) => new Date(t).toISOString();
  const snapshot = { observed_at: iso(origin), vendors: Object.fromEntries(VENDOR_IDS.map(id => [id, id !== "codex" ? { name: id, pct: null, observed_at: null, resets_at: null, window: null, stale: false }
    : { name: id, pct: seven.at(-1)!.pct, window: "7d", observed_at: iso(seven.at(-1)!.at), resets_at: iso(seven.at(-1)!.reset!), stale: false,
      windows: [{ window: "7d", pct: seven.at(-1)!.pct, resets_at: iso(seven.at(-1)!.reset!) }, { window: "5h", pct: 3, resets_at: iso(origin + 2 * HOUR) }] }])) };
  const api: any = await readVendorsWithHistory(ch, async () => snapshot as any, undefined, () => ({ scores, last: null }), () => origin);
  const f = api.vendors.codex.forecasts;
  expect(Object.keys(f).sort()).toEqual(["5h", "7d"]);
  const ex = await exportHistory(ch, origin + HOUR);
  const s = ex.envelope.series[ex.keys.indexOf("codex/7d")]!;
  const tickets = planSeries(s).tickets.filter(t => t.origin === origin);
  expect(tickets.length).toBe(3);
  for (const t of tickets) expect(f["7d"].points.find((p: any) => p.t === t.nominal).v).toBe(t.forecast.seasonal);
  expect(f["7d"].measured.horizons["6h"].mae).toBe(0.4);
  // The 5-hour window's own readings are 19 days old: no line, and no error borrowed from the weekly one.
  expect(f["5h"]).toMatchObject({ points: null, reason: "no reading in the last 10 minutes" });
  expect(f["5h"].measured).toEqual({ scored_at: null, reason: "this meter was not in the last weekly check" });
});

test("U2: the served line carries a rough recent-pace line beside it, and a stale meter says why with its history", async () => {
  const fresh = (await overview(claudeRows(), origin, { hubReset: origin + 40 * HOUR })).forecast.accounts.find((x: any) => x.credential === A);
  expect(fresh.weekly.rough).toMatchObject({ method: "recent-pace", anchor: "fresh", lookback_hours: 24 });
  expect(fresh.weekly.rough.points[0]).toEqual(fresh.weekly.points[0]);
  const idle = await overview(claudeRows({ lastAt: origin - 2 * HOUR }), origin, { hubReset: origin + 40 * HOUR });
  const a = idle.forecast.accounts.find((x: any) => x.credential === A);
  expect(a.weekly).toMatchObject({ points: null, cause: "stale", next: "a reading newer than 10 minutes" });
  expect(Date.parse(a.weekly.last_at)).toBeLessThanOrEqual(origin - 2 * HOUR);
  expect(a.weekly.history_days).toBeGreaterThan(25);
  // No hub proof of idleness in this fixture: the current level is unknown, so no rough line either.
  expect(a.weekly.rough).toMatchObject({ points: null, cause: "stale" });
  const b = idle.forecast.accounts.find((x: any) => x.credential === B);
  expect(b.weekly.rough).toMatchObject({ points: null, cause: "no-readings" });
});
