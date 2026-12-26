import { overviewSource } from "../../src/dashboard/overview-source";
// Cut D: the page's usual-week arithmetic (src/dashboard/overview.js), run in a vm with no DOM: the pooled line, the
// measured-error words, the abstaining stats and the card sort keys.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), context);
const TL = context.TL;
const H = 3_600_000;
const now = Math.floor(Date.now() / H) * H;
const line = (v0: number, perHour: number, hours: number, why = "reset") => ({ method: "hour-of-week",
  points: Array.from({ length: hours + 1 }, (_, i) => ({ t: now + i * H, v: v0 + perHour * i })),
  stop: { at: now + hours * H, why }, weeks: { min: 2, max: 4 }, history_days: 30 });

test("the pooled line adds each account's own line and ends where the first one ends", () => {
  const f = TL.sumForecasts([line(80, 1, 10), line(14, 2, 6, "support")], now);
  expect(f.points[0]).toEqual({ t: now, v: 94 });
  expect(f.points.at(-1)).toEqual({ t: now + 6 * H, v: 80 + 6 + 14 + 12 });
  expect(f.stop.why).toBe("support");
  expect(f.weeks).toEqual({ min: 2, max: 4 });
});

test("the pooled line abstains when any account has none: no flat line", () => {
  expect(TL.sumForecasts([line(80, 1, 10), { points: null, reason: "needs two earlier weeks of readings; has 3 days" }], now)).toBeNull();
  expect(TL.sumForecasts([], now)).toBeNull();
  const s = TL.usualStats({ points: null, reason: "needs two earlier weeks of readings; has 3 days" }, 100, now);
  expect(s.outlook).toEqual({ value: "No prediction yet", sub: "Needs two earlier weeks of readings; has 3 days" });
  expect(s.basis).toBeNull();
});

test("measured error reads per horizon, dated, with thin samples and approximate replays said plainly", () => {
  const h = (n: number, mae: number | null, cycles = 3) => ({ n, mae, coverage: 0.8, pace_mae: null, paired: 0, completed_cycles: cycles, thin: n < 30 || cycles < 2 });
  const day = (t: number) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Asia/Jerusalem" });
  const week = 7 * 24 * H, scored = now - 4 * 24 * H;
  const words = TL.measuredWords({ scored_at: new Date(scored).toISOString(), qualified: false,
    horizons: { "6h": h(120, 1.84), "24h": h(12, 4.1), reset: h(0, null, 0) } });
  expect(words.startsWith(`Checked `) && words.includes(` ${day(scored)}. `)).toBe(true);
  expect(words).toContain("6 h ahead: off by 1.8 pts on average (120 checks)");
  expect(words).toContain("24 h ahead: off by 4.1 pts on average (thin sample: 12 checks, 3 full cycles)");
  expect(words).toContain("at the reset: not measured yet");
  expect(words).toContain("Approximate: this provider's readings carry no arrival time.");
  expect(TL.measuredWords({ scored_at: null, reason: "this meter was not in the last weekly check" }))
    .toBe("Accuracy not measured yet: this meter was not in the last weekly check.");
  // A failed check keeps the last valid date and says the newer one failed.
  const failed = TL.measuredWords({ scored_at: new Date(scored - week).toISOString(), failed_at: new Date(scored).toISOString(), horizons: {} });
  expect(failed.startsWith("The last weekly check failed ")).toBe(true);
  expect(failed).toContain(` ${day(scored)}; showing the `);
  expect(failed).toContain(` ${day(scored - week)} result.`);
});

test("cards without a ceiling sort as out of 100%, never as NaN", () => {
  // Codex and Grok Build cards carry no cap; a NaN key left every sort in the default order.
  const keys = TL.sortKeys({ used: 54, reset: now + 2 * H }, now);
  expect(keys.left).toBeCloseTo(0.46, 5);
  expect(TL.sortKeys({ used: 94, cap: 200 }, now).left).toBeCloseTo(0.53, 5);
  expect(TL.sortKeys({ used: null }, now).left).toBe(Infinity);
});

