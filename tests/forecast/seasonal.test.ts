import { expect, test } from "bun:test";
import { HOUR, MIN, FRESH_MINUTES, seasonalAt, seasonalPath, type Observation, type SeasonalPath } from "../../src/forecast/seasonal";
import { planSeries, type Series } from "../../scripts/forecast-backtest/evaluate";
import { meter, mondayAhead } from "./fixtures";

// A Monday two weeks ahead, 00:00 UTC: it only anchors this synthetic clock.
const MONDAY = mondayAhead();
const now = MONDAY + 24 * HOUR + 9 * HOUR + 20 * MIN; // Tuesday 09:20 UTC
const known = (rows: { at: number; pct: number; reset: number | null }[], lag = 0): Observation[] => rows.map(r => ({ ...r, available: r.at + lag }));
// Readings every 10 min from :07, so none sits exactly on an hour or a reset, and the latest is 3 min old at now.
const dense = known(meter({ from: now - 30 * 24 * HOUR + 7 * MIN, to: now, everyMin: 10, firstReset: MONDAY + 4 * 24 * HOUR }));
const claude = { claude: true, freshMinutes: FRESH_MINUTES };
const path = (rows: Observation[], at: number, horizonHours = 240) => seasonalPath(rows, at, { ...claude, horizonHours });

test("a dense meter is carried by each coming hour's usual rate until its reset", () => {
  const p = path(dense, now) as SeasonalPath;
  expect(p.points).not.toBeNull();
  expect(p.stop.why).toBe("reset");
  expect(p.stop.at).toBe(MONDAY + 4 * 24 * HOUR);
  // The line starts at the forecast origin (now) at the latest reading's value.
  expect(p.origin).toBe(now);
  expect(p.points[0]).toEqual({ t: now, v: dense.at(-1)!.pct });
  // Tuesday 10:00 to Wednesday 00:00 UTC: 8 busy hours at 1.2 and 6 quiet at 0.1 (within rounding of the readings).
  const at = (t: number) => p.points.find(x => x.t === t)!.v;
  expect(at(MONDAY + 2 * 24 * HOUR) - at(MONDAY + 24 * HOUR + 10 * HOUR)).toBeCloseTo(8 * 1.2 + 6 * 0.1, 0);
  expect(p.weeks.min).toBeGreaterThanOrEqual(2);
  expect(p.history_days).toBeGreaterThan(29);
});

test("fewer than two earlier weeks gives no line at all, and says why", () => {
  const short = dense.filter(r => r.at > now - 10 * 24 * HOUR);
  const p = path(short, now);
  expect(p.points).toBeNull();
  expect("reason" in p && p.reason).toBe("needs two earlier weeks of readings; has 9.9 days");
});

test("the line stops at the first hour without support; it never runs flat past it", () => {
  // Readings missing every Tuesday 13:00-16:00 UTC in the earlier weeks: the 14:00 hour has no rate.
  const gappy = dense.filter(r => { const d = new Date(r.at);
    return r.at > now - 24 * HOUR || !(d.getUTCDay() === 2 && d.getUTCHours() >= 13 && d.getUTCHours() < 16); });
  const p = path(gappy, now) as SeasonalPath;
  expect(p.stop.why).toBe("support");
  expect(p.points.at(-1)!.t).toBeLessThanOrEqual(MONDAY + 24 * HOUR + 14 * HOUR);
  expect(p.points.every(x => x.t <= p.stop.at)).toBe(true);
});

test("a reading after now, or one known only after now, never changes the line drawn now", () => {
  const later = [...dense, { at: now + 30 * MIN, pct: 99, reset: dense.at(-1)!.reset, available: now + 30 * MIN }];
  expect(path(later, now, 48)).toEqual(path(dense, now, 48));
  // Taken before now but ingested after it: not known at now.
  const late = [...dense, { at: now - MIN, pct: 99, reset: dense.at(-1)!.reset, available: now + MIN }];
  expect(path(late, now, 48)).toEqual(path(dense, now, 48));
});

