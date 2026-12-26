// The usual week at its edges (s16 findings 1, 2 and 4, and what the review of PR 444 left): on the page's own functions
// (src/dashboard/overview.js in a vm with no DOM) and the server's real vendor line, with invented readings.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { overviewSource } from "../../src/dashboard/overview-source";
import { vendorForecast } from "../../src/dashboard/vendor-history";
import type { Observation } from "../../src/forecast/seasonal";

const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite });
runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), context);
const TL = context.TL;
const MIN = 60_000, H = 3_600_000, D = 24 * H;
const now = Math.floor(Date.now() / H) * H;
const iso = (t: number) => new Date(t).toISOString();
const none = { scores: null, last: null };

// ---------- 1. the line belongs to the allowance the card shows ----------
/** 20 points an hour at this hour in two earlier weeks, each in its own cycle, and today's reading. */
const history = (pct: number, reset: number): Observation[] => [
  ...[2, 1].flatMap(w => [20, 40, 60].map((v, i) => ({ at: now - w * 7 * D + i * H, pct: v, reset: now - w * 7 * D + 8 * H }))),
  { at: now, pct, reset },
].map(r => ({ ...r, available: r.at }));
const served = (pct: number, recorded: number, current?: number | null) =>
  vendorForecast(new Map([["codex/7d", history(pct, recorded)]]), "codex", "7d", none, now, current) as any;

test("readings of another cycle give no usual-week line under the present reset", () => {
  const moved = served(50, now + 2 * H, now + 15 * MIN);
  expect(moved).toMatchObject({ points: null, cause: "reset-mismatch", current_reset: iso(now + 15 * MIN),
    next: "a reading from this cycle", rough: { points: null, cause: "reset-mismatch" } });
  const said = TL.usualStats(moved, 100, now).outlook;
  expect(said.value).toBe("No prediction yet");
  expect(said.sub).toBe("The recorded readings belong to a different reset cycle than the current reading"); // and not a word about its history
  // A present reset that is later, or already past, is another cycle too.
  for (const current of [now + 3 * D, now - 2 * MIN]) expect(served(50, now + 2 * H, current).points).toBeNull();
});

test("the same reset told a little differently keeps its line, and so does a card that names no reset", () => {
  for (const d of [-MIN, -1, 0, 1, MIN]) expect(served(50, now + 2 * H, now + 2 * H + d).points.at(-1)).toEqual({ t: now + 2 * H, v: 90 });
  for (const d of [-MIN - 1, MIN + 1]) expect(served(50, now + 2 * H, now + 2 * H + d).points).toBeNull();
  expect(served(50, now + 2 * H).points).toHaveLength(3); // a caller that names none
  expect(served(50, now + 2 * H, null).points).toHaveLength(3); // a snapshot without a reset does not disagree
});

// ---------- 2. the line starts at the page's own clock ----------
const card = () => ({ cap: 100, steps: [], chart: { remaining: { rec: [], proj: [], proj24: null }, drain: { rec: [], proj: [], proj24: null }, drainCap: 2 } });
const drawn = (f: any, at: number, T1 = now + 4 * H) => TL.usualLab(card(), f, { now: at, T0: at - D, T1 }).chart.remaining.proj;
const rough = (points: object[], why = "reset") => ({ points: null, reason: "x", rough: { method: "recent-pace", points,
  stop: { at: (points.at(-1) as any).t, why }, rate_per_hour: 10, lookback_hours: 24, span_hours: 1, readings: 2, anchor: "fresh" } });

test("a page clock a moment after the forecast's still draws the rough line", () => {
  const f = rough([{ t: now, v: 50 }, { t: now + 2 * H, v: 70 }]);
  expect(drawn(f, now)).toEqual([{ t: now, v: 50 }, { t: now + 2 * H, v: 30 }]);
  for (const late of [1, 20_000, H]) {
    const line = drawn(f, now + late);
    expect(line).toHaveLength(2);
    expect(line[0].t).toBe(now + late);
    expect(line[0].v).toBeCloseTo(50 - 10 * late / H, 9);
  }
  expect(drawn(f, now - 1)).toHaveLength(2); // a clock before the forecast's starts where the line does
  expect(drawn(f, now + 3 * H)).toEqual([]); // past the end there is nothing left to draw
});

