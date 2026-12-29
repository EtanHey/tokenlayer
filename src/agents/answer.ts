// GET /api/agents-page: what the Agents page draws, and nothing else. How many conversations work now, in the last hour,
// in a usual hour at this time of day, and in every hour and six hours the store still holds, per Mac and on both.
// An unknown number is null, never 0. Only the open day is read for every answer; a closed one is kept, and read again now
// and then behind the answer. After a start the first answer holds today and yesterday; the days before them follow.
import type { ClickHouse } from "../lib/clickhouse";
import { SESSION_RETENTION_DAYS as KEEP_DAYS } from "../lib/session-retention";

type Store = Pick<ClickHouse, "queryJSON">;
export type Mac = "m1" | "m4";
/** One card. `late`: the Mac's last good word is older than LATE; its `now` is then the count at that word. */
export type View = { now: number | null; hour: number | null; usual: number | null; heard: number | null; late: boolean };
type Counts = { m1: (number | null)[]; m4: (number | null)[]; both: (number | null)[] };
export type AgentsAnswer = { at: number; m1: View; m4: View; both: Omit<View, "heard" | "late">;
  /** Closed days without a count, oldest first: from when to when, and whether reading them failed (else they are on their way). */
  unread: [from: number, to: number, failed: boolean][];
  /** Hour bars, one after the other from `from`, the oldest hour the store still holds whole; the last one is still filling. */
  hours: Counts & { from: number };
  /** Six-hour bars from 00, 06, 12 and 18 Israel time. Their starts are said: a clock change makes one five or seven hours long. */
  six: Counts & { t: number[] } };

const MIN = 60_000, H = 60 * MIN, DAY = 24 * H, SLOT = 5 * MIN, SIX = 6 * H, TZ = "Asia/Jerusalem";
const MACS = ["m1", "m4"] as const, ALL = ["m1", "m4", "both"] as const;
/** Working now: wrote something in the last five minutes. */
const RUNNING = 5 * MIN;
/** The shipper gives a word a minute: three missed ones in a row and the Mac is late. */
const LATE = 3 * MIN;
/** "Usually": the middle of the same 60 minutes on the last 14 days, and at least 7 of them must be known. */
const USUAL_DAYS = 14, USUAL_NEEDS = 7;
/** 120 six-hour bars never reach the oldest partial hour of the 30 days kept by schema/011. */
const BARS = 120;
/** Rows can come long after their day: from a file that could not be read, or was found late. A good word does not rule that
 * out (src/ship/heartbeat.ts). So a closed day is read again: for three days every REREAD, then once a day, and every REREAD
 * when a Mac that had given no good word CLOSES after that day's end is heard again. */
const CLOSES = 45 * MIN, REREAD = 10 * MIN, YOUNG_DAYS = 3;
const FRESH = 20_000;
/** Closed days are read this many at a time: about the rows of the old page's week, which took the hub 2 to 3 s cold, where
 * a read may take 10. A stretch that fails is tried at half its size, down to one day. A day that fails alone is left for
 * RETRY, longer each time, and the others go on; two such in a row, and nothing but today is read for RETRY. */
const STRETCH = 8, RETRY = 5 * MIN;
/** The dashboard's login may ask eight questions at once (config/clickhouse.xml.template), and the Usage page has six. */
const AT_ONCE = 2;

// ---------- Israel time ----------
const parts = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
  hour: "numeric", minute: "numeric", second: "numeric" });
/** The Israel clock at t, written as if it were UTC. */
function wall(t: number) {
  const p = Object.fromEntries(parts.formatToParts(t).map(x => [x.type, Number(x.value)]));
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) + ((t % 1000) + 1000) % 1000;
}
/** The moment the Israel clock shows `w`, or null when it skips that time. */
function moment(w: number) {
  let t = w - 2 * H;
  for (let i = 0; i < 2; i++) t += w - wall(t);
  return wall(t) === w ? t : null;
}
const dayOf = (t: number) => Math.floor(wall(t) / DAY);
/** Midnight, 06:00, 12:00 and 18:00 are never skipped: the clock changes at two at night. */
const midnight = (day: number) => moment(day * DAY)!;
const sixOf = (t: number) => Math.floor(wall(t) / SIX);

