// GET /api/routing-page: what the Claude routing page draws, and nothing else: which account serves now and why, each
// account's own line (the one forecast of Usage limits, src/limits/project.ts), the order and its log, the tokens through
// the hub, and who used them. Each part is read by itself, at its own pace: the last one read is handed out at once and
// the next is worked out behind it. A part that fails keeps what it had and is named in `failed`. Unknown is null, never 0.
import { bucketIndex, momentSQL, spanBuckets, spend, spendSpanSQL, SPEND_SPANS, TOKEN_SPANS, toMs, type SpendSpan, type TokenSpan } from "../dashboard/overview";
import { mondayOf } from "../dashboard/spend";
import { israelDay } from "../usage-daily/types";
import { sessionsSQL } from "../dashboard/advice";
import type { ThreadName } from "../dashboard/threads";
import type { ClickHouse } from "../lib/clickhouse";
import type { limitsAnswer, Plan } from "../limits/answer";
import { changes, offStretches, since, withoutAddress, type Change, type LogEvent } from "./log";

type Store = Pick<ClickHouse, "queryJSON">;
type Span = [from: number, until: number];
type Point = [number, number];
/** The model families, in the order their colours are stacked, from the foot up (model-families.js). */
export const FAMILIES = ["opus", "sonnet", "haiku", "other", "fable"] as const;
type Family = typeof FAMILIES[number];
type Tokens = Partial<Record<Family, number>>;

/** One account as the hub says it is, with what the controller's own rules read of it. */
export type HubAccount = {
  key: string; name: string; handle: string | null;
  /** Its names in the event log: credential id, address, index. They stay on the server. */
  ids: string[];
  gone: "disabled" | "signed-out" | null;
  models: string[];
  /** Its place in the hub's own choice: priority, then id. */
  rank: number;
  /** The controller counts it out, for every model or (`fable`) for Fable alone; null: it cannot say. */
  out: boolean; fable: boolean | null;
  /** Its running week's end, as the order reads it. */
  week: number | null;
  /** Pauses the hub keeps: for one model, or (null) for the whole account; until when, null when nobody says. */
  pauses: { model: string | null; until: number | null }[];
  /** Its five-hour limit is used up until then. */
  five: number | null;
  /** Saved resets, only as far as someone confirmed them. */
  saved: { left: number | null; kind: string | null; until: number | null; used: number | null; checked: number | null };
};
/** Which rule runs: the soonest reset first; the fixed split (also while no reset time is known: "no-clock"); none ("off");
 * or null when the hub could not say. */
export type Rule = "reset" | "split" | "no-clock" | "off" | null;
export type HubRead = { applied: string; reason: string; mode: string; rule: Rule; when: "reset" | "split" | "no-clock" | null;
  /** The controller's plan was confirmed, and a moment later the hub reads back something else: a change is on its way. */
  changing: boolean; fable: string | null; accounts: HubAccount[]; events: LogEvent[]; lost: number | null };

export type Card = {
  key: string; name: string; handle: string | null; gone: HubAccount["gone"];
  /** What of the hub's traffic it takes now: every model, some (named), or none; null when the hub could not say. */
  serves: "all" | "none" | string[] | null;
  /** Why it takes nothing: used up, paused, or out for a reason nobody gives; until when, if known. */
  out: { why: "empty" | "five" | "paused" | "out"; until: number | null } | null;
  left: number | null; reset: number | null; read_at: number | null; fable: number | null; fable_until: number | null;
  past: { kind: "read" | "same" | "unknown"; pts: Point[] }[]; back: { t: number; saved: boolean }[];
  /** The plan: its line, and when it serves. Empty where there is no plan. */
  line: Point[]; plan: Span[];
  /** When the hub recorded that it served, in the days the chart shows, and its last request that went through. */
  served: Span[]; last: number | null;
  /** Latest recorded slot success no later than the order, before joining slots for the chart. */
  order_last: number | null;
  saved: HubAccount["saved"]; week: number | null;
};
type Bars = { at: number; hours: number; starts: number[]; first: number | null; by: Record<string, { fam: Partial<Record<Family, number[]>>; limits: number[] | null }> };
type Row = { title: string; where: string | null; copy: ThreadName["copy"]; tokens: number; requests: number; fam: Tokens; from: number | null; to: number | null; on: string[] };
type List = { at: number; rows: Row[] };
export type RoutingAnswer = {
  at: number; failed: string[]; wait: string[];
  accounts: Card[] | null;
  /** Up to when the numbers and the lines were read, and since when requests are on record. */
  plan_at: number | null; empty_at: number | null; since: number | null; served_at: number | null;
  /** Requests that name no account the hub still has: when, and the last one. Somebody served them; nobody can say who. */
  loose: Span[]; loose_last: number | null;
  order: null | { at: number; state: "on" | "off" | "partly" | "changing" | "unknown"; off: boolean; rule: Rule; when: HubRead["when"];
    fable: string | null; other: string | null; since: number | null; actor: string | null; notice: string | null;
    /** A change from this page was not confirmed, and the hub was not read since: which order it has is not known. */
    held?: true };
  off: Span[]; log: Change[]; lost: number | null;
  bars: Partial<Record<TokenSpan, Bars>>; threads: Partial<Record<"3h" | "24h", List>>; projects: Partial<Record<SpendSpan, List>>;
};

