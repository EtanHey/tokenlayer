import { claudeLiveSQL, toMs, vendorLiveSQL, type ClaudeRow, type VendorRow } from "../forecast/history";
import type { ClickHouse } from "../lib/clickhouse";
import { history, type Sample, type Series } from "./history";
import { DAY, H, type Point } from "./project";

type Store = Pick<ClickHouse, "queryJSON">;
export type Level = { machine: string; at: unknown; pct: unknown };
export const sessionsSQL = (from: number, cutoff: number) => `SELECT machine, toUnixTimestamp64Milli(max(ts)) AS at,
 argMax(codex_primary_pct, ts) AS pct FROM tokenlayer.session_events
 WHERE ts >= fromUnixTimestamp64Milli(${from}) AND ts < fromUnixTimestamp64Milli(${cutoff})
 AND codex_primary_minutes = 10080 AND codex_primary_pct BETWEEN 0 AND 100
 GROUP BY machine, toStartOfMinute(ts) ORDER BY at SETTINGS max_execution_time=10`;

// Days here are UTC days: closed at the same moment for everybody, and all of one length, also when the clocks change.
/** One earlier answer: a week for the page's step, and the up to two days its first question may reach into the shown past. */
export const SPAN = 9 * DAY;
/** Read before the stretch, so that its line starts at a known level. */
export const SEED = 7 * DAY;
/** A reading made just before midnight is stored only after it. */
const LATE = 10 * 60_000;
/** Up to when every day is closed. */
export const closedUntil = (now: number) => Math.floor((now - LATE) / DAY) * DAY;
const KEEP_DAYS = 120;
/** How long a day that was read is good for. A sleeping Mac ships its sessions when it wakes, mostly the next morning, at
 * the latest after a weekend: for three days after its end a day is read again after ten minutes, the time a reading may
 * be late anyway. After that nothing is on its way; once a day is enough to let go of the vendors' rows, which expire. */
const SETTLED = 3 * DAY, GOOD = { fresh: LATE, settled: DAY };
export const due = (day: number, read: number, now: number) => now - read >= (now - (day + DAY) < SETTLED ? GOOD.fresh : GOOD.settled);
// For the average week a day read after it had settled is good for ever: the weeks that are over are read once.
const unsettled = (day: number, read: number, now: number) => read - (day + DAY) < SETTLED && now - read >= GOOD.fresh;

/** Whether an earlier answer can end here: a day's start, with the day after it closed too (a line is read across its end). */
export const isBefore = (t: number, now: number) => Number.isSafeInteger(t) && t >= 0 && t % DAY === 0 && t + DAY + LATE <= now;

export type Rows = { claude: ClaudeRow[]; vendors: VendorRow[]; sessions: Level[] };
/** The raw readings of closed days, each kept for a while (see `due`). Questions wait for each other, so none reads a day
 * the one before it has just read. `again` reads every day asked for, however new what is kept; `once` none that was read after it had settled. */
function closedDays(store: Store) {
  const kept = new Map<number, Rows & { read: number }>();
  let turn: Promise<unknown> = Promise.resolve();
  async function read(from: number, until: number, now: number, signal: AbortSignal, how?: "again" | "once" | false) {
    const stale = how === "once" ? unsettled : due;
    const missing: number[] = [];
    for (let day = from; day < until; day += DAY) if (how === "again" || !kept.has(day) || stale(day, kept.get(day)!.read, now)) missing.push(day);
    for (let i = 0; i < missing.length;) {
      const start = missing[i]!;
      let end = start;
      while (missing[i] === end) { end += DAY; i++; }
      const ask = <T>(sql: string) => store.queryJSON<T>(sql + ", max_threads=2", { signal });
      const [claude, vendors, sessions] = await Promise.all([ask<ClaudeRow>(claudeLiveSQL(start, end, now)),
        ask<VendorRow>(vendorLiveSQL(start, end)), ask<Level>(sessionsSQL(start, end))]);
      for (let day = start; day < end; day += DAY) {
        const of = <T extends { at: unknown }>(rows: T[]) => rows.filter(r => Number(r.at) >= day && Number(r.at) < day + DAY);
        kept.set(day, { claude: of(claude), vendors: of(vendors), sessions: of(sessions), read: now });
      }
    }
    const all: Rows = { claude: [], vendors: [], sessions: [] };
    for (let day = from; day < until; day += DAY) {
      const rows = kept.get(day)!;
      kept.delete(day);
      kept.set(day, rows); // the days asked for last are the last to go
      all.claude.push(...rows.claude);
      all.vendors.push(...rows.vendors);
      all.sessions.push(...rows.sessions);
    }
    for (const day of kept.keys()) if (kept.size > KEEP_DAYS) kept.delete(day);
    return all;
  }
  return (...args: Parameters<typeof read>): Promise<Rows> => {
    const mine = turn.then(() => read(...args));
    turn = mine.catch(() => {});
    return mine;
  };
}