// ---------- the store ----------
const clockSQL = `SELECT toUnixTimestamp64Milli(now64(3)) AS now, ${MACS.map(m => `
 toUnixTimestamp64Milli(maxIf(ingested_at, machine = '${m}' AND result = 'ok')) AS ${m}_heard,
 toUnixTimestamp64Milli(maxIf(ingested_at, machine = '${m}' AND result = 'ok' AND ingested_at < now64(3) - INTERVAL 5 MINUTE)) AS ${m}_settled,
 toUnixTimestamp64Milli(minIf(ingested_at, machine = '${m}' AND result = 'ok')) AS ${m}_first,
 toUnixTimestamp64Milli(maxIf(ingested_at, machine = '${m}')) AS ${m}_any`).join(",")}
 FROM tokenlayer.ship_heartbeat WHERE ingested_at <= now64(3) SETTINGS max_execution_time=5`;
const ms = (t: number) => `fromUnixTimestamp64Milli(${Math.floor(t)})`;
const agentsIn = "session_id != '' AND machine IN ('m1', 'm4')";
/** The counts at a moment. The row without a machine counts a conversation seen on both Macs once. */
const countsSQL = (at: number) => `SELECT machine, uniqExactIf(session_id, ts >= ${ms(at - RUNNING)}) AS running, uniqExact(session_id) AS hour
 FROM tokenlayer.session_events WHERE ts >= ${ms(at - H)} AND ts <= ${ms(at)} AND ${agentsIn}
 GROUP BY GROUPING SETS ((machine), ()) SETTINGS max_execution_time=5`;
/** A late Mac's five-minute count and the two bars containing its last good word. Clip each Mac before
 * taking the distinct union. Keep whole days intact so a new word restores their counts immediately. */
function boundarySQL(at: number, { now, words }: Base) {
  const hour = Math.floor(at / H) * H, quarter = sixOf(at), start = moment(quarter * SIX)!, end = moment((quarter + 1) * SIX)!;
  const covered = MACS.map(m => {
    const last = words[m].heard;
    const through = last && now - last > LATE ? last : now - 1; // daysSQL excludes now, a last good word is inclusive
    return `(machine = '${m}' AND ts <= ${ms(through)})`;
  }).join(" OR ");
  return `SELECT machine, uniqExactIf(session_id, ts >= ${ms(at - RUNNING)} AND ts <= ${ms(at)}) AS running,
   uniqExactIf(session_id, ts >= ${ms(hour)} AND ts < ${ms(hour + H)}) AS hour, uniqExactIf(session_id, ts >= ${ms(start)}) AS six
   FROM tokenlayer.session_events WHERE ts >= ${ms(Math.min(start, at - RUNNING))} AND ts < ${ms(end)} AND session_id != '' AND (${covered})
   GROUP BY GROUPING SETS ((machine), ()) SETTINGS max_execution_time=5`;
}
/** Every count of a stretch of whole days, in one read: by hour (h), by six Israel hours (q), and for each five-minute
 * mark from `marks` on the 60 minutes before it (w). It starts an hour early, so the first windows are whole. */
const daysSQL = (from: number, to: number, marks: number) => `SELECT machine, x.1 AS kind, x.2 AS k, uniqExact(session_id) AS n, toUnixTimestamp64Milli(max(last)) AS last
 FROM (SELECT machine, session_id, intDiv(toUnixTimestamp(ts), 300) AS slot, max(ts) AS last, toDateTime(slot * 300, '${TZ}') AS il
  FROM tokenlayer.session_events WHERE ts >= ${ms(from - H)} AND ts < ${ms(to)} AND ${agentsIn} GROUP BY machine, session_id, slot)
 ARRAY JOIN arrayConcat(
  if(slot * 300 >= ${from / 1000}, [('h', toUInt64(intDiv(slot, 12))), ('q', toUInt64(toUInt32(toDate(il)) * 4 + intDiv(toHour(il), 6)))], []),
  if(slot * 300 >= ${marks / 1000 - 3600}, arrayMap(i -> ('w', toUInt64(slot + i)), range(1, 13)), [])) AS x
 GROUP BY GROUPING SETS ((machine, kind, k), (kind, k)) SETTINGS max_execution_time=10, max_threads=2`;

