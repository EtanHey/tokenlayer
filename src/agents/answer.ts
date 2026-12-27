// GET /api/agents-page: what the Agents page draws, and nothing else. How many conversations work now, in the last hour,
// in a usual hour at this time of day, and in every hour and six hours the store still holds, per Mac and on both.
// An unknown number is null, never 0. A closed day is read once and kept; only the open day is read again.
// After a start the first answer holds today and yesterday; the days before them follow, a stretch at a time.
import type { ClickHouse } from "../lib/clickhouse";

type Store = Pick<ClickHouse, "queryJSON">;
export type Mac = "m1" | "m4";
/** One card. `late`: the Mac's last good word is older than LATE; its `now` is then the count at that word. */
export type View = { now: number | null; hour: number | null; usual: number | null; heard: number | null; late: boolean };
type Counts = { m1: (number | null)[]; m4: (number | null)[]; both: (number | null)[] };
export type AgentsAnswer = { at: number; m1: View; m4: View; both: Omit<View, "heard" | "late">;
  /** The midnight before which nothing was read yet, so every count there is null; null once all the store holds was read. */
  since: number | null;
  /** Hour bars, one after the other from `from`; the last one is still filling. */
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
/** session_events keeps 30 days (schema/011) and 120 six-hour bars reach no further back than 06:00 on the 30th day before. */
const KEEP_DAYS = 30, BARS = 120;
/** A day closes for good once every Mac gave a good word this long after its end: a file that could not be read is tried
 * again within 30 minutes, and then its rows are stored under the time they were written. */
const CLOSES = 45 * MIN, REREAD = 10 * MIN;
const FRESH = 20_000;
/** Older days are read this many at a time: about the rows of the old page's week, which took the hub 2 to 3 s cold, where
 * a read may take 10. The first such stretch fills the page's week. After one that failed the next try waits for RETRY. */
const STRETCH = 8, RETRY = 5 * MIN;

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
type Word = { heard: number; settled: number; first: number; any: number };
type Cell = Partial<Record<typeof ALL[number], number>>;
const middle = (all: number[]) => {
  const s = all.sort((a, b) => a - b), i = s.length >> 1;
  return Math.round(s.length % 2 ? s[i]! : (s[i - 1]! + s[i]!) / 2);
};

export function agentsAnswer(store: Store, warm = false) {
  // Every count read so far, by its bar or mark. A day that is read again replaces its own.
  const kept = { h: new Map<number, Cell>(), q: new Map<number, Cell>(), w: new Map<number, Cell>() };
  const UNIT = { h: H, w: SLOT };
  /** Closed days that were read: when, and the Macs whose late rows may still come, with their newest word at that time. */
  const days = new Map<number, { at: number; waits: Partial<Record<Mac, number>> }>();
  const newest = { m1: 0, m4: 0 }; // each Mac's newest event
  let missedAt = -Infinity; // when a stretch of older days last failed

  async function readDays(first: number, end: number, now: number, signal: AbortSignal) {
    const from = midnight(first), to = Math.min(now, midnight(end));
    const rows = await store.queryJSON<Row>(daysSQL(from, to, midnight(dayOf(now) - USUAL_DAYS - 1)), { signal });
    return () => {
      const inside = { h: (k: number) => k * H >= from && k * H < to, w: (k: number) => k * SLOT > from && k * SLOT <= to, q: (k: number) => k >= first * 4 && k < end * 4 };
      for (const kind of ["h", "q", "w"] as const) for (const k of kept[kind].keys()) if (inside[kind](k)) kept[kind].delete(k);
      for (const r of rows) {
        const k = Number(r.k), mac = r.machine === "" ? "both" : r.machine as Mac;
        if (mac !== "both") newest[mac] = Math.max(newest[mac], Number(r.last));
        if (!inside[r.kind](k)) continue; // a window that reaches over the edge is not whole
        const cell = kept[r.kind].get(k) ?? {};
        cell[mac] = Number(r.n);
        kept[r.kind].set(k, cell);
      }
    };
  }

  async function build(): Promise<AgentsAnswer> {
    const signal = AbortSignal.timeout(10_000);
    const [clock] = await store.queryJSON<Record<string, unknown>>(clockSQL, { signal });
    const now = Number(clock?.now), today = dayOf(now);
    if (!Number.isFinite(now)) throw Error("The store gave no time");
    const words = Object.fromEntries(MACS.map(m => [m, Object.fromEntries(["heard", "settled", "first", "any"]
      .map(k => [k, Number(clock![`${m}_${k}`] ?? 0)]))])) as Record<Mac, Word>;

    // The open day, and each closed one that is not kept yet or can have got rows since. The clock's words were read
    // before the rows, so what a word promises is already stored.
    const due = (day: number) => {
      const have = days.get(day);
      return !have || now - have.at >= REREAD && MACS.some(m => have.waits[m] !== undefined && (words[m].any || newest[m]) > have.waits[m]!);
    };
    const recent = due(today - 1) ? today - 1 : today, wanted: number[] = [];
    for (let day = today - 2; day >= today - KEEP_DAYS; day--) if (due(day)) wanted.push(day);
    // The newest stretch of what is wanted goes beside today's own read. The first answer waits for none of it, and one
    // that fails takes nothing from today's numbers.
    const stretch = last && now - missedAt >= RETRY ? wanted.filter(day => day > wanted[0]! - STRETCH).reverse() : [];
    const runs: [number, number][] = [];
    for (const day of stretch) { const run = runs.at(-1); if (run?.[1] === day) run[1]++; else runs.push([day, day + 1]); }
    const older = async () => {
      const own = AbortSignal.timeout(10_000), puts: (() => void)[] = [];
      try { for (const [a, b] of runs) puts.push(await readDays(a, b, now, own)); return puts; } catch { missedAt = now; return null; }
    };
    const [counts, put, puts] = await Promise.all([
      store.queryJSON<{ machine: string; running: unknown; hour: unknown }>(countsSQL(now), { signal }), readDays(recent, today + 1, now, signal), older()]);
    for (const p of [put, ...puts ?? []]) p();
    again ||= wanted.length > stretch.length && now - missedAt >= RETRY; // the next stretch, right behind this answer
    for (const day of [...recent < today ? [recent] : [], ...puts ? stretch : []]) {
      const waits: Partial<Record<Mac, number>> = {}, closed = midnight(day + 1) + CLOSES;
      for (const m of MACS) if ((words[m].heard || newest[m]) && (words[m].heard ? words[m].settled : newest[m]) < closed) waits[m] = words[m].any || newest[m];
      days.set(day, { at: now, waits });
    }
    const oldest = moment((today - KEEP_DAYS) * DAY + SIX)!;
    for (const day of days.keys()) if (day < today - KEEP_DAYS) days.delete(day);
    for (const k of kept.q.keys()) if (k < (today - KEEP_DAYS) * 4) kept.q.delete(k);
    for (const kind of ["h", "w"] as const) for (const k of kept[kind].keys()) if (k * UNIT[kind] < oldest - DAY) kept[kind].delete(k);

    let first = today;
    while (first > today - KEEP_DAYS && days.has(first - 1)) first--;
    const since = first > today - KEEP_DAYS ? midnight(first) : null;

    // From when to when each Mac is known. One without a single good word is known by its rows; one with neither is not known.
    const known = { m1: [Infinity, -Infinity], m4: [Infinity, -Infinity] } as Record<Mac, [number, number]>;
    for (const m of MACS) {
      let first = words[m].first || Infinity;
      for (const [k, cell] of kept.h) if (cell[m]) first = Math.min(first, k * H);
      const last = words[m].heard || newest[m];
      if (last) known[m] = [first, now - last > LATE ? last : now];
    }
    const seen = MACS.filter(m => known[m][1] > 0), late = (m: Mac) => known[m][1] < now, live = seen.filter(m => !late(m));
    /** A bar's count: null outside what is known or read. Both together: null only where no Mac is known. */
    const bar = (cell: Cell | undefined, who: typeof ALL[number], from: number, to: number) =>
      from >= (since ?? 0) && (who === "both" ? MACS : [who]).some(m => to > known[m][0] && from <= known[m][1]) ? cell?.[who] ?? 0 : null;
    const usual = (who: typeof ALL[number]) => {
      const macs = who === "both" ? seen : [who], all: number[] = [];
      if (!macs.length || macs.some(m => !live.includes(m))) return null; // the last hour is not known either
      for (let d = 1; d <= USUAL_DAYS; d++) {
        const t = moment(wall(now) - d * DAY), mark = t === null ? 0 : Math.floor(t / SLOT);
        if (t === null || macs.some(m => mark * SLOT - H < known[m][0])) continue;
        if (mark * SLOT - H < (since ?? 0)) return null; // said once all fourteen days are there, never from some of them
        all.push(kept.w.get(mark)?.[who] ?? 0);
      }
      return all.length >= USUAL_NEEDS ? middle(all) : null;
    };
    const at = (rows: typeof counts, machine: string) => { const r = rows.find(x => x.machine === machine); return { now: Number(r?.running ?? 0), hour: Number(r?.hour ?? 0) }; };
    const view = async (m: Mac): Promise<View> => {
      if (!seen.includes(m)) return { now: null, hour: null, usual: null, heard: null, late: false };
      if (!late(m)) return { ...at(counts, m), usual: usual(m), heard: now, late: false };
      return { now: at(await store.queryJSON<typeof counts[number]>(countsSQL(known[m][1]), { signal }), m).now, hour: null, usual: null, heard: known[m][1], late: true };
    };
    const [m1, m4] = await Promise.all([view("m1"), view("m4")]);
    // Both Macs: what is known now. With one Mac late or never seen it is the other's own number, and the page says so.
    const both = live.length === 2 ? { ...at(counts, ""), usual: usual("both") }
      : live.length ? { ...at(counts, live[0]!), usual: null } : { now: null, hour: null, usual: null };
    const from = Math.floor(oldest / H), hours = Array.from({ length: Math.floor(now / H) - from + 1 }, (_, i) => from + i);
    const open = sixOf(now), six = Array.from({ length: BARS }, (_, i) => open - BARS + 1 + i), starts = [...six, open + 1].map(k => moment(k * SIX)!);
    const each = (read: (who: typeof ALL[number]) => (number | null)[]) => Object.fromEntries(ALL.map(who => [who, read(who)])) as Counts;
    return { at: now, m1, m4, both, since,
      hours: { from: from * H, ...each(who => hours.map(k => bar(kept.h.get(k), who, k * H, (k + 1) * H))) },
      six: { t: starts.slice(0, BARS), ...each(who => six.map((k, i) => bar(kept.q.get(k), who, starts[i]!, starts[i + 1]!))) } };
  }

  // One build at a time. The last answer is handed out at once, however old, and the next one is worked out behind it.
  let last: AgentsAnswer | undefined, built = 0, pending: Promise<AgentsAnswer> | undefined, again = false;
  function rebuild(): Promise<AgentsAnswer> {
    again = false;
    const run = build().then(answer => { built = Date.now(); return last = answer; }).finally(() => { pending = undefined; if (again) void rebuild(); });
    run.catch(() => {}); // it may have nobody waiting for it
    return pending = run;
  }
  async function read(force = false): Promise<AgentsAnswer> {
    if (pending) again ||= force;
    else if (!last || force || Date.now() - built >= FRESH) void rebuild();
    return last ?? await pending!;
  }
  if (warm) void read().catch(() => {});
  /** `working`: a newer answer than the last one given is being worked out. */
  return Object.assign(read, { working: () => pending !== undefined });
}
