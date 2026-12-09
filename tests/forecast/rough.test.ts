// U2-forecast: the rough recent-pace estimate shown when the usual week cannot be, and the usual week's plain reasons.
import { expect, test } from "bun:test";
import { HOUR, MIN, FRESH_MINUTES, seasonalPath, type Observation } from "../../src/forecast/seasonal";
import { ROUGH_LOOKBACK_HOURS, roughPath } from "../../src/forecast/rough";
import { meter, mondayAhead } from "./fixtures";

const MONDAY = mondayAhead();
const now = MONDAY + 24 * HOUR + 9 * HOUR + 20 * MIN; // Tuesday 09:20 UTC
const known = (rows: { at: number; pct: number; reset: number | null }[]): Observation[] => rows.map(r => ({ ...r, available: r.at }));
const reset = MONDAY + 4 * 24 * HOUR;
const steady = (from: number, to: number, perHour = 1, start = 10) =>
  known(Array.from({ length: Math.floor((to - from) / (10 * MIN)) + 1 }, (_, i) =>
    ({ at: from + i * 10 * MIN, pct: start + perHour * i / 6, reset })));
const o = { claude: true, freshMinutes: FRESH_MINUTES, horizonHours: 240 };

test("a fresh meter with a day of readings gets a straight line at its 24 h pace, to its reset, labelled as such", () => {
  const rows = steady(now - 30 * HOUR, now - 3 * MIN);
  const r = roughPath(rows, now, o);
  if (!r.points) throw Error(r.reason);
  expect(r.method).toBe("recent-pace");
  expect(r.lookback_hours).toBe(ROUGH_LOOKBACK_HOURS);
  expect(r.rate_per_hour).toBeCloseTo(1, 5);
  // The pace counts readings in the last 24 h only, not the 30 h on record.
  expect(r.span_hours).toBeCloseTo((rows.at(-1)!.at - (now - 24 * HOUR)) / HOUR, 1);
  expect(r.points[0]).toEqual({ t: now, v: rows.at(-1)!.pct });
  expect(r.stop).toEqual({ at: now + (100 - rows.at(-1)!.pct) * HOUR, why: "full" });
  expect(r.anchor).toBe("fresh");
});

test("a held meter (proven unchanged since its last reading) counts the idle time since then as flat use", () => {
  const rows = steady(now - 20 * HOUR, now - 2 * HOUR);
  expect(roughPath(rows, now, o)).toMatchObject({ points: null, cause: "stale" });
  const r = roughPath(rows, now, { ...o, held: true });
  if (!r.points) throw Error(r.reason);
  expect(r.anchor).toBe("held");
  expect(r.span_hours).toBeCloseTo(20, 1);
  // 18 points over 20 h, not 18 over 18.
  expect(r.rate_per_hour).toBeCloseTo(18 / 20, 2);
  expect(r.points[0]).toEqual({ t: now, v: rows.at(-1)!.pct });
});

test("a held account with every reading outside the lookback has no rough estimate", () => {
  const rows = steady(now - 27 * HOUR, now - 25 * HOUR);
  expect(roughPath(rows, now, { ...o, held: true })).toMatchObject({
    points: null, cause: "short-span", reason: expect.stringContaining("no readings"),
  });
});

test("the pace never reaches back across a reset or a drop", () => {
  const before = steady(now - 20 * HOUR, now - 6 * HOUR, 3).map(r => ({ ...r, reset: now - 5 * HOUR }));
  const after = steady(now - 4 * HOUR, now - 3 * MIN, 0.5, 2);
  const r = roughPath([...before, ...after], now, o);
  if (!r.points) throw Error(r.reason);
  expect(r.rate_per_hour).toBeCloseTo(0.5, 5);
  expect(r.span_hours).toBeLessThanOrEqual(4);
});

test("no rough line without a known current level, a known reset, two readings or an hour of them", () => {
  expect(roughPath([], now, o)).toMatchObject({ points: null, cause: "no-readings" });
  expect(roughPath(steady(now - 5 * HOUR, now - 3 * MIN).map(r => ({ ...r, reset: null })), now, o)).toMatchObject({ points: null, cause: "unknown-reset" });
  expect(roughPath(steady(now - 5 * HOUR, now - 3 * MIN).map(r => ({ ...r, reset: now - MIN })), now, o)).toMatchObject({ points: null, cause: "past-reset" });
  expect(roughPath(steady(now - 40 * MIN, now - 3 * MIN), now, o)).toMatchObject({ points: null, cause: "short-span" });
  // A held meter with a single reading: no pace from one sample.
  expect(roughPath(steady(now - 2 * HOUR, now - 2 * HOUR), now, { ...o, held: true })).toMatchObject({ points: null, cause: "short-span" });
});