type Row = { machine: string; kind: "h" | "q" | "w"; k: unknown; n: unknown; last: unknown };
type Count = { machine: string; running: unknown; hour: unknown };
type BoundaryCount = Count & { six: unknown };
type Word = { heard: number; settled: number; first: number; any: number };
type Cell = Partial<Record<typeof ALL[number], number>>;
/** What an answer is made from, beside the kept days: the store's time, each Mac's words, the counts, and a late Mac's count at its last word. */
type Base = { now: number; words: Record<Mac, Word>; counts: Count[]; then: Partial<Record<Mac, { at: number; n: number; bars?: BoundaryCount[] }>> };
const middle = (all: number[]) => {
  const s = all.sort((a, b) => a - b), i = s.length >> 1;
  return Math.round(s.length % 2 ? s[i]! : (s[i - 1]! + s[i]!) / 2);
};
const countOf = (rows: Count[], machine: string) => { const r = rows.find(x => x.machine === machine); return { now: Number(r?.running ?? 0), hour: Number(r?.hour ?? 0) }; };

export function agentsAnswer(store: Store, warm = false) {
  // Never more than AT_ONCE questions at the store; the next in line goes as soon as one is back.
  let asking = 0;
  const line: (() => void)[] = [];
  async function ask<T>(sql: string, signal?: AbortSignal): Promise<T[]> {
    if (asking >= AT_ONCE) await new Promise<void>(go => line.push(go)); else asking++;
    try { return await store.queryJSON<T>(sql, { signal: signal ?? AbortSignal.timeout(10_000) }); }
    finally { const next = line.shift(); if (next) next(); else asking--; }
  }

  // Every count read so far, by its bar or mark. A day that is read again replaces its own.
  const kept = { h: new Map<number, Cell>(), q: new Map<number, Cell>(), w: new Map<number, Cell>() };
  /** Closed days that were read: when, and the Macs that had given no good word long enough after it, with their newest word. */
  const days = new Map<number, { at: number; waits: Partial<Record<Mac, number>> }>();
  const newest = { m1: 0, m4: 0 }; // each Mac's newest event

  /** Reads whole days, `first` to before `end`. Nothing is kept before `put`: a count that fails must change nothing. */
  async function readDays(first: number, end: number, { now, words }: Pick<Base, "now" | "words">, signal?: AbortSignal) {
    const from = midnight(first), to = Math.min(now, midnight(end)), today = dayOf(now);
    const rows = await ask<Row>(daysSQL(from, to, midnight(today - USUAL_DAYS - 1)), signal);
    const inside = { h: (k: number) => k * H >= from && k * H < to, w: (k: number) => k * SLOT > from && k * SLOT <= to, q: (k: number) => k >= first * 4 && k < end * 4 };
    const found = { m1: 0, m4: 0 }; // each Mac's newest event in these rows
    for (const r of rows) if (r.machine !== "") found[r.machine as Mac] = Math.max(found[r.machine as Mac], Number(r.last));
    return { found, put() {
      for (const m of MACS) newest[m] = Math.max(newest[m], found[m]);
      for (const kind of ["h", "q", "w"] as const) for (const k of kept[kind].keys()) if (inside[kind](k)) kept[kind].delete(k);
      for (const r of rows) {
        const k = Number(r.k), mac = r.machine === "" ? "both" : r.machine as Mac;
        if (!inside[r.kind](k)) continue; // a window that reaches over the edge is not whole
        const cell = kept[r.kind].get(k) ?? {};
        cell[mac] = Number(r.n);
        kept[r.kind].set(k, cell);
      }
      for (let day = first; day < Math.min(end, today); day++) {
        const waits: Partial<Record<Mac, number>> = {}, closed = midnight(day + 1) + CLOSES;
        for (const m of MACS) if ((words[m].heard || newest[m]) && (words[m].heard ? words[m].settled : newest[m]) < closed) waits[m] = words[m].any || newest[m];
        days.set(day, { at: now, waits });
        failed.delete(day);
      }
    } };
  }
  /** Is a closed day not kept yet, or due to be read again? */
  function due(day: number, { now, words }: Pick<Base, "now" | "words">) {
    const have = days.get(day);
    return !have || now - have.at >= (day >= dayOf(now) - YOUNG_DAYS ? REREAD : DAY)
      || now - have.at >= REREAD && MACS.some(m => have.waits[m] !== undefined && (words[m].any || newest[m]) > have.waits[m]!);
  }

  // ---------- the closed days, behind the answer ----------
  let size = STRETCH, misses = 0, rest = -Infinity; // days in the next try; days that failed alone, one after the other; and until when no closed day is read
  /** Days that failed alone: when, and how often. */
  const failed = new Map<number, { at: number; times: number }>();
  const miss = (day: number, now: number) => { failed.set(day, { at: now, times: (failed.get(day)?.times ?? 0) + 1 }); };
  /** The next days to read, as [first, end): the newest that are due, as many in a row as a try may have. */
  function next(b: Base): [number, number] | null {
    const today = dayOf(b.now);
    if (b.now < rest) return null;
    let end = 0, first = 0, alone = 0;
    for (let day = today - 1; day >= today - KEEP_DAYS; day--) {
      const lost = failed.get(day), wanted = !lost && due(day, b);
      if (lost && b.now - lost.at >= RETRY * Math.min(lost.times, 12)) alone ||= day;
      if (end && (!wanted || end - day > size)) break;
      if (wanted) { end ||= day + 1; first = day; }
    }
    return end ? [first, end] : alone ? [alone, alone + 1] : null;
  }
  let older: Promise<void> | undefined;
  /** Reads what is due, one stretch at a time, and gives the answer anew after each. Today's answer never waits for it. */
  function catchUp() {
    const base = latest, stretch = base && !older ? next(base) : null;
    if (!base || !stretch) return;
    const [first, end] = stretch;
    older = readDays(first, end, base).then(read => { read.put(); size = STRETCH; misses = 0; }, () => {
      if (end - first > 1) { size = (end - first) >> 1; return; }
      size = 1;
      miss(first, base.now);
      if (++misses > 1) rest = base.now + RETRY;
    }).then(async () => { const b = latest!; await lateCounts(b); if (b === latest) last = compose(b); }).catch(() => {}).finally(() => { older = undefined; catchUp(); });
  }

  // ---------- the answer ----------
  let latest: Base | undefined, last: AgentsAnswer | undefined;
  /** A Mac's last sign: its last good word, or its newest event when it never gave one. */
  const lastOf = (m: Mac, words: Base["words"], found?: Record<Mac, number>) => words[m].heard || Math.max(newest[m], found?.[m] ?? 0);
  /** From when to when each Mac is known. One without a single good word is known by its rows; one with neither is not known. */
  function knownOf({ now, words }: Base) {
    const known = { m1: [Infinity, -Infinity], m4: [Infinity, -Infinity] } as Record<Mac, [number, number]>;
    for (const m of MACS) {
      let first = words[m].first || Infinity;
      for (const [k, cell] of kept.h) if (cell[m]) first = Math.min(first, k * H);
      const end = lastOf(m, words);
      if (end) known[m] = [first, now - end > LATE ? end : now];
    }
    return known;
  }
  /** Each late Mac's count at its last sign, one after the other: behind an answer, one of the two places stays free for today.
   * Rows can bring a Mac without words a later sign, also rows that are not put in place yet (`found`), so it looks again. */
  async function lateCounts(b: Base, found?: Record<Mac, number>) {
    const missing = (m: Mac) => { const at = lastOf(m, b.words, found); return at > 0 && b.now - at > LATE && b.then[m]?.at !== at; };
    for (let m: Mac | undefined; (m = MACS.find(missing)); ) {
      const at = lastOf(m, b.words, found);
      // With no heartbeat the last sign is already the newest write, so there is nothing to clip.
      const bars = b.words[m].heard ? await ask<BoundaryCount>(boundarySQL(at, b)) : undefined;
      b.then[m] = { at, n: countOf(bars ?? await ask<Count>(countsSQL(at)), m).now, bars };
    }
  }
  /** Works the answer out from what is kept. */
  function compose(b: Base): AgentsAnswer {
    const { now, counts } = b, today = dayOf(now), cutoff = now - KEEP_DAYS * DAY;
    // A heartbeat can report zero. A last write counts itself until the store drops it.
    // Deletion can lag or skip a row, so use the count at that write to confirm expiry.
    for (const m of MACS) {
      const count = b.then[m];
      if (!b.words[m].heard && count?.at === newest[m] && count.at < cutoff && count.n === 0) newest[m] = 0;
    }
    const known = knownOf(b);
    // The store drops an hour's rows one by one once they are 30 days old, so an hour is whole only when it began after that.
    const from = Math.max(Math.ceil(cutoff / H), midnight(today - KEEP_DAYS) / H);
    for (const map of [days, failed]) for (const day of map.keys()) if (day < today - KEEP_DAYS) map.delete(day);
    for (const k of kept.q.keys()) if (k < (today - KEEP_DAYS) * 4) kept.q.delete(k);
    for (const k of kept.h.keys()) if (k < from) kept.h.delete(k);
    for (const k of kept.w.keys()) if (k * SLOT < from * H) kept.w.delete(k);

    const unread: AgentsAnswer["unread"] = [];
    for (let day = today - KEEP_DAYS; day < today; day++) {
      if (days.has(day)) continue;
      const start = midnight(day), end = midnight(day + 1), lost = failed.has(day) || now < rest, before = unread.at(-1);
      if (before?.[1] === start && before[2] === lost) before[1] = end; else unread.push([start, end, lost]);
    }
    const missing = (t: number) => unread.some(([a, z]) => t >= a && t < z);
    const seen = MACS.filter(m => known[m][1] > 0), late = (m: Mac) => known[m][1] < now, live = seen.filter(m => !late(m));
    const bar = (kind: "hour" | "six", cell: Cell | undefined, who: typeof ALL[number], start: number, end: number) => {
      if (missing(start)) return null;
      const macs = (who === "both" ? MACS : [who]).filter(m => end > known[m][0] && start <= known[m][1]);
      if (!macs.length) return null;
      const key = macs.length === 2 ? "both" : macs[0]!;
      for (const m of macs) {
        const edge = b.then[m];
        if (edge?.bars && edge.at < end) {
          const machine = key === "both" ? "" : key;
          return Number(edge.bars.find(r => r.machine === machine)?.[kind] ?? 0);
        }
      }
      return cell?.[key] ?? 0;
    };
    const usual = (who: typeof ALL[number]) => {
      const macs = who === "both" ? seen : [who], all: number[] = [];
      if (!macs.length || macs.some(m => !live.includes(m))) return null; // the last hour is not known either
      for (let d = 1; d <= USUAL_DAYS; d++) {
        const t = moment(wall(now) - d * DAY), mark = t === null ? 0 : Math.floor(t / SLOT);
        if (t === null || macs.some(m => mark * SLOT - H < known[m][0])) continue;
        if (missing(mark * SLOT - 1)) { // the day this window was read with
          if (failed.has(dayOf(mark * SLOT - 1))) continue;
          return null; // on its way: said once those days are there, not first from some of them
        }
        all.push(kept.w.get(mark)?.[who] ?? 0);
      }
      return all.length >= USUAL_NEEDS ? middle(all) : null;
    };
    const view = (m: Mac): View => !seen.includes(m) ? { now: null, hour: null, usual: null, heard: null, late: false }
      : late(m) ? { now: b.then[m]!.n, hour: null, usual: null, heard: known[m][1], late: true }
      : { ...countOf(counts, m), usual: usual(m), heard: now, late: false };
    // Both Macs: what is known now. With one Mac late or never seen it is the other's own number, and the page says so.
    const both = live.length === 2 ? { ...countOf(counts, ""), usual: usual("both") }
      : live.length ? { ...countOf(counts, live[0]!), usual: null } : { now: null, hour: null, usual: null };
    const hours = Array.from({ length: Math.floor(now / H) - from + 1 }, (_, i) => from + i);
    const open = sixOf(now), six = Array.from({ length: BARS }, (_, i) => open - BARS + 1 + i), starts = [...six, open + 1].map(k => moment(k * SIX)!);
    const each = (read: (who: typeof ALL[number]) => (number | null)[]) => Object.fromEntries(ALL.map(who => [who, read(who)])) as Counts;
    return { at: now, m1: view("m1"), m4: view("m4"), both, unread,
      hours: { from: from * H, ...each(who => hours.map(k => bar("hour", kept.h.get(k), who, k * H, (k + 1) * H))) },
      six: { t: starts.slice(0, BARS), ...each(who => six.map((k, i) => bar("six", kept.q.get(k), who, starts[i]!, starts[i + 1]!))) } };
  }

  /** The counts of now and of the open day, with yesterday when it is not kept yet, or when a Refresh asks and it is due. */
  async function build(force: boolean) {
    const signal = AbortSignal.timeout(10_000), [clock] = await ask<Record<string, unknown>>(clockSQL, signal), now = Number(clock?.now);
    if (!Number.isFinite(now)) throw Error("The store gave no time");
    // The clock's words were read before the rows, so what a word promises is already stored.
    const words = Object.fromEntries(MACS.map(m => [m, Object.fromEntries(["heard", "settled", "first", "any"]
      .map(k => [k, Number(clock![`${m}_${k}`] ?? 0)]))])) as Record<Mac, Word>;
    const today = dayOf(now), yesterday = !failed.has(today - 1) && (!days.has(today - 1) || force && due(today - 1, { now, words }));
    let lost = false;
    const [counts, read] = await Promise.all([ask<Count>(countsSQL(now), signal), readDays(yesterday ? today - 1 : today, today + 1, { now, words }, signal)
      .catch(e => { lost = yesterday; throw e; })]).catch(e => { if (lost) miss(today - 1, now); throw e; }); // the next count does without it
    const b: Base = { now, words, counts, then: {} };
    await lateCounts(b, read.found);
    // All of it is there. Only now does it take the place of the count before, in one go: a build that failed never gets here.
    read.put();
    latest = b;
    return last = compose(b);
  }

  // One build at a time. The last answer is handed out at once, however old, and the next one is worked out behind it.
  let tried = 0, old = false, pending: Promise<AgentsAnswer> | undefined, again = false;
  function rebuild(force: boolean): Promise<AgentsAnswer> {
    again = false;
    const run = build(force).then(answer => { old = false; return answer; }, e => { old = true; throw e; })
      .finally(() => { tried = Date.now(); pending = undefined; if (again) void rebuild(true); else catchUp(); });
    run.catch(() => {}); // it may have nobody waiting for it
    return pending = run;
  }
  async function read(force = false): Promise<AgentsAnswer> {
    if (pending) again ||= force;
    else if (!last || force || Date.now() - tried >= FRESH) void rebuild(force);
    return last ?? await pending!;
  }
  if (warm) void read().catch(() => {});
  return Object.assign(read, {
    /** A newer answer than the last one given is being worked out. */
    working: () => pending !== undefined || older !== undefined,
    /** The newest count failed, so the answer is from the one before it. Not known while a count is under way. */
    old: () => old && pending === undefined,
  });
}