// Either meter opens Earlier, but an account joins the weekly pool only at its first weekly reading.
const hasWeekly = "mapContains(ratelimit, 'anthropic-ratelimit-unified-7d-utilization')";
const firstClaude = `SELECT credential AS id, toUnixTimestamp64Milli(min(ts)) AS at,
 if(countIf(${hasWeekly}) = 0, NULL, toUnixTimestamp64Milli(minIf(ts, ${hasWeekly}))) AS weekly_at
 FROM tokenlayer.proxy_usage
 WHERE provider = 'claude' AND (${hasWeekly} OR mapContains(ratelimit, 'anthropic-ratelimit-unified-7d_oi-utilization'))
 GROUP BY id SETTINGS max_execution_time=10, max_threads=2`;
const firstVendor = `SELECT vendor AS id, toUnixTimestamp64Milli(min(observed_at)) AS at FROM tokenlayer.vendor_usage
 WHERE pct BETWEEN 0 AND 100 GROUP BY id SETTINGS max_execution_time=10, max_threads=2`;
export type First = { earliest: Map<string, number>; weekly: Map<string, number> };
/** Since when each account and series has readings. The vendors' go after 30 days, so it is asked anew once a day. */
function firstReadings(store: Store, sql: string) {
  let kept: { day: number; first: Promise<First>; value?: First } | undefined;
  let attempted: number | undefined;
  function read(now: number, signal: AbortSignal, again = false) {
    const day = Math.floor(now / DAY);
    if (!again && kept?.day === day) return kept.first;
    const first = Promise.resolve().then(() => store.queryJSON<{ id: string; at: unknown; weekly_at?: unknown }>(sql, { signal }))
      .then(rows => {
        const earliest = new Map<string, number>(), weekly = new Map<string, number>();
        for (const r of rows) {
          earliest.set(r.id, Number(r.at));
          if (r.weekly_at != null) weekly.set(r.id, Number(r.weekly_at));
        }
        return { earliest, weekly };
      });
    const mine: typeof kept = kept = { day, first };
    first.then(value => { mine.value = value; }, () => { if (kept === mine) kept = undefined; });
    return first;
  }
  // Today's card never waits or retries a failure that day. Earlier can still retry or refresh.
  function today(now: number) {
    const day = Math.floor(now / DAY);
    if (kept?.day === day) return kept.value;
    if (attempted !== day) {
      attempted = day;
      void read(now, AbortSignal.timeout(15_000));
    }
  }
  return { read, today };
}
export function earlierReadings(store: Store) {
  const claude = firstReadings(store, firstClaude), vendors = firstReadings(store, firstVendor);
  async function first(now: number, signal: AbortSignal, again = false) {
    const [own, other] = await Promise.all([claude.read(now, signal, again), vendors.read(now, signal, again)]);
    return { earliest: new Map([...own.earliest, ...other.earliest]), weekly: own.weekly };
  }
  return { days: closedDays(store), first, today: claude.today };
}

export const claudeSamples = (rows: ClaudeRow[], account: string, meter: string): Sample[] =>
  rows.filter(r => r.credential === account && r.meter === meter)
    .map(r => ({ at: Number(r.at), left: 100 - Number(r.u) * 100, reset: toMs(r.reset) }));

type Past = ReturnType<typeof history>["past"];
/** A line cut to [from, until]. Of a reset at `until` only the level before it belongs here: the later stretch has the step. */
export function between(past: Past, from: number, until: number): Past {
  const level = (a: Point, b: Point, t: number) => a[1] + (b[1] - a[1]) * (t - a[0]) / (b[0] - a[0]);
  return past.flatMap(({ kind, pts }) => {
    const out: Point[] = [];
    if (pts[0]![0] < until) pts.forEach((p, i) => {
      const last = pts[i - 1];
      if (last && last[0] < from && p[0] > from) out.push([from, level(last, p, from)]);
      if (p[0] >= from && p[0] <= until && out.at(-1)?.[0] !== until) out.push(p);
      if (last && last[0] < until && p[0] > until) out.push([until, level(last, p, until)]);
    });
    return out.length ? [{ kind, pts: out }] : [];
  });
}
const round = (n: number) => Math.round(n * 100) / 100;
/** The same line in fewer points: a level that stays needs only its first and its last one. */
const thin = (pts: Point[]) => pts.map(([t, v]): Point => [t, round(v)])
  .filter((p, i, all) => !(all[i - 1]?.[1] === p[1] && all[i + 1]?.[1] === p[1]));

/** What a limit's line was from one past time to another, with its resets; no forecast. Worked out as the days shown
 * beside it are (`history`), one day past its end, so a line that crosses the end is read, not guessed. */
export function stretch(series: Series[], from: number, until: number) {
  const { past, past_resets } = history(series, until + DAY, [], Infinity);
  return { past: between(past, from, until).map(s => ({ ...s, pts: thin(s.pts) })),
    past_resets: past_resets.filter(r => r.t >= from && r.t < until).map(r => ({ ...r, gain: round(r.gain) })) };
}
/** The days to read for the stretch that ends at `before`; none when nothing was ever read before it. */
export const reach = (before: number, oldest: number | null) => oldest === null || oldest >= before ? null
  : [Math.max(before - SPAN - SEED, Math.floor(oldest / DAY) * DAY), before + DAY] as const;
