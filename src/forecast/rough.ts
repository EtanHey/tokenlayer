// The rough estimate the page shows when the usual week cannot be drawn: one straight line at the meter's own average
// pace over the last day of its current reset cycle. It is not the usual week, is never scored as it, and says so.
// It needs a known current level (a fresh reading, or a held one: proven unchanged since by zero requests), a reset
// still ahead, and two distinct readings spread over the minimum span. It never reaches back across a reset or drop, nor past one ahead.
import { HOUR, MIN, activeReset, episodes, inferredAnchor, type InferredAnchor, type Observation } from "./seasonal";

/** How far back the rough pace looks, inside the current reset cycle. */
export const ROUGH_LOOKBACK_HOURS = 24;
/** The fewest minutes between the pace's first and last points. */
export const ROUGH_MIN_SPAN_MIN = 60;

/** Two reports of one reset may differ by header rounding; further apart, they are different reset cycles. */
export const RESET_TOLERANCE_MS = 60_000;
export type RoughCause = "no-readings" | "stale" | "unknown-reset" | "past-reset" | "short-span" | "reset-mismatch";
export type RoughPath = {
  method: "recent-pace";
  origin: number;
  /** % used: now, then (when it gets there before the reset) the moment it is full, else the reset or the horizon. */
  points: { t: number; v: number }[];
  stop: { at: number; why: "full" | "reset" | "horizon" };
  /** % an hour, never below zero. */
  rate_per_hour: number;
  lookback_hours: number;
  /** Hours between the pace's first point and its last (now, for a held meter). */
  span_hours: number;
  readings: number;
  /** fresh: the latest reading is recent; held: proven unchanged since an older one. */
  anchor: "fresh" | "held" | "inferred";
  inferred_from?: number;
  rate_read_at?: number;
};
export type RoughResult = RoughPath | { method: "recent-pace"; points: null; cause: RoughCause; reason: string };

const clamp = (pct: number) => Math.max(0, Math.min(100, pct));

export function roughPath(rows: Observation[], now: number,
  o: { claude: boolean; freshMinutes: number; horizonHours: number; held?: boolean; lookbackHours?: number; inferred?: InferredAnchor;
    /** The reset the card's current reading shows for this same meter. Given, it must confirm the recorded cycle and
     * bounds the line; null means the current reading reports none, so the cycle cannot be confirmed. */
    current?: { reset: number | null } }): RoughResult {
  const no = (cause: RoughCause, reason: string): RoughResult => ({ method: "recent-pace", points: null, cause, reason });
  const inferred = inferredAnchor(o.inferred, now);
  if (inferred) {
    const prior = rows.filter(r=>r.at < inferred.at && r.at <= now && r.available <= now).sort((a,b)=>a.at-b.at);
    const last = prior.at(-1);
    if (!last) return no("no-readings", "full inferred from reset; no measured history for a rough pace");
    // Only the cycle that just ended speaks for the pace: an older episode's rate is not "recent".
    if (last.at < inferred.at - 7 * 24 * HOUR)
      return no("stale", "full inferred from reset; the last measured pace is older than the cycle before it");
    // Reuse one measured episode's pace, never infer use between the reset and now.
    const previous = roughPath(prior, last.at, {...o,inferred:undefined,current:undefined,held:false});
    if (!previous.points) return previous;
    const full = previous.rate_per_hour > 0 ? now + 100/previous.rate_per_hour*HOUR : Infinity;
    const end = Math.min(full,inferred.reset,now+o.horizonHours*HOUR);
    return {...previous, origin:now, anchor:"inferred", inferred_from:inferred.at, rate_read_at:last.at,
      points:[{t:inferred.at,v:0},{t:now,v:0},{t:end,v:clamp(previous.rate_per_hour*(end-now)/HOUR)}],
      stop:{at:end,why:end===full?"full":end===inferred.reset?"reset":"horizon"}};
  }
  const visible = rows.filter(r => r.available <= now && r.at <= now && Number.isFinite(r.pct)).sort((a, b) => a.at - b.at);
  const anchor = visible.at(-1);
  if (!anchor) return no("no-readings", "no readings yet");
  const reset = activeReset(anchor);
  if (reset === null) return no("unknown-reset", "its reset time is not reported, so no line is drawn across it");
  if (reset <= now) return no("past-reset", "no reading since its reset");
  let bound = reset;
  if (o.current) {
    const cur = o.current.reset;
    if (cur === null || !Number.isFinite(cur)) return no("unknown-reset", "the current reading reports no reset time, so the recorded cycle cannot be confirmed");
    if (cur <= now) return no("past-reset", "no reading since its reset");
    if (Math.abs(cur - reset) > RESET_TOLERANCE_MS)
      return no("reset-mismatch", "the recorded readings belong to a different reset cycle than the current reading; it needs readings from this cycle");
    // Header rounding: never draw past the earlier of the two reports.
    bound = Math.min(reset, cur);
  }
  const fresh = now - anchor.at <= o.freshMinutes * MIN;
  if (!fresh && !o.held) return no("stale", "its current level is unknown: the last reading is old and use since then is not ruled out");
  const lookback = o.lookbackHours ?? ROUGH_LOOKBACK_HOURS;
  const points = episodes(visible, o.claude);
  const episode = points.at(-1)!.episode;
  const cycle = points.filter(p => p.episode === episode && p.row.at >= now - lookback * HOUR).map(p => p.row);
  const minMinutes = o.claude ? ROUGH_MIN_SPAN_MIN : 15;
  if (cycle.length < 2) {
    const count = cycle.length === 0 ? "no readings" : "only one reading";
    return no("short-span", `${count} in the last ${lookback} h of this reset cycle; needs two at least ${minMinutes} minutes apart`);
  }
  const first = cycle[0]!;
  // A held meter's level is known up to now: the idle time since its last reading is real, flat use.
  const end = fresh ? anchor.at : now;
  const span = end - first.at;
  if (span < minMinutes * MIN)
    return no("short-span", `needs readings at least ${minMinutes} min apart in this reset cycle; has ${Math.round(span / MIN)} min`);
  const rate = Math.max(0, (anchor.pct - first.pct) / (span / HOUR));
  const v0 = clamp(anchor.pct), horizon = now + o.horizonHours * HOUR;
  const full = rate > 0 ? now + (100 - v0) / rate * HOUR : Infinity;
  const stopAt = Math.min(full, bound, horizon);
  const stop = { at: stopAt, why: stopAt === full ? "full" as const : stopAt === bound ? "reset" as const : "horizon" as const };
  return { method: "recent-pace", origin: now, points: [{ t: now, v: v0 }, { t: stopAt, v: clamp(v0 + rate * (stopAt - now) / HOUR) }],
    stop, rate_per_hour: Math.round(rate * 1000) / 1000, lookback_hours: lookback, span_hours: Math.round(span / HOUR * 10) / 10,
    readings: cycle.length, anchor: fresh ? "fresh" : "held" };
}
