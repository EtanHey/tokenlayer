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
