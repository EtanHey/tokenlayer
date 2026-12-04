import { expect, test } from "bun:test";
import { HOUR, MIN, parseExport, planSeries, scoreSeries, type Row, type Series } from "../../scripts/forecast-backtest/evaluate";

const t = Math.floor(Date.now() / HOUR) * HOUR;
const row = (hours: number, pct: number, reset: number | null = 12, delayMin = 0): Row => ({
  at: t + hours * HOUR, available: t + hours * HOUR + delayMin * MIN, pct,
  reset: reset === null ? null : t + reset * HOUR,
});
const series = (rows: Row[], provider: Series["provider"] = "claude", hours = 14): Series => ({
  provider, meter: provider === "claude" ? "weekly" : "primary", segment: 1,
  start: t, end: t + hours * HOUR, rows,
});
const at = (s: Series, hour: number, horizon = "6h") =>
  planSeries(s).tickets.find(x => x.origin === t + hour * HOUR && x.horizon === horizon)!;

test("future observations and late arrivals cannot change predictions already issued", () => {
  const past = [row(0, 0), row(.5, 5), row(1, 9), row(2, 10), row(3, 11), row(4, 12), row(5, 13)];
  const before = series(past);
  const after = series([...past, row(4.95, 75, 12, 10), row(5.5, 95, 13), row(11, 100)]);
  expect(at(before, 5)).toEqual(at(after, 5));
  expect(at(after, 5).request?.values).toEqual([0, 9, 10, 11, 12, 13]);
  expect(at(after, 5).forecast["pace1"]).toBe(19);
});

test("vendor pace reconstructs the hourly bucket as known when forecasting", () => {
  const past = [row(1.75, 0), row(1.9, 10), row(2, 20)];
  const future = [...past, row(2.5, 95)];
  const expected = at(series(past, "codex"), 2);
  expect(expected).toEqual(at(series(future, "codex"), 2));
  expect(expected.forecast.pace1).toBeNull(); // the last available 01:00 bucket row spans six minutes
  expect(at(series([row(1.5, 2), row(2, 3)], "codex"), 2).forecast.pace1).toBe(15);
});

test("reset truth is the last actual pre-reset reading, never the zero at or after reset", () => {
  const s = series([row(4, 10), row(5, 15), row(6, 20), row(11.6, 81), row(11.9, 90),
    row(12, 0, 24), row(12.05, 2, 24)]);
  const cell = scoreSeries(s, planSeries(s)).find(x => x.horizon === "reset")!;
  expect(cell.labeled).toBe(3);
  expect(cell.targetOffsetMin.mean).toBeCloseTo(-6);
  expect(cell.cycles[0]?.completed).toBe(true);
  expect(cell.cycles[0]?.available.pace1.mae).toBe(40);
  expect(at(s, 6, "6h")).toBeUndefined(); // nominal target equals reset
});

test("a rescheduled reset or material drop invalidates old-cycle truth", () => {
  for (const boundary of [row(11.96, 91, 20), row(11.96, 7)]) {
    const s = series([row(4, 10), row(5, 15), row(11.9, 90), boundary, row(12, 0, 24)]);
    const cell = scoreSeries(s, planSeries(s)).find(x => x.horizon === "reset")!;
    expect(cell.labeled).toBe(0);
    expect(cell.targetReasons.cycleMismatch).toBe(2);
  }
});

test("fixed lead uses real targets inside half-open tolerance and the earlier tie", () => {
  const s = series([row(1.5, 0), row(2, 1), row(7.5, 10), row(8.5, 40)]);
  const cell = scoreSeries(s, planSeries(s)).find(x => x.horizon === "6h")!;
  expect(cell.labeled).toBe(1);
  expect(cell.targetOffsetMin.mean).toBe(-30);
  expect(cell.available.pace1.mae).toBe(3);
  const gap = series([row(1.5, 0), row(2, 1), row(7.49, 10), row(8.5, 40)]);
  expect(scoreSeries(gap, planSeries(gap))[0]?.targetReasons.noObservation).toBe(1);
});

test("a real zero is a target, and candidate pairings use only exactly matched origins", () => {
  const s = series([row(0, 0), row(1, 0), row(2, 0), row(3, 0), row(4, 0), row(9, 0), row(10, 0)]);
  const plan = planSeries(s);
  const ticket = at(s, 3);
  const predictions = new Map([[ticket.request!.id, new Array(ticket.request!.steps).fill(9)]]);
  const cell = scoreSeries(s, plan, predictions)[0]!;
  expect(cell.labeled).toBe(2);
  expect(cell.paired.n).toBe(0);
  expect(cell.chronosVsPace.n).toBe(1);
  expect(cell.chronosVsPace.mae.chronos).toBe(9);
  expect(cell.chronosVsPace.mae.pace1).toBe(0);
  expect(cell.chronosVsPace.improvementPP.chronos?.pace1).toBe(-9);
});

test("missing hourly bins are masks and material drops restrict Chronos context", () => {
  const s = series([row(0, 30), row(1, 1), row(2, 2), row(4, 3), row(5, 4)]);
  expect(at(s, 5).request?.values).toEqual([1, 2, null, 3, 4]);
  const short = series([row(0, 30), row(1, 1), row(2, 2), row(4, 3)]);
  expect(at(short, 4).request).toBeNull();
});

test("hour-of-week rate uses two prior same-cycle weeks, with no cross-reset increment", () => {
  const w = 168;
  const rows = [row(0, 0, 7), row(1, 2, 7), row(2, 4, 7), row(3, 6, 7),
    row(4, 8, 7), row(5, 10, 7), row(6, 12, 7)];
  const later = rows.map(r => ({ ...r, at: r.at + w*HOUR, available: r.available + w*HOUR,
    reset: r.reset! + w*HOUR, pct: r.pct * 3 }));
  const s = series([...rows, ...later, row(2*w, 5, 2*w+7)], "claude", 2*w+8);
  expect(at(s, 2*w).forecast.seasonal).toBe(29);
  const crossing = series([...rows, ...later.map((r, i) => i === 4 ? {...r, reset: r.reset!+HOUR} : r),
    row(2*w, 5, 2*w+7)], "claude", 2*w+8);
  expect(at(crossing, 2*w).forecast.seasonal).toBeNull();
});

test("unsealed data and ambiguous observations fail closed", () => {
  const s = series([row(0, 0), row(1, 1)]);
  expect(parseExport({ cutoff: s.end, series: [s] }).series[0]?.rows[0]?.pct).toBe(0);
  expect(() => parseExport({ cutoff: s.end, series: [s, s] })).toThrow();
  expect(() => parseExport({ cutoff: s.end, series: [series([row(0, 0), row(0, 1)])] })).toThrow();
  expect(() => parseExport({ cutoff: s.end, series: [series([row(0, 0, 12, -1)])] })).toThrow();
  expect(() => parseExport({ cutoff: s.end, series: [{ ...s, rows: [{ ...row(1, 1), observed: "extra" }] }] })).toThrow();
});