test("at the pool's first reset only the accounts resetting then give their share back", () => {
  // #295 round one, finding 6: 70 points on the account resetting first, 20 on the later one. The badge said 90.
  const flat = (v: number, hours: number) => ({ points: [{ t: now, v }, { t: now + hours * H, v }], stop: { at: now + hours * H, why: "reset" },
    weeks: { min: 2, max: 2 }, history_days: 21 });
  const pooled = TL.sumForecasts([flat(70, 1), flat(20, 2)], now);
  expect(pooled.stop.at).toBe(now + H);
  expect(pooled.gain).toBe(70);
  const lab = TL.usualLab({ cap: 200, chart: { drain: { rec: [] }, remaining: {} }, steps: [] }, pooled, { now, T1: now + 3 * H });
  expect(lab.steps).toEqual([{ t: now + H, gain: 70 }]);
  // Two accounts resetting at the same moment both count.
  expect(TL.sumForecasts([flat(70, 1), flat(20, 1)], now).gain).toBe(90);
  // A pool line that stops for want of history has no reset badge at all.
  expect(TL.sumForecasts([line(80, 1, 10), line(14, 2, 6, "support")], now).gain).toBeNull();
});

test("accuracy reads as one row per horizon; another limit says off, not tracked or why it has no line", () => {
  const h = (n: number, mae: number | null) => ({ n, mae, completed_cycles: 3, thin: n < 30 });
  const rows = TL.measuredRows({ scored_at: new Date(now).toISOString(), horizons: { "6h": h(120, 1.84), "24h": h(12, 4.1), reset: h(0, null) } });
  expect(rows.rows.map((r: any) => [r.h, r.miss, r.checks])).toEqual([
    ["6 h ahead", "off by 1.8 pts on average", "120 checks"],
    ["24 h ahead", "off by 4.1 pts on average", "thin sample: 12 checks, 3 full cycles"],
    ["at the reset", "not measured yet", null]]);
  expect(TL.meterForecast("Fable weekly limit", null, 100, now, { off: "Not on this account" })).toEqual(
    { name: "Fable weekly limit", off: true, value: "Off", sub: "Not on this account" });
  expect(TL.meterForecast("weekly limit", null, 100, now, { untracked: "only the tightest limit's readings are recorded" }).value).toBe("Not tracked");
  expect(TL.meterForecast("5-hour limit", null, 100, now, { missing: "no reading since its reset" }).value).toBe("No prediction");
  const own = TL.meterForecast("five-hour limit", { ...line(40, 2, 3), measured: { scored_at: new Date(now).toISOString(), horizons: { reset: h(33, 43.7) } } }, 100, now);
  expect(own.value).toBe("54% left at the reset");
  expect(own.rows.rows[2].miss).toBe("off by 43.7 pts on average");
});

test("a line that stops for want of history says up to when, in plain words", () => {
  const s = TL.usualStats(line(40, 1, 3, "support"), 100, now);
  expect(s.outlook.sub.startsWith("not enough history past ")).toBe(true);
  expect(TL.usualStats(null, 100, now).outlook.sub).toBe("not enough history to predict yet");
});

test("a forecast that ends about a week ahead names the date, so it never reads as now", () => {
  const near = now + 6 * 24 * H - H, far = now + 7 * 24 * H, p = TL.il(far), date = `${p.d} ${p.mon} ${TL.hm(far)}`;
  const said = (t: number) => [
    TL.usualStats(line(40, 0.1, (t - now) / H, "support"), 100, now).outlook,
    TL.roughStats(rough(40, 0.1, (t - now) / H, "horizon"), 100, now).outlook,
    TL.roughStats({ ...rough(40, 0.1, (t - now) / H), method: "shared-pace" }, 100, now).outlook];
  for (const o of said(far)) expect(o.value).toEndWith("% left by " + date);
  expect(said(far)[0].sub).toBe("not enough history past " + date);
  for (const o of said(near)) expect(o.value).toEndWith("% left by " + TL.dayHm(near));
});

