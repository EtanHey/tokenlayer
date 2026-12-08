import { overviewSource } from "../../src/dashboard/overview-source";
// The recent pace's lookback (src/dashboard/overview.js), run in a vm with no DOM: the lookbacks the page offers, the
// words that say how much history a long lookback's pace really stands on, and the chart tooltip's second pace.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), context);
const TL = context.TL;
const H = 3_600_000, MIN = 60_000;
const now = Math.floor(Date.now() / H) * H;
const iso = (t: number) => new Date(t).toISOString();

test("the recent pace offers 1 h, 3 h, 6 h, 24 h and 7 d, each with its hours", () => {
  expect(Object.keys(TL.PACE_LOOKBACKS)).toEqual(["1h", "3h", "6h", "24h", "7d"]);
  expect(Object.values(TL.PACE_LOOKBACKS).map((x: any) => [x.hours, x.label])).toEqual([[1, "1 h"], [3, "3 h"], [6, "6 h"], [24, "24 h"], [168, "7 d"]]);
});

test("a 7 d pace that restarted at a reset says how much it really used, never 7 d", () => {
  const since = now - 40 * H;
  const b = { per_hour: 1, lookback_hours: 168, span_min: 40 * 60, since: iso(since), cut: "reset", data_from: iso(now - 150 * H) };
  expect(TL.paceCoverage(b)).toBe("40 h of readings, since its reset");
  expect(TL.paceCoverage({ ...b, cut: "drop" })).toBe("40 h of readings, since its level dropped");
  // Readings that start inside the lookback are named as such.
  expect(TL.paceCoverage({ ...b, cut: null, data_from: iso(since) })).toBe(`40 h of readings, starting ${TL.dayHm(since)}`);
  expect(TL.paceCoverage({ ...b, cut: null })).toBe(`40 h of readings, from ${TL.dayHm(since)}`);
  // A pace that covers its lookback, a short lookback and an unknown pace add nothing.
  expect(TL.paceCoverage({ ...b, span_min: 165 * 60 })).toBeNull();
  expect(TL.paceCoverage({ ...b, lookback_hours: 6, span_min: 60 })).toBeNull();
  expect(TL.paceCoverage({ ...b, per_hour: null })).toBeNull();
  expect(TL.paceCoverage(null)).toBeNull();
});

test("a vendor's 7 d pace counts only the hours it has readings for, and says so", () => {
  const reset = iso(now + 50 * H);
  // Readings begin 30 h ago, hourly: 30 h of the 168 asked for.
  const rows = Array.from({ length: 31 }, (_, i) => ({ read_at: iso(now - (30 - i) * H), pct: 10 + i, reset_at: reset }));
  const p = TL.vendorPace(rows, now, 168);
  expect(p.per).toBeCloseTo(1, 5);
  expect(p.elapsed).toBe(30 * H);
  expect(TL.vendorCoverage(p, 168)).toBe("30 h of readings in the last 7 d");
  expect(TL.vendorCoverage(TL.vendorPace(rows, now, 24), 24)).toBe("observed over the last 24 h");
  expect(TL.vendorCoverage(TL.vendorPace(rows.slice(-4), now, 3), 3)).toBe("observed over the last 3 h");
});

test("at the 24 h lookback the tooltip has no second 24 h pace to compare", () => {
  const t = now + 2 * H;
  expect(TL.tipText(t, 40, false, false, 38, null)).toContain("38% at the 24 h pace");
  expect(TL.tipText(t, 40, false, false, null, null, false)).toBe(`${TL.dayHm(t)} · 40% left · projected`);
});

test("old lookback keys never crash the words: an unknown one is said as given", () => {
  expect(TL.lookbackLabel("7d")).toBe("7 d");
  expect(TL.lookbackHours("7d")).toBe(168);
  expect(TL.lookbackHours("nope")).toBe(3);
  expect(MIN).toBe(60_000);
});