const MIN = 60_000, H = 60 * MIN, DAY = 24 * H, SLOT = 5 * MIN;
/** The chart shows the last 96 hours, as Usage limits does. */
const SHOWN = 96 * H;
/** Requests this far apart still say one stretch, as long as no other account served between them. */
const PAUSE = 30 * MIN;
/** The dashboard's login may ask eight questions at once, and ReadQueue keeps to six for all pages. */
const AT_ONCE = 2;
/** The first answer waits this long for the numbers, then goes out with what is there. */
const FIRST = 900;
const isFable = (m: string) => m.startsWith("claude-fable-");
const familyOf = (m: string): Family => (/^claude-(?:\d[\d.-]*-)?(fable|opus|sonnet|haiku)(?:-|$)/i.exec(m)?.[1]?.toLowerCase() ?? "other") as Family;

/** Five-minute slots with a request that went through, by account, and the last request in each. */
export const servedSQL = (from: number, at: number) => `SELECT credential, intDiv(toUnixTimestamp(ts), 300) AS slot, toUnixTimestamp64Milli(max(ts)) AS last
 FROM tokenlayer.proxy_usage WHERE ts >= ${momentSQL(from)} AND ts <= ${momentSQL(at)} AND provider = 'claude' AND NOT failed AND status_code < 400
 GROUP BY credential, slot ORDER BY slot SETTINGS max_execution_time=5, max_threads=2`;
const firstSQL = (at: number) => `SELECT toUnixTimestamp64Milli(min(ts)) AS first, count() AS n FROM tokenlayer.proxy_usage WHERE ts <= ${momentSQL(at)} SETTINGS max_execution_time=5, max_threads=2`;

/** From slots to stretches: who served, from when to when. */
export function stretches(slots: { key: string; slot: number }[]) {
  const out = new Map<string, Span[]>(), newest = new Map<string, number>();
  const at = new Map<number, typeof slots>();
  for (const s of [...slots].sort((a, b) => a.slot - b.slot)) at.set(s.slot * SLOT, [...at.get(s.slot * SLOT) ?? [], s]);
  for (const [from, group] of at) {
    for (const { key } of group) {
      const list = out.get(key) ?? [], last = list.at(-1);
      out.set(key, list);
      const other = Math.max(-Infinity, ...[...newest].filter(([k]) => k !== key).map(([, t]) => t));
      if (last && (from <= last[1] || from - last[1] <= PAUSE && other < last[1])) last[1] = from + SLOT;
      else list.push([from, from + SLOT]);
    }
    for (const { key } of group) newest.set(key, from); // two in one slot: neither served between the other's requests
  }
  return out;
}

