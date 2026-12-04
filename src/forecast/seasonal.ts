// The hour-of-week prediction, one implementation for the dashboard and the offline backtest
// (scripts/forecast-backtest/evaluate.ts, #294). Prior-only: every rate comes from intervals that ended before the
// forecast origin, from the same meter's own readings. A missing rate stops the prediction; nothing is filled in.

export const MIN = 60_000, HOUR = 60 * MIN;
export const WEEK_HOURS = 168;
/** Each hour-of-week rate needs this many earlier weeks with a usable reading pair. */
export const MIN_WEEKS = 2;

/** One reading of a meter: when it was taken, the percent USED, and the reset it reported (null: none known). */
export type Reading = { at: number; pct: number; reset: number | null };
export type Episode = { start: number; stop: number; reset: number | null };
export type Point<R extends Reading = Reading> = { row: R; episode: Episode };

const clamp = (pct: number) => Math.max(0, Math.min(100, pct));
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
export function seasonSupport(slots: (Point | null)[], length: number): { rate: number | null; weeks: number }[] {
  return Array.from({ length }, (_, offset) => {
    const rates: number[] = [];
    for (let i = slots.length + offset - WEEK_HOURS; i >= 1; i -= WEEK_HOURS) {
      if (i >= slots.length) continue; // no interval ending beyond the origin
      const a = slots[i-1], b = slots[i];
      if (!a || !b || !a.episode.reset || a.episode !== b.episode || b.row.at - a.row.at < 15 * MIN) continue;
      rates.push(Math.max(0, b.row.pct - a.row.pct) * HOUR / (b.row.at - a.row.at));
    }
    return { rate: rates.length >= MIN_WEEKS ? rates.reduce((a, b) => a + b, 0) / rates.length : null, weeks: rates.length };
  });
}
export const seasonRates = (slots: (Point | null)[], length: number) => seasonSupport(slots, length).map(s => s.rate);

/** Percent used `hours` after the origin, from `pct` at the origin; null when any hour on the way has no rate. */
export function seasonalForecast(rates: (number | null)[], pct: number, hours: number): number | null {
  let accumulated = pct;
  for (let i = 0; i < hours; i++) {
    const rate = rates[i];
    if (rate === null || rate === undefined) return null;
    accumulated += rate * Math.min(1, hours - i);
  }
  return clamp(accumulated);
}

export type SeasonalPath = {
  method: "hour-of-week";
  /** The hour tick the rates are counted from; the path's values at each later tick are the backtest's predictions. */
  origin: number;
  /** The line, % used: the latest reading, then one point per hour, then the reset or the last supported hour. */
  points: { t: number; v: number }[];
  /** Why the line ends where it does. "support": the next hour has fewer than MIN_WEEKS earlier weeks. */
  stop: { at: number; why: "reset" | "support" | "horizon" };
  /** Fewest earlier weeks behind any drawn hour, and the most. */
  weeks: { min: number; max: number };
  /** Days of this meter's readings before the origin. */
  history_days: number;
};
export type SeasonalResult = SeasonalPath | { method: "hour-of-week"; points: null; reason: string; history_days: number };

/**
 * The dashboard's prediction for one meter at `now`: the latest reading carried forward by each coming hour's usual
 * rate, until its reset, the first hour without support, or `horizonHours`. Only readings at or before `now` count.
 */
export function seasonalPath(rows: Reading[], now: number, o: { claude: boolean; horizonHours: number }): SeasonalResult {
  const visible = rows.filter(r => r.at <= now && Number.isFinite(r.pct)).sort((a, b) => a.at - b.at);
  const origin = Math.floor(now / HOUR) * HOUR;
  const firstAt = visible[0]?.at;
  const history_days = firstAt === undefined ? 0 : Math.max(0, Math.floor((origin - firstAt) / (24 * HOUR) * 10) / 10);
  const anchor = visible.at(-1);
  if (!anchor) return { method: "hour-of-week", points: null, reason: "no readings yet", history_days };
  const reset = activeReset(anchor);
  if (reset !== null && reset <= now) return { method: "hour-of-week", points: null, reason: "no reading since its reset", history_days };
  const points = episodes(visible, o.claude);
  const slots = grid(points, origin);
  const support = seasonSupport(slots, o.horizonHours);
  const out = [{ t: anchor.at, v: clamp(anchor.pct) }];
  let v = anchor.pct, min = Infinity, max = 0;
  let stop: SeasonalPath["stop"] = { at: origin + o.horizonHours * HOUR, why: "horizon" };
  for (let k = 0; k < o.horizonHours; k++) {
    const { rate, weeks } = support[k]!;
    const end = origin + (k + 1) * HOUR;
    if (rate === null) { stop = { at: origin + k * HOUR, why: "support" }; break; }
    min = Math.min(min, weeks); max = Math.max(max, weeks);
    if (reset !== null && reset <= end) {
      const fraction = Math.max(0, (reset - Math.max(origin + k * HOUR, anchor.at)) / HOUR);
      v += rate * Math.min(1, fraction);
      out.push({ t: reset, v: clamp(v) });
      stop = { at: reset, why: "reset" };
      break;
    }
    v += rate;
    out.push({ t: end, v: clamp(v) });
  }
  if (out.length < 2) return { method: "hour-of-week", points: null, history_days,
    reason: history_days < 14 ? `needs two earlier weeks of readings; has ${history_days} days`
      : "this hour had too few readings in earlier weeks" };
  return { method: "hour-of-week", origin, points: out, stop, weeks: { min, max }, history_days };
}