test("a line that reaches the reset first stops there, flat use stays flat, and the horizon caps it", () => {
  const near = steady(now - 10 * HOUR, now - 3 * MIN).map(r => ({ ...r, reset: now + 5 * HOUR }));
  const r = roughPath(near, now, o);
  if (!r.points) throw Error(r.reason);
  expect(r.stop).toEqual({ at: now + 5 * HOUR, why: "reset" });
  const flat = known(steady(now - 10 * HOUR, now - 3 * MIN).map(x => ({ ...x, pct: 40 })));
  const f = roughPath(flat, now, { ...o, horizonHours: 24 });
  if (!f.points) throw Error(f.reason);
  expect(f.rate_per_hour).toBe(0);
  expect(f.stop).toEqual({ at: now + 24 * HOUR, why: "horizon" });
  expect(f.points.at(-1)!.v).toBe(40);
});

test("the usual week's abstention carries its cause, the last reading, the history on record and what it needs next", () => {
  const month = known(meter({ from: now - 30 * 24 * HOUR + 7 * MIN, to: now - 2 * HOUR, everyMin: 10, firstReset: reset }));
  const stale = seasonalPath(month, now, o);
  expect(stale).toMatchObject({ points: null, cause: "stale", reason: `no reading in the last ${FRESH_MINUTES} minutes` });
  if (stale.points) throw Error("expected no line");
  expect(stale.last_at).toBe(new Date(month.at(-1)!.at).toISOString());
  expect(stale.history_days).toBeGreaterThan(29);
  expect(stale.hour_weeks).toBeGreaterThanOrEqual(2);
  expect(stale.next).toBe("a reading newer than 10 minutes");
  const short = seasonalPath(month.filter(r => r.at > now - 5 * 24 * HOUR).concat(known([{ at: now - MIN, pct: 50, reset }])), now, o);
  expect(short).toMatchObject({ points: null, cause: "short-history" });
  if (short.points) throw Error("expected no line");
  expect(short.next).toBe("9.1 more days of readings");
  expect(seasonalPath([], now, o)).toMatchObject({ points: null, cause: "no-readings", last_at: null, next: "a first reading" });
});

// #300 review round 2, B1: the current meter's own reset bounds the rough line, fresh or held.
test("the current reading's reset bounds the line; a different cycle or an unknown current reset abstains", () => {
  const rows = steady(now - 10 * HOUR, now - 3 * MIN); // history reset: `reset` (Friday 00:00)
  const at = (current: number | null, held = false, r = rows) => roughPath(r, now, { ...o, held, current: { reset: current } });
  // Same reset: unchanged.
  const same = at(reset);
  if (!same.points) throw Error(same.reason);
  expect(same.stop.at).toBeLessThanOrEqual(reset);
  // The current reading resets an hour from now while the history says Friday: another cycle, no line.
  expect(at(now + HOUR)).toMatchObject({ points: null, cause: "reset-mismatch" });
  expect(at(now + HOUR, true, steady(now - 10 * HOUR, now - 2 * HOUR))).toMatchObject({ points: null, cause: "reset-mismatch" });
  // Inside the 60 s normalization tolerance, either direction: the line never passes the earlier of the two.
  const near = steady(now - 10 * HOUR, now - 3 * MIN).map(x => ({ ...x, reset: now + 5 * HOUR }));
  for (const d of [-60_000, -59_000, -1_000, 1_000, 60_000]) {
    const r = at(now + 5 * HOUR + d, false, near);
    if (!r.points) throw Error(r.reason);
    expect(r.stop.at).toBeLessThanOrEqual(Math.min(now + 5 * HOUR, now + 5 * HOUR + d));
    expect(r.points.at(-1)!.t).toBe(r.stop.at);
  }
  expect(at(now + 5 * HOUR - 60_001, false, near)).toMatchObject({ points: null, cause: "reset-mismatch" });
  expect(at(now + 5 * HOUR + 60_001, false, near)).toMatchObject({ points: null, cause: "reset-mismatch" });
  // Unknown or passed current reset: no cycle to confirm.
  expect(at(null)).toMatchObject({ points: null, cause: "unknown-reset" });
  expect(at(now - MIN)).toMatchObject({ points: null, cause: "past-reset" });
});

test("the recorded Codex weekly rise supports a rough line when the usual week has no usable slots", () => {
  // Dec 8 Codex SELECT pair, 59 → 60% in 42 min 59.680 s, rebased together with its reset.
  const latest = now - MIN;
  const currentReset = latest + 4 * 24 * HOUR + 2 * HOUR + 2 * MIN + 46_516;
  const rows = known([{ at: latest - 2_579_680, pct: 59, reset: currentReset },
    { at: latest, pct: 60, reset: currentReset }]);
  const vendor = { ...o, claude: false };
  expect(seasonalPath(rows, now, vendor)).toMatchObject({ points: null, hour_weeks: 0 });
  const rough = roughPath(rows, now, vendor);
  expect(rough).toMatchObject({ method: "recent-pace", readings: 2, lookback_hours: 24 });
  expect(rough.points?.[0]).toEqual({ t: now, v: 60 });
});
