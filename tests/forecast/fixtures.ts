// Synthetic meters with a weekly rhythm, for the forecast's unit, job and render tests. No recorded data.
import { HOUR, MIN, type Reading } from "../../src/forecast/seasonal";

/** 00:00 UTC on the Monday `weeks` weeks after this week's: a relative anchor for the weekday rhythm (no fixed dates). */
export function mondayAhead(weeks = 2, now = Date.now()): number {
  const d = new Date(now);
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime() - ((d.getUTCDay() + 6) % 7) * 24 * HOUR + weeks * 7 * 24 * HOUR;
}

/** Working hours (UTC 08:00-18:00, Monday to Friday) use `busy` points an hour; other hours use `quiet`. */
export const rhythm = (busy = 1.2, quiet = 0.1) => (t: number) => {
  const d = new Date(t), day = d.getUTCDay(), h = d.getUTCHours();
  return day >= 1 && day <= 5 && h >= 8 && h < 18 ? busy : quiet;
};

/**
 * Readings every `everyMin` from `from` to `to`, % used, resetting every `periodH` hours from `firstReset`. `skip`
 * drops readings (an outage). The value is the integral of `rate` since the last reset, so the truth is known.
 */
export function meter(o: { from: number; to: number; firstReset: number; periodH?: number; everyMin?: number;
  rate?: (t: number) => number; skip?: (t: number) => boolean }): Reading[] {
  const period = (o.periodH ?? 168) * HOUR, step = (o.everyMin ?? 20) * MIN, rate = o.rate ?? rhythm();
  let reset = o.firstReset;
  while (reset - period > o.from) reset -= period;
  while (reset <= o.from) reset += period;
  const out: Reading[] = [];
  let used = 0;
  for (let t = o.from; t <= o.to; t += step) {
    if (t >= reset) { used = 0; reset += period; }
    used = Math.min(100, used + rate(t) * step / HOUR);
    if (!o.skip?.(t)) out.push({ at: t, pct: Math.round(used * 10) / 10, reset });
  }
  return out;
}
