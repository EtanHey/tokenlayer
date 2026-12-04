import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fakeHub, state } from "../fable/fixtures";
import { createHandler } from "../../src/dashboard/server";
import { seasonalSQL } from "../../src/dashboard/overview";
import { labelHash } from "../../src/lib/hash";
import { HOUR } from "../../src/forecast/seasonal";
import type { ScoreFile } from "../../src/forecast/scores";
import { vendorForecast } from "../../src/dashboard/vendor-history";
import { meter } from "./fixtures";

const dir = mkdtempSync(tmpdir() + "/tl-forecast-api-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const now = Date.now();
const A = labelHash("a"), B = labelHash("b");
// Account a has 30 days of hourly readings; account b has none.
const rows = meter({ from: now - 30 * 24 * HOUR, to: now - 2 * HOUR, everyMin: 60, firstReset: now + 50 * HOUR })
  .map(r => ({ credential: A, meter: "weekly", slot: Math.floor((r.at - 1) / HOUR), u: r.pct / 100, reset: String(r.reset! / 1000), at: r.at }));
const h6 = { n: 120, mae: 1.8, coverage: 0.8, pace_mae: 2.4, paired: 60, completed_cycles: 3 };
const empty = { n: 0, mae: null, coverage: null, pace_mae: null, paired: 0, completed_cycles: 0 };
const scoredAt = new Date(now - 4 * 24 * HOUR).toISOString(), cutoff = new Date(Math.floor((now - 4 * 24 * HOUR) / HOUR) * HOUR).toISOString();
const scores: ScoreFile = { version: 1, method: "hour-of-week", scored_at: scoredAt, cutoff,
  window_days: 30, series: { [`claude/weekly/${A}`]: { qualified: true, observations: 900, horizons: { "6h": h6, "24h": { ...h6, n: 12, mae: 4.1 }, reset: empty } } } };

function handler(o: { failSeasonal?: boolean } = {}) {
  writeFileSync(dir + "/state.json", JSON.stringify(state()));
  return createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "s", hub: fakeHub() as any,
    path: dir + "/state.json", events: dir + "/events.jsonl", m4: async () => ({ state: "missing", usage: null, fetched_at: null }),
    forecastScores: () => ({ scores, last: { at: scoredAt, ok: true } }),
    ch: { queryJSON: async (sql: string) => {
      if (sql === seasonalSQL) { if (o.failSeasonal) throw Error("detail"); return rows as any; }
      if (sql.includes("AS now")) return [{ now: Date.now() }] as any;
      return [];
    } } });
}
const overview = async (h: ReturnType<typeof handler>) =>
  (await h(new Request("https://dash.test/api/overview", { headers: { "Tailscale-User-Login": "owner" } }))).json();

test("each Claude account gets its own hour-of-week line and its own measured error, never another's", async () => {
  const body = await overview(handler());
  expect(body.forecast.method).toBe("hour-of-week");
  const a = body.forecast.accounts.find((x: any) => x.credential === A), b = body.forecast.accounts.find((x: any) => x.credential === B);
  expect(a.weekly.points.length).toBeGreaterThan(2);
  expect(a.weekly.points[0].v).toBe(20); // starts at the hub's current reading
  expect(a.weekly.measured).toMatchObject({ scored_at: scores.scored_at, qualified: true });
  expect(a.weekly.measured.horizons["6h"]).toEqual({ ...h6, thin: false });
  expect(a.weekly.measured.horizons["24h"].thin).toBe(true); // 12 checks
  // b has only its current reading: no line, and a's numbers are not lent to it.
  expect(b.weekly.points).toBeNull();
  expect(b.weekly.reason).toBe("needs two earlier weeks of readings; has 0 days");
  expect(b.weekly.measured).toEqual({ scored_at: null, reason: "this meter was not in the last weekly check" });
  expect(a.fable.measured.scored_at).toBeNull();
  // The previous fields are unchanged for older clients.
  expect(Object.keys(body.burn[0].weekly)).toContain("per_hour");
});

test("a failed history read says the forecast is unavailable and leaves the rest of the overview intact", async () => {
  const body = await overview(handler({ failSeasonal: true }));
  expect(body.forecast).toEqual({ error: "Forecast history unavailable" });
  expect(Array.isArray(body.accounts)).toBe(true);
  expect(JSON.stringify(body)).not.toContain("detail");
});

test("a vendor meter's line uses only the window shown now and its own key", () => {
  const hourly = meter({ from: now - 29 * 24 * HOUR, to: now - HOUR, everyMin: 60, firstReset: now + 80 * HOUR });
  const series = [...hourly.map(r => ({ hour: "", read_at: new Date(r.at).toISOString(), pct: r.pct, reset_at: new Date(r.reset!).toISOString(), window: "7d" })),
    { hour: "", read_at: new Date(now - 30 * 60_000).toISOString(), pct: 99, reset_at: null, window: "5h" }];
  const f = vendorForecast(series, "7d", { pct: hourly.at(-1)!.pct, at: new Date(now - 10 * 60_000).toISOString(),
    reset: new Date(hourly.at(-1)!.reset!).toISOString() }, "codex", { scores, last: null }, now);
  expect(f.points!.length).toBeGreaterThan(2);
  expect(f.points!.every(p => p.v < 99)).toBe(true);
  expect(f.measured).toEqual({ scored_at: null, reason: "this meter was not in the last weekly check" });
});
