// GET /api/spend-page: what the Spend page draws, and nothing else. `?span=` is one of its four ranges, all of them ending
// today; `?week=` with a Monday is a closed week. The counting, the split and the prices are spendAll's
// (src/dashboard/spend.ts), so this page and /api/spend cannot disagree. A range is always whole Israel days.
import { addDays, mondayOf, spendAll, spendDays, spendMetaSQL, spendParts, type SpendMeta, type SpendQueryRow, type SpendView } from "../dashboard/spend";
import { pageBreakdown, pageRowsSQL } from "./hours";
import type { ClickHouse } from "../lib/clickhouse";
import { due } from "../limits/earlier";
import { DAY } from "../limits/project";
import { israelDay, israelDayStartUtcMs, parseIsoDay } from "../usage-daily/types";

type Store = Pick<ClickHouse, "queryJSON">;
/** The bars of each range. Thirty days are thirty bars here; /api/spend has them by week. */
export const PAGE_SPANS = { week: "day", "30d": "day", "90d": "week", all: "month" } as const satisfies Record<string, SpendView["bucket"]>;
export type PageSpan = keyof typeof PAGE_SPANS;
export type SpendPage = Awaited<ReturnType<typeof readView>>;

const FRESH = 20_000;
/** The totals are worked out anew every 15 minutes, so a Mac that is silent for less has nothing missing here yet. */
const LATE = 20 * 60_000;
/** ship_heartbeat drops a word after 30 days (schema/012). */
const WORDS_KEPT = 30 * DAY;
const KEEP_WEEKS = 60;
const KEEP_DAYS = 60;
const MACS = ["m1", "m4"] as const;
const wordsSQL = `SELECT machine, toUnixTimestamp64Milli(max(ingested_at)) AS heard FROM tokenlayer.ship_heartbeat
 WHERE result = 'ok' AND machine IN ('m1', 'm4') GROUP BY machine SETTINGS max_execution_time=5`;

/** A Monday whose week is over, or null. */
export function closedWeek(day: string, now: number): string | null {
  if (!/^20\d\d-\d\d-\d\d$/.test(day) || !Number.isFinite(Date.parse(day)) || addDays(day, 0) !== day) return null;
  return mondayOf(day) === day && addDays(day, 6) < israelDay(now) ? day : null;
}

/** One range, read whole: a question that fails fails all of it. */
async function readView(store: Store, what: { span: PageSpan } | { week: string } | { day: string }) {
  const signal = AbortSignal.timeout(10_000), ask = <T>(sql: string) => store.queryJSON<T>(sql, { signal });
  const [meta] = await ask<SpendMeta>(spendMetaSQL), now = Number(meta?.now);
  if (!meta || !Number.isFinite(now) || now <= 0) throw Error("The store gave no time");
  const span = "span" in what ? what.span : "lastweek";
  const view: SpendView = "span" in what ? { ...spendDays(what.span, meta.today, meta.first_day || null), bucket: PAGE_SPANS[what.span] }
    : "day" in what ? { from: what.day, to: what.day, bucket: "day" }
    : { from: what.week, to: addDays(what.week, 6), bucket: "day" };
  // The store's own clock decides: a week it still counts in is not kept as a closed one.
  if ("week" in what && view.to >= meta.today) throw Error("This week is not over yet");
  const [raw, words] = await Promise.all([ask<SpendQueryRow>(pageRowsSQL(view, "day" in what)),
    ask<{ machine: string; heard: unknown }>(wordsSQL)]);
  const { rows, hourly_days, hours, hourRows } = pageBreakdown(raw, meta, view, "day" in what);
  const all = spendAll(rows, meta, span, view), bars = hours ?? all.periods, open = view.to >= meta.today;
  const parts = spendParts(hourRows ?? rows, bars.map(p => p.start)); // a project's bars are the page's own
  /** Macs that may still hold numbers of these days: no good word since the days' end, or for a while when today is one of them. */
  const until = open ? now - LATE : israelDayStartUtcMs(addDays(view.to, 1));
  const late = MACS.flatMap(mac => {
    const heard = Number(words.find(w => w.machine === mac)?.heard ?? 0) || null;
    return (heard ?? now - WORDS_KEPT) < until ? [{ mac, heard }] : [];
  });
  return {
    at: now, from: all.from, to: all.to, bucket: hours ? "hour" as const : all.bucket, first_day: all.first_day, late, hourly_days,
    /** Since when nothing has changed, once that is long enough to say that the totals may not be kept up. */
    unchanged: open && all.stale && all.updated_at ? Date.parse(all.updated_at) : null,
    total: { tokens: all.total.tokens, cost: all.total.cost, unpriced_tokens: all.total.unpriced_tokens },
    models: all.models.map(({ key, family, tokens, cost, unpriced_tokens }) => ({ key, family, tokens, cost, unpriced_tokens })),
    periods: bars.map(({ start, end, from, in_progress, before_records, future, tokens, uncovered, agents, locations, models }) =>
      ({ start, end, from, in_progress, before_records, future, tokens, uncovered, agents, locations, models })),
    rows: all.rows.map(({ project, tokens, cost, unpriced_tokens, agents, locations, families }) =>
      ({ project, tokens, cost, unpriced_tokens, agents, locations, families, ...parts.get(project)! })),
    prices: all.prices,
  };
}

