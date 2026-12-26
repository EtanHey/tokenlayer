// The hour-of-week prediction, one implementation for the dashboard and the offline backtest
// (scripts/forecast-backtest/evaluate.ts, #294). Prior-only: every rate comes from intervals that ended before the
// forecast origin, from the same meter's own readings. A missing rate stops the prediction; nothing is filled in.

import { LIMITS } from "../dashboard/overview";

export const MIN = 60_000, HOUR = 60 * MIN;
export const WEEK_HOURS = 168;
/** Each hour-of-week rate needs this many earlier weeks with a usable reading pair. */
export const MIN_WEEKS = 2;

/** One reading of a meter: when it was taken, the percent USED, and the reset it reported (null: none known). */
export type Reading = { at: number; pct: number; reset: number | null };
export type Episode = { start: number; stop: number; reset: number | null };
export type Point<R extends Reading = Reading> = { row: R; episode: Episode };

/** Two reports of one reset may differ by header rounding; further apart, they are different reset cycles. */
export const RESET_TOLERANCE_MS = MIN;
/** Hourly rates that add up to 100 can stop a hair below it in floating point. Within this many points it is 100, so a
 * crossing exactly on the hour is not found an hour late, and every reader can compare with 100 itself. */
const ROUNDING = 1e-6;
export const clamp = (pct: number) => pct > 100 - ROUNDING ? 100 : Math.max(0, pct);
export const activeReset = (r: Reading) => r.reset !== null && r.reset > r.at ? r.reset : null;

/** Split readings into reset episodes. Keep every observation, including those that disprove continuity.
 * Drops alone do not establish a new reset clock. Claude's headers jitter by a point, so it needs a 2-point drop. */
export function episodes<R extends Reading>(rows: R[], claude: boolean): Point<R>[] {
  let episode: Episode | undefined, high = 0;
  return rows.map((row, i) => {
    const reset = activeReset(row);
    const drop = claude ? high - row.pct >= 2 : high - row.pct > .5;
    if (!episode || episode.reset !== reset || drop) {
      if (episode) episode.stop = i;
      episode = { start: i, stop: rows.length, reset };
      high = row.pct;
    } else {
      high = Math.max(high, row.pct);
    }
    return { row, episode };
  });
}

/** Last actual observation in each trailing hour (lower bound exclusive) up to `origin`, an hour tick. */
export function grid<R extends Reading>(points: Point<R>[], origin: number): (Point<R> | null)[] {
  if (!points.length) return [];
  const first = Math.min(origin, Math.ceil(points[0]!.row.at / HOUR) * HOUR);
  const slots: (Point<R> | null)[] = [];
  let i = 0;
  for (let clock = first; clock <= origin; clock += HOUR) {
    while (i < points.length && points[i]!.row.at <= clock) i++;
    const p = points[i-1];
    slots.push(p && p.row.at > clock - HOUR ? p : null);
  }
  return slots;
}

/** For each future hour `offset` after the origin: the mean rate (points per hour) of the same hour-of-week in earlier
 * weeks, and how many weeks it came from. A pair must stay inside one known-reset episode, 15 min or more apart. */
export function seasonSupport(slots: (Point | null)[], length: number): { rate: number | null; weeks: number; gaps: number; resets: number; short: number }[] {
  return Array.from({ length }, (_, offset) => {
    const rates: number[] = [];
    let gaps = 0, resets = 0, short = 0;
    for (let back = WEEK_HOURS; back <= WINDOW_DAYS * 24 + offset - 2; back += WEEK_HOURS) {
      const i = slots.length + offset - back;
      if (i >= slots.length) continue; // no interval ending beyond the origin
      const a = slots[i-1], b = slots[i];
      if (!a || !b) { gaps++; continue; }
      if (!a.episode.reset || a.episode.reset !== b.episode.reset) { resets++; continue; }
      if (a.episode !== b.episode || b.row.at - a.row.at < 15 * MIN) { short++; continue; }
      rates.push(Math.max(0, b.row.pct - a.row.pct) * HOUR / (b.row.at - a.row.at));
    }
    return { rate: rates.length >= MIN_WEEKS ? rates.reduce((a, b) => a + b, 0) / rates.length : null, weeks: rates.length, gaps, resets, short };
  });
}
export const seasonRates = (slots: (Point | null)[], length: number) => seasonSupport(slots, length).map(s => s.rate);

/** Percent used at `target`, from `pct` at `origin`, by the hour-of-week `rates` counted from origin's hour tick (rates[0]
 * is the hour that contains the origin). Each hour adds its rate times the share of that hour inside (origin, target],
 * so a mid-hour origin or reset counts elapsed time only. Null when any hour on the way has no rate. At an hour-tick
 * origin this is the backtest's arithmetic exactly. */
export function seasonalAt(rates: (number | null)[], pct: number, origin: number, target: number): number | null {
  const tick = Math.floor(origin / HOUR) * HOUR;
  const hours = (target - tick) / HOUR, skip = (origin - tick) / HOUR;
  let accumulated = pct;
  for (let i = 0; i < hours; i++) {
    const share = Math.min(1, hours - i) - Math.max(0, Math.min(1, skip - i));
    if (share <= 0) continue;
    const rate = rates[i];
    if (rate === null || rate === undefined) return null;
    accumulated += rate * share;
  }
  return clamp(accumulated);
}