const paused = (a: HubAccount, now: number, model?: string) => a.pauses.filter(p => (p.model === null || p.model === model) && (p.until === null || p.until > now));
/** Where each model goes first: the hub's own choice among the accounts that have it and can take it now. */
export function routes(accounts: HubAccount[], now: number) {
  const models = [...new Set(accounts.flatMap(a => a.models))].sort(), to = new Map<string, string | null>();
  for (const m of models) to.set(m, accounts.filter(a => !a.gone && !a.out && a.models.includes(m) && !paused(a, now, m).length && !(isFable(m) && a.fable))
    .sort((x, y) => x.rank - y.rank)[0]?.key ?? null);
  return to;
}
/** "Fable", "Opus 5.5": a family when all its models are here, else each model by its version. An unknown model keeps its id. */
export function namesOf(models: string[], all: string[]) {
  const name = (m: string) => {
    const f = familyOf(m);
    if (f === "other") return m;
    const word = f[0]!.toUpperCase() + f.slice(1);
    if (all.filter(x => familyOf(x) === f).every(x => models.includes(x))) return word;
    const v = /-(\d{1,2}(?:-\d{1,2})?)(?=-|$)/.exec(m)?.[1]?.replace("-", ".");
    return v ? `${word} ${v}` : m;
  };
  const place = (m: string) => ["fable", "opus", "sonnet", "haiku", "other"].indexOf(familyOf(m));
  return [...new Set([...models].sort((a, b) => place(a) - place(b)).map(name))];
}

/** A reading a minute is more than the chart can show: a point every ten minutes, and every one where the line turns. */
function thin(pts: Point[]): Point[] {
  const out: Point[] = [];
  pts.forEach(([t, v], i) => {
    const last = out.at(-1), next = pts[i + 1], p: Point = [Math.round(t), Math.round(v * 10) / 10];
    if (!last || !next || t - last[0] >= 10 * MIN || Math.abs(v - last[1]) >= 1 || next[0] === t || next[0] - t > 10 * MIN || Math.abs(next[1] - v) >= 1) out.push(p);
  });
  return out;
}

/** To a tenth; what is not empty never becomes 0. */
export const tenth =(n: number | null | undefined) => n == null ? null : n > 0 ? Math.max(0.1, Math.round(n * 10) / 10) : 0;

/** The hub's own reason, where a person should see it: a state it does not confirm, or sessions still on the old order. */
function noticeOf(hub: HubRead) {
  const reason = withoutAddress(hub.reason ?? "");
  if (["UNKNOWN", "DEGRADED"].includes(hub.applied)) return reason ? `The hub says: ${reason}` : null;
  const waiting = /(?:affinity refresh|routing reload retry) pending(?: \((.+)\))?$/.exec(reason);
  if (!waiting || hub.applied === "OFF") return null;
  return "Sessions that are already open may stay on their old account for now." + (waiting[1] ? ` The hub says: ${waiting[1]}.` : "");
}

function cardOf(a: HubAccount, to: Map<string, string | null>, sure: boolean, plan: Plan | undefined, drawn: boolean, served: Span[], last: number | null, order_last: number | null, now: number): Card {
  const own = plan?.accounts.find(x => x.account === a.key), w = own?.weekly, f = own?.fable;
  const all = [...to.keys()], mine = all.filter(m => to.get(m) === a.key);
  const empty = w?.left === 0, wide = paused(a, now);
  const five = a.five !== null && a.five > now ? a.five : null;
  const latest = Math.max(now, ...wide.map(p => p.until ?? now));
  const until = five !== null || wide.every(p => p.until !== null) ? latest : null;
  const out: Card["out"] = a.gone ? null : empty ? { why: "empty", until: w!.reset } : five !== null && five >= latest ? { why: "five", until: five }
    : wide.length ? { why: "paused", until } : a.out ? { why: "out", until: null } : null;
  return { key: a.key, name: a.name, handle: a.handle, gone: a.gone,
    serves: a.gone ? "none" : !sure || !all.length ? null : mine.length === all.length ? "all" : mine.length ? namesOf(mine, all) : "none", out,
    left: tenth(w?.left), reset: w?.reset ?? null, read_at: w?.read_at ?? null, fable: tenth(f?.left),
    fable_until: f?.left === 0 ? f.reset : null,
    past: (w?.past ?? []).map(s => ({ kind: s.kind, pts: thin(s.pts) })), back: (w?.past_resets ?? []).map(r => ({ t: r.t, saved: r.used_saved })),
    line: drawn && w ? w.line.map(([t, v]) => [Math.round(t), Math.round(v * 100) / 100]) : [], plan: drawn && w ? w.serves.map(([x, y]) => [Math.round(x), Math.round(y)]) : [],
    served, last, order_last, saved: a.saved, week: a.week };
}

