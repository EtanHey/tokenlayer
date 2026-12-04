import { expect, test } from "bun:test";
import { HOUR, seasonalPath, type SeasonalPath } from "../../src/forecast/seasonal";
import { planSeries, type Series } from "../../scripts/forecast-backtest/evaluate";
import { meter } from "./fixtures";

// Monday 7 Dec 2026 00:00 UTC is in the future of the recorded data and only anchors this synthetic clock.
const MONDAY = Date.UTC(2026, 11, 7);
const now = MONDAY + 24 * HOUR + 9 * HOUR + 20 * 60_000; // Tuesday 09:20 UTC
// Readings at :07, :27 and :47, so none sits exactly on an hour or a reset.
const dense = meter({ from: now - 35 * 24 * HOUR - 13 * 60_000, to: now, firstReset: MONDAY + 4 * 24 * HOUR });

test("a dense meter is carried by each coming hour's usual rate until its reset", () => {
  const p = seasonalPath(dense, now, { claude: true, horizonHours: 240 }) as SeasonalPath;
  expect(p.points).not.toBeNull();
  expect(p.stop.why).toBe("reset");
  expect(p.stop.at).toBe(MONDAY + 4 * 24 * HOUR);
  expect(p.points[0]).toEqual({ t: dense.at(-1)!.at, v: dense.at(-1)!.pct });
  // Tuesday 10:00 to Wednesday 00:00 UTC: 8 busy hours at 1.2 and 6 quiet at 0.1 (within rounding of the readings).
  const at = (t: number) => p.points.find(x => x.t === t)!.v;
  expect(at(MONDAY + 2 * 24 * HOUR) - at(MONDAY + 24 * HOUR + 10 * HOUR)).toBeCloseTo(8 * 1.2 + 6 * 0.1, 0);
  expect(p.weeks.min).toBeGreaterThanOrEqual(2);
  expect(p.history_days).toBeGreaterThan(30);
});

test("fewer than two earlier weeks gives no line at all, and says why", () => {
  const short = dense.filter(r => r.at > now - 10 * 24 * HOUR);
  const p = seasonalPath(short, now, { claude: true, horizonHours: 240 });
  expect(p.points).toBeNull();
  expect("reason" in p && p.reason).toBe("needs two earlier weeks of readings; has 9.9 days");
});

test("the line stops at the first hour without support; it never runs flat past it", () => {
  // Readings missing every Tuesday 13:00-16:00 UTC in the earlier weeks: the 14:00 hour has no rate.
  const gappy = dense.filter(r => { const d = new Date(r.at);
    return r.at > now - 24 * HOUR || !(d.getUTCDay() === 2 && d.getUTCHours() >= 13 && d.getUTCHours() < 16); });
  const p = seasonalPath(gappy, now, { claude: true, horizonHours: 240 }) as SeasonalPath;
  expect(p.stop.why).toBe("support");
  expect(p.points.at(-1)!.t).toBeLessThanOrEqual(MONDAY + 24 * HOUR + 14 * HOUR);
  expect(p.points.every(x => x.t <= p.stop.at)).toBe(true);
});

test("a reading after now never changes the line drawn now", () => {
  const later = [...dense, { at: now + 30 * 60_000, pct: 99, reset: dense.at(-1)!.reset }];
  expect(seasonalPath(later, now, { claude: true, horizonHours: 48 })).toEqual(seasonalPath(dense, now, { claude: true, horizonHours: 48 }));
});

test("the dashboard line matches the backtest's seasonal prediction at every hour tick", () => {
  const origin = Math.floor(now / HOUR) * HOUR;
  // Every 10 min from :03, so the backtest's 10-minute freshness rule admits this origin.
  const rows = meter({ from: origin - 35 * 24 * HOUR + 3 * 60_000, to: origin, everyMin: 10, firstReset: MONDAY + 4 * 24 * HOUR })
    .map(r => ({ ...r, available: r.at }));
  const s: Series = { provider: "claude", meter: "weekly", segment: 1, start: origin - 29 * 24 * HOUR, end: origin + HOUR,
    rows: rows.filter(r => r.at >= origin - 29 * 24 * HOUR) };
  const tickets = planSeries(s).tickets.filter(t => t.origin === origin);
  const p = seasonalPath(s.rows, origin, { claude: true, horizonHours: 48 }) as SeasonalPath;
  for (const horizon of ["6h", "24h"] as const) {
    const ticket = tickets.find(t => t.horizon === horizon)!;
    expect(p.points.find(x => x.t === ticket.nominal)!.v).toBeCloseTo(ticket.forecast.seasonal!, 9);
  }
});

test("a meter past its reset with no new reading has no line", () => {
  const before = MONDAY + 4 * 24 * HOUR;
  const rows = meter({ from: before - 35 * 24 * HOUR - 13 * 60_000, to: before, firstReset: before });
  const p = seasonalPath(rows, before - 1, { claude: true, horizonHours: 48 });
  const passed = seasonalPath(rows.filter(r => r.at < before), before + 30 * 60_000, { claude: true, horizonHours: 48 });
  expect(p.points).not.toBeNull();
  expect(passed.points).toBeNull();
  expect("reason" in passed && passed.reason).toBe("no reading since its reset");
});