// U2-forecast: a meter the usual week cannot predict shows a rough line marked rough, or says why and what it needs.
const rough = (v0: number, perHour: number, hours: number, why = "reset") => ({ method: "recent-pace", origin: now,
  points: [{ t: now, v: v0 }, { t: now + hours * H, v: v0 + perHour * hours }], stop: { at: now + hours * H, why },
  rate_per_hour: perHour, lookback_hours: 24, span_hours: 18.4, readings: 96, anchor: "held" });
const stale = { method: "hour-of-week", points: null, cause: "stale", reason: "no reading in the last 10 minutes",
  last_at: new Date(now - 2 * H).toISOString(), history_days: 27.4, hour_weeks: 3, next: "a reading newer than 10 minutes" };

test("U2: no usual week but a rough line: its stats say rough, its basis and that the usual week is missing and why", () => {
  const s = TL.usualStats({ ...stale, rough: rough(40, 1, 20) }, 100, now);
  expect(s.rough).toBe(true);
  expect(s.outlook.value).toBe("40% left at the reset");
  expect(s.outlook.sub).toContain("if the last 24 h pace holds");
  expect(s.basis).toEqual({ value: "1%/h over 18 h", sub: "96 readings, unchanged since the last; a straight line, blind to the time of day" });
  expect(s.why).toBe(`No reading in the last 10 minutes; last read ${TL.dayHm(now - 2 * H)}; 27 days on record, 3 earlier weeks at this hour`);
  expect(s.need).toBe("a reading newer than 10 minutes");
  // Neither line: the reason, the last reading, the history on record, and what it needs.
  const none = TL.usualStats({ ...stale, rough: { method: "recent-pace", points: null, cause: "stale", reason: "x" } }, 100, now);
  expect(none.outlook.value).toBe("No prediction yet");
  expect(none.outlook.sub).toContain("27 days on record");
  expect(none.need).toBe("a reading newer than 10 minutes");
  expect(none.rough).toBeUndefined();
});

test("U2: the drawn line is the rough one, carries no measured error, and never becomes a usual-week line", () => {
  const lab = { cap: 100, steps: [], chart: { remaining: { rec: [], proj: [], proj24: null }, drain: { rec: [], proj: [], proj24: null }, drainCap: 2 } };
  const rng = { now, T0: now - 48 * H, T1: now + 72 * H };
  const measured = { scored_at: new Date(now).toISOString(), horizons: {} };
  const shown = TL.usualLab(lab, { ...stale, measured, rough: rough(40, 1, 20) }, rng);
  expect(shown.usual.rough).toBe(true);
  expect(shown.usual.rows).toBeNull();
  expect(shown.usual.words).toBeNull();
  expect(shown.chart.remaining.proj.at(-1)).toEqual({ t: now + 20 * H, v: 40 });
  // With a usual-week line the rough one is never drawn.
  const usual = TL.usualLab(lab, { ...line(40, 1, 20), measured, rough: rough(40, 3, 20) }, rng);
  expect(usual.usual.rough).toBe(false);
  expect(usual.chart.remaining.proj.at(-1)!.v).toBe(40);
  expect(usual.usual.rows).not.toBeNull();
  // Another limit's rough summary says so and has no accuracy rows.
  const other = TL.meterForecast("Fable weekly limit", { ...stale, measured, rough: rough(10, 0.5, 10) }, 100, now, null);
  expect(other).toMatchObject({ rough: true, rows: null, need: "a reading newer than 10 minutes" });
});