// #295 round one, finding 1: the same raw readings, the same answers as the backtest.
const origin = MONDAY + 8 * 24 * HOUR + 12 * HOUR; // a Tuesday noon, three weeks after the fixture's first readings
const row = (at: number, pct: number, reset: number | null) => ({ at, pct, reset, available: at });
const weeksAgo = (w: number) => origin - w * 168 * HOUR;

const usual = (pct: number, start = origin, reset = origin + 2 * HOUR) => {
  const rows = [2, 1].flatMap(w => [20, 40, 60].map((v, i) =>
    row(weeksAgo(w) + i * HOUR, v, weeksAgo(w) + 8 * HOUR)));
  return (path([...rows, row(start, pct, reset)], start, 2) as SeasonalPath).points;
};

test("seasonal cap crossing preserves the later scoring ticks and the 90% control", () => {
  expect(usual(50).map(p => p.v)).toEqual([50, 70, 90]);
  expect(usual(99)).toEqual([{ t: origin, v: 99 }, { t: origin + 3 * MIN, v: 100 },
    { t: origin + HOUR, v: 100 }, { t: origin + 2 * HOUR, v: 100 }]);
  expect(usual(80).map(p => p.v)).toEqual([80, 100, 100]);
  expect(usual(99, origin + 30 * MIN, origin + 45 * MIN)[1]!.t).toBe(origin + 33 * MIN);
});

test("seasonal cap already reached starts at 100 without an extra point", () => {
  expect(usual(100)).toEqual([{ t: origin, v: 100 }, { t: origin + HOUR, v: 100 },
    { t: origin + 2 * HOUR, v: 100 }]);
});

test("seasonal cap crossing exactly on the hour is not lost to rounding", () => {
  // 96.8 and two hours of 1.6 are 100, but floating point stops a hair below it and used to add an hour.
  for (const [hours, step, start] of [[2, 1.6, 96.8], [3, 0.8, 97.6], [3, 3.8, 88.6], [4, 0.1, 99.6]] as const) {
    const rows = [2, 1].flatMap(w => Array.from({ length: 7 }, (_, i) =>
      row(weeksAgo(w) + i * HOUR, Math.round((20 + i * step) * 10) / 10, weeksAgo(w) + 9 * HOUR)));
    const p = path([...rows, row(origin, start, origin + 8 * HOUR)], origin, 6) as SeasonalPath;
    expect({ start, full: (p.points.find(x => x.v === 100)!.t - origin) / HOUR }).toEqual({ start, full: hours });
    expect(new Set(p.points.map(x => x.t)).size).toBe(p.points.length);
  }
  expect(seasonalAt([10], 89.999, origin, origin + HOUR)).toBeCloseTo(99.999, 9); // a real near miss stays one
});

test("seasonal cap near misses keep the model value until a real crossing", () => {
  expect(usual(59.97).at(-1)!.v).toBeCloseTo(99.97, 10);
  expect(usual(79.98).find(p => p.v === 100)?.t).toBe(origin + HOUR + 3600);
});

test("an intrahour drop in earlier weeks ends that pair's episode: no rate, no line (hourly bins used to hide it)", () => {
  const raw = [2, 1].flatMap(w => { const t = weeksAgo(w), reset = t + 8 * HOUR;
    return [row(t, 10, reset), row(t + 20 * MIN, 40, reset), row(t + HOUR, 20, reset)]; });
  raw.push(row(origin, 30, origin + 8 * HOUR));
  expect(path(raw, origin, 6).points).toBeNull();
  // Without the :20 reading the same hours have a 10-point rate.
  expect((path(raw.filter(r => r.at % HOUR !== origin % HOUR + 20 * MIN), origin, 6) as SeasonalPath).points.map(x => x.v)).toEqual([30, 40]);
});

