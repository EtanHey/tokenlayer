// Cut D: the page's usual-week arithmetic (src/dashboard/overview.js), run in a vm with no DOM: the pooled line, the
// measured-error words, the abstaining stats and the card sort keys.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(readFileSync("src/dashboard/overview.js", "utf8"), context);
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