type Part<T = unknown> = { name: string; value: T | undefined; at: number; failed: boolean; running: Promise<void> | undefined; ask(force: boolean, now?: number): void };
export function routingAnswer(store: Store, source: {
  hub: () => Promise<HubRead>;
  limits: Pick<ReturnType<typeof limitsAnswer>, "plan" | "fresh">;
  tokensSQL: (span: TokenSpan, at: number) => string;
  /** A session's title, place and id to copy, from this Mac's T3 threads. */
  nameThreads: (rows: any[]) => ThreadName[];
}) {
  // Never more than AT_ONCE questions of this page at the store; the next in line goes as soon as one is back.
  let asking = 0;
  const line: (() => void)[] = [];
  async function ask<T>(sql: string): Promise<T[]> {
    if (asking >= AT_ONCE) await new Promise<void>(go => line.push(go)); else asking++;
    try { return await store.queryJSON<T>(sql, { signal: AbortSignal.timeout(10_000) }); }
    finally { const next = line.shift(); if (next) next(); else asking--; }
  }
  /** One part: one read at a time, its last good value kept. `every`: how long that value counts as new. Asked for anew
   * while it is being read, it is read once more after that. After a failure it is tried again with the next request, but
   * not within five seconds. `still`: nothing in it can be new, so Refresh leaves it alone. `days`: the days it is of, by
   * name; once they are others, the value is not new any more, however young. `read` gets this clock's time and asks for the
   * hours, days and week of that time, never of the store's own clock: what it brings is of the days it is kept under. */
  function part<T>(name: string, every: number, read: (was: T | undefined, force: boolean, now: number) => Promise<T>, still = false, days: (now: number) => string = () => ""): Part<T> {
    let tried = -Infinity, again = false, of = "";
    const self: Part<T> = { name, value: undefined, at: 0, failed: false, running: undefined, ask(force, now = Date.now()) {
      const ofNow = days(now);
      if (still) force = false;
      if (self.running) { again ||= force; return; }
      if (!force && (self.failed || self.value === undefined ? now - tried < 5_000 : now - self.at < every && of === ofNow)) return;
      tried = now;
      again = false;
      // Nothing changes before the whole part is there.
      self.running = read(self.value, force, now).then(value => { self.value = value; self.at = now; of = ofNow; self.failed = false; }, () => { self.failed = true; })
        .finally(() => { self.running = undefined; if (again) self.ask(true); });
    } };
    return self;
  }
  const inTime = <T>(p: Promise<T>) => { let timer: ReturnType<typeof setTimeout>; return Promise.race([p, new Promise<never>((_, no) => { timer = setTimeout(() => no(Error("The hub did not answer in time")), 10_000); })]).finally(() => clearTimeout(timer)); };

  const plan = part("plan", 20_000, async (_, force) => { const p = await source.limits.fresh(force); if (!p || p.stale) throw Error("No new reading"); return p.at; });
  const hub = part("order", 10_000, () => inTime(source.hub()));
  // All of it once an hour, else only what the last two hours can have added.
  let whole = 0;
  const served = part<{ key: string; slot: number; last: number }[]>("served", 20_000, async (was, _, now) => {
    const full = !was || now - whole >= H, from = Math.floor((now - (full ? SHOWN + H : 2 * H)) / SLOT) * SLOT;
    const rows = (await ask<{ credential: string; slot: unknown; last: unknown }>(servedSQL(from, now))).map(r => ({ key: r.credential, slot: Number(r.slot), last: Number(r.last) }));
    if (full) { whole = now; return rows; }
    return was.filter(r => r.slot * SLOT < from && r.slot * SLOT >= now - SHOWN - H).concat(rows);
  });
  const first = part<number | null>("first", H, async (_, __, now) => { const [r] = await ask<{ first: unknown; n: unknown }>(firstSQL(now)); return Number(r?.n) ? Number(r!.first) : null; }, true);
  const bars = (Object.keys(TOKEN_SPANS) as TokenSpan[]).map(span => part<Omit<Bars, "at" | "first">>(span, { "48h": 20_000, "7d": MIN, "30d": 5 * MIN }[span], async (_, __, now) => {
    const spec = TOKEN_SPANS[span], rows = await ask<{ credential: string; model: string; hour: unknown; tokens: unknown; errors429: unknown }>(source.tokensSQL(span, now) + ", max_threads=2");
    const starts = spanBuckets(spec, now), by: Bars["by"] = {};
    for (const r of rows) {
      const i = bucketIndex(starts, toMs(r.hour)), n = Number(r.tokens), hits = Number(r.errors429);
      if (i < 0) continue;
      const a = by[r.credential] ??= { fam: {}, limits: null }, f = familyOf(r.model);
      if (n) (a.fam[f] ??= starts.map(() => 0))[i]! += n;
      if (hits) (a.limits ??= starts.map(() => 0))[i]! += hits;
    }
    return { hours: spec.bucketHours, starts, by };
  }));
  const famOf = (r: any): Tokens => Object.fromEntries(FAMILIES.map(f => [f, Number(r[f === "fable" ? "family_fable_tokens" : f + "_tokens"]) || 0]).filter(([, n]) => n));
  const threads = (["3h", "24h"] as const).map(w => part<Row[]>("threads " + w, w === "3h" ? 30_000 : 2 * MIN, async (_, __, now) => {
    const rows = await ask<any>(sessionsSQL(w === "3h" ? 3 : 24, now) + ", max_threads=2"), names = source.nameThreads(rows);
    return rows.map((r, i): Row => ({ title: names[i]!.title, where: names[i]!.where, copy: names[i]!.copy, tokens: Number(r.tokens), requests: Number(r.requests), fam: famOf(r),
      from: toMs(r.first_at) || null, to: toMs(r.last_at) || null, on: r.credentials ?? [] }));
  }));
  const PROJECT: Record<string, string> = { "(other)": "Other folders", "(no folder recorded)": "No folder recorded", "(no session id)": "No session id" };
  const projects = SPEND_SPANS.map(span => part<Row[]>("projects " + span, { week: MIN, lastweek: H, "30d": 10 * MIN }[span], async (_, __, now) =>
    spend(await ask<any>(spendSpanSQL(span, now) + ", max_threads=2"), now, span).rows.map((r): Row => ({ title: PROJECT[r.project] ?? r.project, where: null, copy: null, tokens: r.tokens, requests: r.requests,
      fam: famOf(r), from: null, to: null, on: [] })), span !== "week", now => span === "30d" ? israelDay(now) : mondayOf(israelDay(now))));
  const numbers: Part[] = [plan, hub, served];
  // In the order they are wanted: the numbers, what the page opens with, then what a press away.
  const always: Part[] = [...numbers, first, bars[0]!, threads[0]!, projects[0]!, bars[1]!, bars[2]!, threads[1]!, projects[1]!];
  /** The projects of 30 days are the one large read (every session's folders), so they are read only while somebody looks at
   * them (`long`), and then at most every ten minutes, Refresh or not. */
  const partsOf = (long: boolean): Part[] => long ? [...always, projects[2]!] : always;

  /** The order was switched from this page: when that was over, and what the hub confirmed (null: it did not). What was read before is no longer it. */
  let switched: { at: number; off: boolean | null } | null = null;
  // Reads are dated when they start. An empty answer must never outrank the first read still in flight.
  let firstAsked = 0;

  function compose(long: boolean): RoutingAnswer {
    const parts = partsOf(long);
    const now = Date.now(), h = hub.value, p = source.limits.plan(), known = first.value;
    const names = new Map((h?.accounts ?? []).flatMap(a => a.ids.map(id => [id, a.name] as const)));
    // Who serves is read off the hub itself, so it is known also when the hub does not do what the controller wants.
    const before = switched && hub.at < switched.at ? switched : null, changing = !!h && (h.changing || h.applied === "APPLYING" || !!before);
    const held = before?.off === null, sure = !!h && !changing, off = before ? before.off === true : h?.applied === "OFF", rule = before ? null : h?.rule ?? null;
    const to = h ? routes(h.accounts, now) : new Map<string, string | null>(), from = now - SHOWN;
    // One account serves at a time in the forecast. Under the fixed split two do, so there is no plan to draw then.
    const drawn = rule === "reset" || rule === "off";
    // What names no account of the hub stands in the row as one more: the others' pause in which it was asked is no pause.
    // A request dated after now (another machine's clock) is left out of the stretches and of `last`, until its time comes.
    const known_ = new Set(h?.accounts.map(a => a.key)), asked = h && served.value ? served.value.filter(r => r.slot * SLOT <= now && r.last <= now).map(r => known_.has(r.key) ? r : { ...r, key: "" }) : [], spans = stretches(asked);
    const spansOf = (key: string) => (spans.get(key) ?? []).flatMap(([x, y]): Span[] => y > from ? [[Math.max(x, from), Math.min(y, now)]] : []);
    const lastOf = (key: string, at = now) => asked.reduce<number | null>((n, r) => r.key === key && r.last <= at && r.last > (n ?? 0) ? r.last : n, null);
    const log = h ? changes(h.events, id => names.get(id), now) : [], turned = h && !held ? since(log, !off) : null;
    const name = (key: string | undefined) => h?.accounts.find(a => a.key === key)?.name ?? null;
    const states: Record<string, "on" | "partly" | "off"> = { ON: "on", ON_WAIT_AT_CAP: "on", DEGRADED: "partly", OFF: "off" };
    const state = !h || held ? "unknown" : changing ? "changing" : states[h.applied] ?? "unknown";
    const list = <T>(all: Part<T>[], key: (name: string) => string) => Object.fromEntries(all.filter(x => x.value !== undefined).map(x => [key(x.name), { at: x.at, value: x.value! }]));
    const rows = (all: Part<Row[]>[]) => Object.fromEntries(Object.entries(list(all, n => n.split(" ")[1]!)).map(([k, v]) => [k, { at: v.at, rows: v.value.map(r => ({ ...r, on: r.on.map(key => name(key) ?? "an account the hub no longer has") })) }]));
    return {
      at: Math.max(p?.at ?? 0, hub.at) || firstAsked, failed: parts.filter(x => x.failed).map(x => x.name), wait: parts.filter(x => x.value === undefined && !x.failed).map(x => x.name),
      accounts: h ? h.accounts.map(a => cardOf(a, to, sure, p, drawn, spansOf(a.key), lastOf(a.key), lastOf(a.key, hub.at), now)).sort((a, b) => Number(!!a.gone) - Number(!!b.gone) || a.name.localeCompare(b.name) || a.key.localeCompare(b.key)) : null,
      plan_at: p?.at ?? null, empty_at: drawn ? p?.empty_at ?? null : null, since: known ?? null, served_at: served.value ? served.at : null, loose: spansOf(""), loose_last: lastOf(""),
      order: h ? { at: before?.at ?? hub.at, state, off, rule, when: h.when, fable: name(h.fable ?? undefined), other: h.fable ? h.accounts.find(a => a.key !== h.fable)?.name ?? null : null,
        since: turned?.at ?? null, actor: turned?.actor ?? null, notice: held ? null : noticeOf(h), ...(held ? { held } : {}) } : null,
      off: h ? offStretches(h.events, off, now).filter(([, b]) => b > now - 30 * DAY) : [], log, lost: h ? h.lost : 0,
      bars: Object.fromEntries(Object.entries(list(bars, n => n)).map(([k, v]) => [k, { at: v.at, first: known ?? null, hours: v.value.hours, starts: v.value.starts,
        by: Object.fromEntries(Object.entries(v.value.by).filter(([key]) => !h || h.accounts.some(a => a.key === key))) }])),
      threads: rows(threads), projects: rows(projects.filter(x => parts.includes(x))),
    };
  }

  /** The answer: what is known, at once. Only the very first waits for the numbers, and not for long. */
  async function answer(force = false, long = false): Promise<RoutingAnswer> {
    const now = Date.now();
    firstAsked ||= now;
    for (const x of partsOf(long)) x.ask(force, now);
    // The plan is that of Usage limits: when that page has one, it is here too.
    if (numbers.some(x => x.running && (x === plan ? !source.limits.plan() : x.value === undefined))) {
      let timer: ReturnType<typeof setTimeout>;
      await Promise.race([Promise.all(numbers.map(x => x.running)), new Promise<void>(go => { timer = setTimeout(go, FIRST); })]).finally(() => clearTimeout(timer));
    }
    return compose(long);
  }
  /** `working`: a part is being read, so a newer answer follows. */
  return Object.assign(answer, { working: (long = false) => partsOf(long).some(x => x.running),
    /** A change of the order from this page is over, confirmed (`off`: which way) or not (null): what was read of the hub before is not the order now. */
    switched(off: boolean | null) { switched = { at: Date.now(), off }; return switched.at; } });
}