test("the latest reading must be fresh and its reset known and ahead; each abstention says which", () => {
  const dense2 = [2, 1].flatMap(w => { const t = weeksAgo(w); return [row(t, 10, t + 8 * HOUR), row(t + HOUR, 20, t + 8 * HOUR)]; });
  const at = (anchor: ReturnType<typeof row>) => path([...dense2, anchor], origin, 6);
  expect(at(row(origin - 2.5 * HOUR, 30, origin + 5 * HOUR))).toMatchObject({ points: null, reason: `no reading in the last ${FRESH_MINUTES} minutes` });
  expect(at(row(origin - 5 * MIN, 30, null))).toMatchObject({ points: null, reason: "its reset time is not reported" });
  expect(at(row(origin - 5 * MIN, 30, origin - 2 * MIN))).toMatchObject({ points: null, reason: "no reading since its reset" });
  expect(path([], origin, 6)).toMatchObject({ points: null, reason: "no readings yet" });
  // A true zero is a reading like any other: the line starts at 0.
  const zero = at(row(origin - 5 * MIN, 0, origin + 5 * HOUR)) as SeasonalPath;
  expect(zero.points[0]).toEqual({ t: origin, v: 0 });
  expect(zero.points[1]!.v).toBe(10);
});

test("a mid-hour origin and a mid-hour reset count elapsed time only", () => {
  const rates = [2, 1].flatMap(w => { const t = weeksAgo(w); return [row(t, 10, t + 9 * HOUR), row(t + HOUR, 20, t + 9 * HOUR)]; });
  const half = origin + 30 * MIN;
  // 10 points an hour: from :30 to the next tick is half an hour (5 points); to a :45 reset is a quarter (2.5).
  const tick = path([...rates, row(half, 40, origin + 4 * HOUR)], half, 1) as SeasonalPath;
  expect(tick.points).toEqual([{ t: half, v: 40 }, { t: origin + HOUR, v: 45 }]);
  const reset = path([...rates, row(half, 40, origin + 45 * MIN)], half, 1) as SeasonalPath;
  expect(reset.points).toEqual([{ t: half, v: 40 }, { t: origin + 45 * MIN, v: 42.5 }]);
  expect(reset.stop).toEqual({ at: origin + 45 * MIN, why: "reset" });
  // seasonalAt at an hour tick is the backtest's arithmetic: hours times rate, the last hour by its share.
  expect(seasonalAt([10, 10, 10], 40, origin, origin + 2.5 * HOUR)).toBe(65);
  expect(seasonalAt([10, null], 40, origin, origin + 1.5 * HOUR)).toBeNull();
});

test("at an hour tick, the dashboard's line equals the backtest's prediction at every horizon", () => {
  const rows = known(meter({ from: origin - 30 * 24 * HOUR + HOUR + 3 * MIN, to: origin + 30 * HOUR, everyMin: 10, firstReset: origin + 40 * HOUR }), 90_000);
  const s: Series = { provider: "claude", meter: "weekly", segment: 1, start: rows[0]!.at, end: origin + HOUR,
    rows: rows.filter(r => r.at < origin + HOUR) };
  const tickets = planSeries(s).tickets.filter(t => t.origin === origin);
  expect(tickets.map(t => t.horizon).sort()).toEqual(["24h", "6h", "reset"]);
  const p = path(rows, origin) as SeasonalPath;
  for (const t of tickets) expect(p.points.find(x => x.t === t.nominal)!.v).toBe(t.forecast.seasonal!);
});

test("usable earlier weeks distinguish absent slots from a pair without reset identity", () => {
  // The Nov 24 Codex pair was flat at 98% with no reported reset.
  const earlier = weeksAgo(2);
  const rows = [
    row(earlier - (28 * MIN + 10_000), 98, null),
    row(earlier + 31 * MIN, 98, null),
    row(origin, 60, origin + 3 * HOUR),
  ];
  expect(seasonalPath(rows, origin, { claude: false, freshMinutes: FRESH_MINUTES, horizonHours: 6 })).toMatchObject({
    points: null, hour_weeks: 0,
    hour_limits: ["missing readings for one or both hours", "unknown or changed reset"],
  });
});