/** A reading plus when it became known (Claude: its earliest ingestion; vendors: its own time). */
export type Observation = Reading & { available: number };
export const DAY = 24 * HOUR;
/** Days of readings each forecast learns from: the weekly check's window. */
export const WINDOW_DAYS = 30;
/** The first reading time a forecast at `origin` may use: the window of the weekly run whose last origin is this hour. */
export const historyFrom = (origin: number) => Math.floor(origin / HOUR) * HOUR + HOUR - WINDOW_DAYS * DAY + 1;
/** How old the latest reading may be at the origin (the dashboard's stale rule; Antigravity's CLI is read less often). */
export const FRESH_MINUTES = LIMITS.quotaStaleMin, AGY_FRESH_MINUTES = 30;

export type Basis<R extends Observation> = { visible: R[]; anchor: R; reset: number; points: Point<R>[]; slots: (Point<R> | null)[] };
export type Abstain = "no readings" | "stale" | "unknown reset" | "past reset";
/**
 * Everything one forecast at `origin` stands on, for the backtest's every hourly origin and the dashboard's now alike:
 * only readings taken and known by the origin, the latest of them no older than `freshMinutes`, with a reset still
 * ahead; episodes split on every reading (intrahour drops included); the trailing hour grid up to the origin's tick.
 * `rows` are in time order.
 */
export function forecastBasis<R extends Observation>(rows: R[], origin: number, o: { claude: boolean; freshMinutes: number }):
  { basis: Basis<R>; visible: R[] } | { abstain: Abstain; visible: R[] } {
  // Input order is observation time. A later publication does not get to rewrite a historical origin.
  const visible = rows.filter(r => r.available <= origin && r.at <= origin);
  const anchor = visible.at(-1);
  if (!anchor) return { abstain: "no readings", visible };
  if (origin - anchor.at > o.freshMinutes * MIN) return { abstain: "stale", visible };
  const reset = activeReset(anchor);
  if (reset === null) return { abstain: "unknown reset", visible };
  if (reset <= origin) return { abstain: "past reset", visible };
  const points = episodes(visible, o.claude);
  return { basis: { visible, anchor, reset, points, slots: grid(points, Math.floor(origin / HOUR) * HOUR) }, visible };
}

export type InferredAnchor = {at:number; reset:number};
export function inferredAnchor(a: InferredAnchor | undefined, now:number) {
  return a && Number.isSafeInteger(a.at) && a.at > 0 && a.at <= now && Number.isSafeInteger(a.reset)
    && a.reset > now && a.reset-a.at === 168*HOUR ? a : undefined;
}
export type SeasonalPath = {
  inferred_from?: number;
  method: "hour-of-week";
  /** The forecast origin (the serving time): the line starts here at the latest reading's value. */
  origin: number;
  /** The line, % used, in time order: the origin (an inferred full start comes before it), each hour tick, and the reset
   * or the last supported hour. A line that reaches 100 between two of these has that moment as a point of its own; one
   * that starts at 100 is used up at the origin. */
  points: { t: number; v: number }[];
  /** Why the line ends where it does. "support": the next hour has fewer than MIN_WEEKS earlier weeks. */
  stop: { at: number; why: "reset" | "support" | "horizon" };
  // The reset that ends this line's cycle, also when the line stops before it.
  cycle_end: number;
  /** Fewest earlier weeks behind any drawn hour, and the most. */
  weeks: { min: number; max: number };
  /** Days of this meter's readings in the window before the origin. */
  history_days: number;
};
/** Why there is no line, in one word the page can branch on. */
export type Cause = "no-readings" | "stale" | "unknown-reset" | "past-reset" | "reset-mismatch" | "short-history" | "sparse-hour";
export type SeasonalAbstain = { method: "hour-of-week"; points: null; reason: string; cause: Cause; history_days: number;
  /** The newest reading known at the origin (ISO), or null. */
  last_at: string | null;
  /** Earlier weeks with a usable reading pair at the origin's hour (the usual week needs MIN_WEEKS). */
  hour_weeks: number;
  hour_limits?: string[];
  /** The evidence that would let the line be drawn, in plain words. */
  next: string };
export type SeasonalResult = SeasonalPath | SeasonalAbstain;

const CAUSE: Record<Abstain, Cause> = { "no readings": "no-readings", stale: "stale", "unknown reset": "unknown-reset", "past reset": "past-reset" };
const why = (a: Abstain, freshMinutes: number) => ({
  "no readings": "no readings yet",
  stale: `no reading in the last ${freshMinutes} minutes`,
  "unknown reset": "its reset time is not reported",
  "past reset": "no reading since its reset",
})[a];
const nextFor = (c: Cause, freshMinutes: number, days: number) => ({
  "no-readings": "a first reading",
  stale: `a reading newer than ${freshMinutes} minutes`,
  "unknown-reset": "a reading that reports its reset time",
  "past-reset": "a reading after its reset",
  "reset-mismatch": "a reading from this cycle",
  "short-history": `${Math.max(0.1, Math.round((MIN_WEEKS * 7 - days) * 10) / 10)} more days of readings`,
  "sparse-hour": `readings at this hour in ${MIN_WEEKS} earlier weeks`,
})[c];