test("U2: rough lines pool to a rough line; a usual-week line and a rough one never mix", () => {
  const pooled = TL.sumForecasts([rough(40, 1, 20), rough(20, 2, 10, "full")], now);
  expect(pooled.method).toBe("recent-pace");
  expect(pooled.points.at(-1)).toEqual({ t: now + 10 * H, v: 50 + 40 });
  // The pool's line ends where one account fills, which is not the pool running out.
  expect(pooled.stop.why).toBe("first-full");
  expect(TL.roughStats(pooled, 200, now).outlook.sub).toBe("when the first account runs out, if the last 24 h pace holds");
  expect(pooled.rate_per_hour).toBe(3);
  expect(TL.sumForecasts([line(40, 1, 20), null], now)).toBeNull();
});

// #300 review F2: a rough line ending past the chart's last date is clipped there, with the edge interpolated.
test("U2: a rough line longer than the chart is cut at the chart's edge, not dropped; its stats keep the full line", () => {
  const lab = { cap: 100, steps: [], chart: { remaining: { rec: [], proj: [], proj24: null }, drain: { rec: [], proj: [], proj24: null }, drainCap: 2 } };
  const r = rough(20, 0.4, 200, "full");
  const shown = TL.usualLab(lab, { ...stale, rough: r }, { now, T0: now - 48 * H, T1: now + 144 * H });
  const proj = shown.chart.remaining.proj;
  expect(proj.length).toBe(2);
  expect(proj.at(-1).t).toBe(now + 144 * H);
  expect(proj.at(-1).v).toBeCloseTo(100 - (20 + 0.4 * 144), 6);
  expect(shown.usual.stats.outlook.value).toBe("Runs out " + TL.dayHm(now + 200 * H));
  // A seasonal line is cut the same way.
  const s = TL.usualLab(lab, line(20, 0.4, 200), { now, T0: now - 48 * H, T1: now + 144.5 * H });
  expect(s.chart.remaining.proj.at(-1).t).toBe(now + 144.5 * H);
});

// #300 review F3: a pooled rough basis names each account's own rate, span and readings, never one shared window.
test("U2: the pooled rough basis keeps each account's own coverage", () => {
  const a = { ...rough(0, 1.002, 30), span_hours: 23, readings: 2 }, b = { ...rough(10, 9.524, 9), span_hours: 1.1, readings: 2 };
  const pool = TL.sumForecasts([a, b], now, ["a", "b"]);
  const basis = TL.roughStats(pool, 200, now).basis;
  expect(basis.value).toBe("10.5%/h together");
  expect(basis.sub).toBe("a: 1%/h over 23 h (2 readings); b: 9.5%/h over 1.1 h (2 readings); straight lines, blind to the time of day");
});

// #300 review informational: when neither line is available, both reasons are said, the rough one plainly.
test("U2: no usual week and no rough line: the card says what limits each", () => {
  const s = TL.usualStats({ ...stale, rough: { method: "recent-pace", points: null, cause: "stale", reason: "its current level is unknown: the last reading is old and use since then is not ruled out" } }, 100, now);
  expect(s.roughWhy).toBe("its current level is unknown: the last reading is old and use since then is not ruled out");
});

// #300 review round 2, B1: two accounts resetting at different times. The pool stops at the earlier reset (each account's
// line is already bounded by its own current reset on the server) and only the account resetting there gives its share back.
test("U2: the combined Claude rough line stops at the first account's reset, never past it", () => {
  const a = rough(60, 1, 3, "reset"), b = rough(20, 0.5, 50, "reset");
  const pool = TL.sumForecasts([a, b], now, ["a", "b"]);
  expect(Math.max(...pool.points.map((p: any) => p.t))).toBe(now + 3 * H);
  expect(pool.stop).toEqual({ at: now + 3 * H, why: "reset" });
  expect(pool.points.at(-1)).toEqual({ t: now + 3 * H, v: 63 + 21.5 });
  expect(pool.gain).toBe(63);
  expect(TL.roughStats(pool, 200, now).outlook.sub).toBe(TL.dayHm(now + 3 * H) + ", if the last 24 h pace holds");
  // Swapped order: same answer.
  expect(TL.sumForecasts([b, a], now, ["b", "a"]).stop).toEqual({ at: now + 3 * H, why: "reset" });
});