type Kept = { answer: SpendPage; read: number };
/** One range's answers. Its reads go one after the other, so none can put an older answer over a newer one. */
function line(store: Store, what: Parameters<typeof readView>[1]) {
  let kept: Kept | undefined, failed = false, running: Promise<SpendPage> | undefined, next: Promise<SpendPage> | undefined;
  function start() {
    return running = readView(store, what)
      .then(answer => { kept = { answer, read: Date.now() }; failed = false; return answer; }, error => { failed = true; throw error; })
      .finally(() => { running = undefined; });
  }
  return {
    kept: () => kept,
    /** The last read got nothing: what is kept is the numbers from before it, for everyone who asks, until a read works. */
    failed: () => failed,
    /** A read that begins now or later: `again` does not take the one under way, which may have begun before what is asked for. */
    read(again: boolean): Promise<SpendPage> {
      if (!running) return next ?? start(); // one that is queued is about to begin: a second beside it would race it
      if (!again) return running;
      return next ??= running.then(() => {}, () => {}).then(() => { next = undefined; return start(); });
    },
  };
}

export function spendDay(value: string, now: number) {
  return value.startsWith("20") && parseIsoDay(value) && value <= israelDay(now) ? value : null;
}

export function spendAnswer(store: Store) {
  const spans = new Map<PageSpan, ReturnType<typeof line>>(), weeks = new Map<string, ReturnType<typeof line>>();
  const days = new Map<string, ReturnType<typeof line>>();
  /** `old`: a newer count was wanted and failed, so these are the numbers from before it. */
  async function answer(from: ReturnType<typeof line>, good: (k: Kept) => boolean, again: boolean): Promise<{ answer: SpendPage; old: boolean }> {
    const kept = from.kept();
    if (kept && !again && !from.failed() && good(kept)) return { answer: kept.answer, old: false };
    try {
      let answer = await from.read(again);
      const late = () => !good({ answer, read: Date.now() }); // a read of now is good by its age: only its day can be wrong
      // It began before midnight and is of yesterday by now: once more. Still of yesterday, the store's clock is behind this one.
      if (late()) answer = await from.read(false);
      return { answer, old: late() };
    } catch (error) {
      const last = from.kept();
      if (last) return { answer: last.answer, old: true };
      throw error;
    }
  }
  return {
    day(day: string, again = false) {
      const from = days.get(day) ?? line(store, { day });
      days.delete(day);
      days.set(day, from);
      if (days.size > KEEP_DAYS) days.delete(days.keys().next().value!);
      const end = israelDayStartUtcMs(addDays(day, 1));
      return answer(from, k => {
        const now = Date.now();
        if (now < end) return now - k.read < FRESH;
        // Never keep an in-progress strip across midnight, or a missing breakdown for a whole day.
        if (k.answer.at < end) return false;
        return k.answer.bucket === "hour" ? !due(end - DAY, k.read, now) : now - k.read < FRESH;
      }, again);
    },
    span(span: PageSpan, again = false) {
      let from = spans.get(span);
      if (!from) spans.set(span, from = line(store, { span }));
      // These ranges end today, so their life ends at midnight in Israel, however new they are.
      return answer(from, k => Date.now() - k.read < FRESH && k.answer.to === israelDay(Date.now()), again);
    },
    /** `monday` has passed `closedWeek`. A closed week is kept, and read again by the rule Usage limits has for its closed days. */
    week(monday: string, again = false) {
      const from = weeks.get(monday) ?? line(store, { week: monday });
      weeks.delete(monday);
      weeks.set(monday, from); // the weeks asked for last are the last to go
      for (const day of weeks.keys()) if (weeks.size > KEEP_WEEKS) weeks.delete(day);
      const lastDay = israelDayStartUtcMs(addDays(monday, 7)) - DAY;
      return answer(from, k => !due(lastDay, k.read, Date.now()), again);
    },
  };
}