/**
 * The dashboard's prediction for one meter at `now`: `forecastBasis` at origin `now`, over the weekly check's window,
 * carried by each coming hour's usual rate (`seasonalAt`, elapsed time only) until its reset, the first hour without
 * support, or `horizonHours`. At an hour tick every point equals the backtest's prediction from the same readings.
 * A crossing between ticks adds one point at the instant usage reaches 100%.
 */
export function seasonalPath(rows: Observation[], now: number,
  o: { claude: boolean; freshMinutes: number; horizonHours: number; inferred?: InferredAnchor;
    /** The reset the card's current reading shows for this meter. Recorded readings whose cycle ends at another time are
     * not of the present one, so they give no line. Null (no reset reported) contradicts nothing. */
    current?: { reset: number | null } }): SeasonalResult {
  const from = historyFrom(now);
  const own = rows.filter(r => r.at >= from && Number.isFinite(r.pct)).sort((a, b) => a.at - b.at);
  const inferred = inferredAnchor(o.inferred, now);
  let b = forecastBasis(own, now, o);
  if (inferred) {
    // Inference anchors capacity only. It never becomes a measured training interval.
    const visible = own.filter(r => r.available <= now && r.at < inferred.at);
    const points = episodes(visible, o.claude);
    b = {visible, basis:{visible, anchor:{at:now,available:now,pct:0,reset:inferred.reset},reset:inferred.reset,
      points, slots:grid(points,Math.floor(now/HOUR)*HOUR)}};
  }
  const firstAt = b.visible[0]?.at;
  const history_days = firstAt === undefined ? 0 : Math.max(0, Math.floor((now - firstAt) / DAY * 10) / 10);
  const last_at = b.visible.length ? new Date(b.visible.at(-1)!.at).toISOString() : null;
  const abstain = (cause: Cause, reason: string, hour: ReturnType<typeof seasonSupport>[number]): SeasonalAbstain =>
    ({ method: "hour-of-week", points: null, reason, cause, history_days, last_at, hour_weeks: hour.weeks,
      hour_limits: [...(hour.gaps ? ["missing readings for one or both hours"] : []),
        ...(hour.resets ? ["unknown or changed reset"] : []),
        ...(hour.short ? ["readings too close together or interrupted by a drop"] : [])],
      next: nextFor(cause, o.freshMinutes, history_days) });
  if ("abstain" in b) {
    // Coverage at this hour from what is on record, so a stale or reset meter still says how much history it has.
    const hour = seasonSupport(grid(episodes(b.visible, o.claude), Math.floor(now / HOUR) * HOUR), 1)[0]!;
    return abstain(CAUSE[b.abstain], why(b.abstain, o.freshMinutes), hour);
  }
  const { anchor, reset, slots } = b.basis;
  if (typeof o.current?.reset === "number" && Math.abs(o.current.reset - reset) > RESET_TOLERANCE_MS)
    return abstain("reset-mismatch", "the recorded readings belong to a different reset cycle than the current reading", seasonSupport(slots, 1)[0]!);
  const tick = Math.floor(now / HOUR) * HOUR;
  const support = seasonSupport(slots, o.horizonHours);
  const rates = support.map(s => s.rate);
  const out = [{ t: now, v: clamp(anchor.pct) }];
  let min = Infinity, max = 0;
  let stop: SeasonalPath["stop"] = { at: tick + o.horizonHours * HOUR, why: "horizon" };
  for (let k = 0; k < o.horizonHours; k++) {
    const { rate, weeks } = support[k]!;
    const end = tick + (k + 1) * HOUR;
    if (rate === null) { stop = { at: Math.max(now, tick + k * HOUR), why: "support" }; break; }
    min = Math.min(min, weeks); max = Math.max(max, weeks);
    const t = Math.min(reset, end);
    const v = seasonalAt(rates, anchor.pct, now, t)!;
    const prev = out.at(-1)!;
    if (prev.v < 100 && v === 100) {
      const crossing = prev.t + (100 - prev.v) * HOUR / rate;
      if (crossing > prev.t && crossing < t) out.push({ t: crossing, v: 100 });
    }
    out.push({ t, v });
    if (reset <= end) {
      stop = { at: reset, why: "reset" };
      break;
    }
  }
  if (out.length < 2) return history_days < MIN_WEEKS * 7
    ? abstain("short-history", `needs two earlier weeks of readings; has ${history_days} days`, support[0]!)
    : abstain("sparse-hour", "this hour had too few readings in earlier weeks", support[0]!);
  return { method: "hour-of-week", origin: now, points: inferred ? [{t:inferred.at,v:0}, ...out] : out, ...(inferred ? {inferred_from:inferred.at} : {}), stop, cycle_end: reset, weeks: { min, max }, history_days };
}