test("both points of a reset stay, at the left edge too, and a full start inferred from its reset stays", () => {
  const f = rough([{ t: now, v: 90 }, { t: now + H, v: 100 }, { t: now + H, v: 0 }, { t: now + 3 * H, v: 20 }]);
  expect(drawn(f, now + 1).slice(1).map((p: any) => [p.t - now, p.v])).toEqual([[H, 0], [H, 100], [3 * H, 80]]);
  expect(drawn(f, now + H).map((p: any) => p.v)).toEqual([0, 100, 80]);
  const full = { points: [{ t: now - 5 * H, v: 0 }, { t: now, v: 0 }, { t: now + 2 * H, v: 20 }], inferred_from: now - 5 * H,
    stop: { at: now + 2 * H, why: "reset" }, weeks: { min: 2, max: 2 }, history_days: 20 };
  for (const at of [now - 1, now]) expect(drawn(full, at)[0]).toEqual({ t: at, v: 100 });
});

// ---------- 4. a run-out later than 14 days ----------
const month = (o: { window?: string; resets_at?: string | null } = {}) => TL.vendorLab("codex", "Codex", { vendors: { codex: { pct: 52, observed_at: iso(now), resets_at: iso(now + 20 * D),
  window: "30d", stale: false, history: [2, 1].map(h => ({ hour: iso(now - h * H), read_at: iso(now - h * H), pct: 52 - h / 8, window: o.window ?? "30d", reset_at: null })), ...o } } },
  { now, T0: now - 7 * D, T1: now + 7 * D });

test("a 30-day window is judged up to its reset, not for 14 days only", () => {
  const lab = month(); // 0.125 points an hour: 48 points last 16 days, the reset is 20 days away
  expect(lab.st.burn.value).toBe("0.1%/h");
  expect(lab.st.poolEmpty).toEqual({ value: "16 d", sub: "at the last 3 h pace" });
  expect(lab.chart.remaining.proj.at(-1).t).toBe(now + 7 * D); // the chart keeps its own span
  expect(month({ resets_at: iso(now + 15 * D) }).st.poolEmpty.value).toBe("None before reset");
  expect(month({ resets_at: null }).st.poolEmpty.value).toBe("Over 14 days"); // no reset known: 14 days, as before
  expect(month({ window: "monthly" }).st.poolEmpty.value).toBe("16 d");
});

// ---------- 5, 8 and 9. used up now ----------
test("a meter that is used up now says so on every path", () => {
  const usual = served(100, now + 2 * H, now + 2 * H);
  expect(TL.usualStats(usual, 100, now).outlook).toEqual({ value: "Empty now", sub: "Resets " + TL.dayHm(now + 2 * H) });
  expect(TL.usualStats(usual, 100, now + 1).outlook.value).toBe("Empty now");
  expect(TL.usualStats(usual, 100, now - 1).outlook.value).toBe("Empty now");
  // The rough line of a used-up meter: still rising, or flat at 100.
  for (const f of [rough([{ t: now, v: 100 }, { t: now, v: 100 }], "full"), rough([{ t: now, v: 100 }, { t: now + 3 * H, v: 100 }])])
    expect(TL.usualStats(f, 100, now).outlook.value).toBe("Empty now");
  expect(TL.meterForecast("five-hour limit", usual, 100, now, null).value).toBe("Empty now");
  // Two accounts: only both together are the pool.
  const two = (a: number, b: number) => TL.sumForecasts([served(a, now + 2 * H, now + 2 * H), served(b, now + 2 * H, now + 2 * H)], now);
  expect(TL.usualStats(two(100, 100), 200, now).outlook.value).toBe("Empty now");
  expect(TL.usualStats(two(100, 90), 200, now).outlook.value).toBe("Runs out " + TL.dayHm(now + 30 * MIN));
});

test("nearly used up is not used up: the time of running out is the crossing itself", () => {
  const said = (pct: number) => TL.usualStats(served(pct, now + 2 * H, now + 2 * H), 100, now).outlook;
  expect(said(99).value).toBe("Runs out " + TL.dayHm(now + 3 * MIN));
  expect(said(99.96).value).toStartWith("Runs out "); // 0.04 short of 100 is seven seconds away, not now
  expect(said(59.97).value).toBe("0% left at the reset"); // the line ends at 99.97: no run-out before the reset
  expect(said(50).value).toBe("10% left at the reset");
});
