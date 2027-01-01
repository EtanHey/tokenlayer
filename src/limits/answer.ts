import type { Observation } from "../fable/core";
import { currentReadings, pairedWeeklyReset } from "../fable/current-readings";
import type { ResetState } from "../fable/reset";
import { claudeReading } from "../usage/claude-meter";
import type { readVendorSnapshot } from "../dashboard/vendors";
import { toMs as hubTime } from "../dashboard/overview";
import { claudeLiveSQL, vendorLiveSQL, toMs, type ClaudeRow, type VendorRow } from "../forecast/history";
import type { ClickHouse } from "../lib/clickhouse";
import { authBlocked } from "../lib/credential-serving";
import { labelHash } from "../lib/hash";
import { usual, WEEKS } from "./average";
import { claudeSamples, closedUntil, earlierReadings, reach, SEED, sessionsSQL, SPAN, stretch, type Level, type Rows } from "./earlier";
import { alone, codex, forecast, history, limit, validReading, type Sample, type Series } from "./history";
import { DAY, H, WEEK, type Span, type Usual } from "./project";

type Store = Pick<ClickHouse, "queryJSON">;
/** By account: the short name every view shows, and the opaque handle a deliberate reveal sends back. Never an address. */
export type Who = Record<string, { name?: string; handle?: string | null }>;
type Source = { observations(): Promise<Observation[]>; state(): ResetState;
  ranks(rows: Observation[]): Map<string, number>;
  quota(q: Observation["quota"], window: string): { observed_at: string | null; reset: unknown; utilization: number | null; status: string };
  /** What each account of this hub read is called on the page. */
  who?(rows: Observation[]): Who;
  model: string; snapshot?: typeof readVendorSnapshot;
  events?: () => { stage: string; kind: string; at: string; account: string }[] };

// Reread the open hour until it closes, including the tail between the last poll and the hour boundary. It closes ten
// minutes late: a reading made just before the full hour is stored only after it.
const LATE = 10 * 60_000;
function reader<T extends { at: unknown }>(store: Store, sql: (from: number, cutoff: number) => string,
  anchorKey?: (row: T) => string) {
  let through = 0, swept = 0, retryAt = 0, closed: T[] = [];
  return async (now: number, signal: AbortSignal) => {
    const start = Math.floor(now / H) * H;
    const from = start - WEEK;
    // Replace the week at each close to catch delayed deliveries. Only a cold read
    // needs the preceding week too: keep Claude's pre-window seeds across replacements.
    const close = Math.floor((now - LATE) / H) * H;
    const cold = through < from;
    let full = cold || (close !== swept && now >= retryAt);
    let startRead = cold && anchorKey ? from - WEEK : full ? from : through;
    const query = async (since: number, signal: AbortSignal, seconds = 10) => {
      const statement = sql(since, now + 1).replace("max_execution_time=10", "max_execution_time=" + seconds);
      return store.queryJSON<T>(statement + ", max_threads=2", { signal });
    };
    let fresh: T[];
    if (full && !cold) {
      // Give the tail the entire build budget. Its failure cannot veto a timely week.
      const cancel = new AbortController();
      const tail = query(through, AbortSignal.any([signal, cancel.signal])).catch(() => null);
      const budget = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      const timeout = new Promise<never>((_, reject) =>
        budget.addEventListener("abort", () => reject(budget.reason), { once: true }));
      try {
        fresh = await Promise.race([query(from, budget, 5), timeout]);
        cancel.abort();
      } catch {
        signal.throwIfAborted();
        retryAt = now + 5 * 60_000;
        full = false;
        startRead = through;
        const recent = await tail;
        if (!recent) throw Error("Both limits reads failed");
        fresh = recent;
      }
    } else fresh = await query(startRead, signal);
    signal.throwIfAborted();
    const anchors = new Map<string,T>();
    const rows = closed.filter(r => Number(r.at) < startRead).concat(fresh).filter(r => {
      if (Number(r.at) >= from) return true;
      if (anchorKey && Number(r.at) >= from - WEEK) {
        const key = anchorKey(r);
        if (Number(anchors.get(key)?.at ?? 0) <= Number(r.at)) anchors.set(key,r);
      }
      return false;
    });
    rows.unshift(...anchors.values());
    if (full) swept = close;
    through = close;
    closed = rows.filter(r => Number(r.at) < through);
    return rows;
  };
}

const nameOf = (c: Observation) => c.email ?? c.id;
/** When an account used a saved reset, as far as the event log says. */
function savedResets(source: Source) {
  let events: ReturnType<NonNullable<Source["events"]>> = [];
  try { events = source.events?.() ?? []; } catch { /* No proof of a saved reset. */ }
  return (name: string, meter: string) => events.filter(e => e.stage === "reset-used" && e.kind === meter && e.account === name)
    .map(e => Date.parse(e.at));
}

/** The average week of a limit, for the accounts or the meter (`of`) it was worked out from; null while there is none. */
type UsualOf = (limit: string, of: string) => Usual | null;
const accountsKey = (accounts: string[]) => [...accounts].sort().join();
/** The Claude card account by account, for the Claude routing page: the same readings and the same forecast, before they are
 * added up. `line` and `serves` are empty when the card itself has no forecast. */
export type Plan = { at: number; empty_at: number | null; accounts: { account: string; weekly: Own; fable: Own }[] };
type Own = ReturnType<typeof alone> & Omit<ReturnType<typeof forecast>["own"][number], "account">;

/** A missing reset gives the forecast no time to wait for. */
export function fiveHourUntil(five: ReturnType<Source["quota"]>, now: number) {
  const end = hubTime(five.reset);
  return end > now && (five.status === "rejected" || Number(five.utilization) >= 1) ? end : null;
}

function claude(source: Source, obs: Observation[], rows: ClaudeRow[], now: number, usualOf: UsualOf,
  today: ReturnType<typeof earlierReadings>["today"]) {
  let state: ResetState | undefined;
  try { state = source.state(); } catch { /* Unknown mode uses the earliest reset. */ }
  const ranks = source.ranks(obs);
  const enabled = obs.filter(c => !c.disabled && c.status !== "disabled" && !authBlocked(c, now) && labelHash(c.auth_index))
    .sort((a,b) => ranks.get(a.id)! - ranks.get(b.id)!);
  const savedBy = savedResets(source);
  const first = enabled.length > 1 ? today(now) : undefined;
  const weekly = new Map<string, Series>();
  const readings = enabled.map(c => currentReadings(state?.recovery?.[c.id], c, now));
  const of = accountsKey(enabled.map(c => labelHash(c.auth_index)));
  // Fable stops with All models: the first forecast hands its outages to the second, and the average week its own.
  let closed = new Map<string, Span[]>(), closedUsual: Map<string, Span[]> | undefined;
  const apart = {} as Record<"weekly" | "fable", Own[]>;
  let empty_at: number | null = null;
  const limits =(["weekly", "fable"] as const).map(id => {
    const series = enabled.map((c, i) => {
      const account = labelHash(c.auth_index);
      const own = readings[i]!, meter = own[id], measured = own.shown.measured[id];
      const samples = claudeSamples(rows, account, id).filter(s => s.at !== measured?.observedAt);
      const header = (row: Observation) => id === "weekly" ? source.quota(row.quota, "7d") : source.quota(row.model_quotas?.[source.model], "7d_oi");
      const raw = header(c), q = header(own.shown);
      if (raw.utilization !== null && raw.observed_at && Date.parse(raw.observed_at) !== measured?.observedAt)
        samples.push({ at: Date.parse(raw.observed_at), left: 100 - raw.utilization * 100, reset: toMs(raw.reset) });
      const current = claudeReading({ utilization: q.utilization, status: q.status, reset: toMs(q.reset),
        observedAt: q.observed_at ? Date.parse(q.observed_at) : null }, meter, now);
      // Stored history can fill a missing reading, never one withheld by the controller.
      const all = id === "fable" ? weekly.get(account) : undefined;
      // An unreadable week gates Fable only when the account is held or refused.
      let selected = all?.selected === null && own.withheld.weekly === "blocked" ? null
        : current.basis ? { at: current.observedAt!, left: 100 - current.utilization! * 100, reset: current.reset }
        : own.withheld[id] || q.status === "rejected" ? null : undefined;
      // Record measurements at their original time, before any inferred refill.
      // The timeline must wait for the same reset as the current balance.
      if (measured) samples.push({ at: measured.observedAt, left: 100 - measured.utilization * 100, reset: meter?.reset ?? measured.reset });
      else if (current.basis && (current.source !== "header" || q.observed_at !== raw.observed_at || q.utilization !== raw.utilization))
        samples.push(current.source !== "header" && meter
          ? { at: meter.observedAt, left: 100 - meter.utilization * 100, reset: meter.reset }
          : { at: current.observedAt!, left: 100 - q.utilization! * 100, reset: toMs(q.reset) });
      if (selected === undefined && id === "weekly" && current.reset && current.observedAt) {
        const last = samples.filter(s => s.at <= now && validReading(s)).sort((a,b) => a.at - b.at).at(-1);
        if (last && last.at <= current.observedAt) {
          const reset = pairedWeeklyReset(last.reset, current.reset, now);
          if (reset === null) selected = null;
          else last.reset = reset;
        }
      }
      const retry = hubTime(c.next_retry_after);
      const five = fiveHourUntil(source.quota(own.account.quota, "5h"), now);
      const cool = Math.max(five ?? 0, retry > now ? retry : 0, ...(c.cooldowns ?? []).filter(x => x.scope === "credential").map(x =>
        Math.max(Date.parse(x.retry_at ?? "") || 0, now + (x.remaining_seconds ?? 0) * 1000)));
      const saved = savedBy(nameOf(c), id);
      const series = { account, rows: samples, selected, cool, saved, all };
      if (id === "weekly") weekly.set(account, series);
      return series;
    });
    const { outages, outagesUsual, own, ...shown } = forecast(id, id === "weekly" ? "All models" : "Fable",
      series.map(s => ({ ...s, closed: closed.get(s.account), closedUsual: closedUsual?.get(s.account) })), now, state?.mode, undefined, undefined,
      id === "weekly" || closedUsual ? usualOf("claude/" + id, of) : null);
    // Only extend the drawing. Burn and forecasts still use the shared measurement interval.
    const starts = id === "weekly" ? first?.weekly : first?.earliest;
    // An account that was never read is no part of the line yet. The sum then stays unknown, and the card says why.
    const unread = starts ? series.filter(s => !s.rows.length && !s.selected && !starts.has(s.account)).length : 0;
    // Else, with no current balance, the card quotes the last point as a pool total. Never give it a partial one.
    if ((shown.left !== null || unread) && starts && series.some(s => (starts.get(s.account) ?? Infinity) > now - WEEK)) {
      shown.past = history(series.map(s => ({ ...s, first: starts.get(s.account) ?? Infinity })), now).past;
    }
    closed = outages;
    closedUsual = outagesUsual;
    apart[id] = series.map(s => { const o = own.find(x => x.account === s.account); return { ...alone(s, now), line: o?.line ?? [], serves: o?.serves ?? [] }; });
    if (id === "weekly") empty_at = shown.empty_at;
    return { ...shown, ...(unread && shown.past.length ? { unread } : {}) };
  });
  const plan: Plan = { at: now, empty_at, accounts: enabled.map((c, i) => ({ account: labelHash(c.auth_index), weekly: apart.weekly[i]!, fable: apart.fable[i]! })) };
  return { plan, counted: enabled.map(c => ({ account: labelHash(c.auth_index), name: nameOf(c) })),
    card: { provider: "claude", name: "Claude", accounts: enabled.length, limits } };
}

// Only a duration from the vendor fixes the interval. A kind alone keeps the weekly fallback.
function vendorWindowMs(window: string | null | undefined) {
  const match = /^(\d{1,5})([mhd])$/.exec(window ?? "");
  if (!match) return WEEK;
  const unit = match[2] === "d" ? DAY : match[2] === "h" ? H : 60_000;
  return Number(match[1]) * unit || WEEK;
}

type Sources = { codex: string; cursor: string };
const byAt = (a: { at: unknown }, b: { at: unknown }) => Number(a.at) - Number(b.at);
/** The window a series' last reading is for. */
const windowOf = (rows: VendorRow[], key: string) => rows.filter(r => r.vendor === key).sort(byAt).at(-1)?.window;
const vendorSamples = (rows: VendorRow[], key: string, window = windowOf(rows, key)): Sample[] =>
  rows.filter(r => r.vendor === key && r.window === window).sort(byAt)
    .map(r => ({ at: Number(r.at), left: 100 - Number(r.pct), reset: toMs(r.reset) }));

// The session query reads only weekly levels. Older transfers can lack a window.
const weeklyWindow = (window: string | null | undefined) => window == null || ["7d", "weekly", "168h", "10080m"].includes(window);
/** The snapshot can already distinguish M1 before its first separate reading reaches the store. */
function vendorMeters({ codex: id, cursor }: Sources, { codex: requested }: Sources) {
  const separate = (rows: VendorRow[]) => requested === "codex-m1" || rows.some(r => r.vendor === "codex-m1");
  const meterKey = (rows: VendorRow[], key: string) => {
    const window = windowOf(rows, key);
    return `${key} ${window}${key === "codex" && weeklyWindow(window) && separate(rows) ? " m4" : ""}`;
  };
  /** Which meter a line is of, for a card that can change it: the days a page holds are good only for the same one. */
  const named = (rows: VendorRow[], key: string) => windowOf(rows, key) ? { meter: meterKey(rows, key) } : {};
  function codexSamples(vendors: VendorRow[], sessions: Level[], current = vendors) {
    const selected = windowOf(current, id);
    const window = selected === undefined ? windowOf(vendors, id) : selected;
    const own = vendorSamples(vendors, id, window);
    if (id !== "codex" || !weeklyWindow(window)) return codex(own, []);
    // Pick the last compatible level per minute. A later M1 line must not hide M4's.
    const split = separate(current) || (current !== vendors && separate(vendors));
    const minutes = new Map<number, Sample>();
    for (const r of sessions) {
      if (split && r.machine !== "m4") continue;
      const at = Number(r.at), minute = Math.floor(at / 60_000);
      if ((minutes.get(minute)?.at ?? -Infinity) <= at)
        minutes.set(minute, { at, left: 100 - Number(r.pct), reset: null });
    }
    return codex(own, [...minutes.values()]);
  }
  return { codex: id, cursor, meterKey, named, codexSamples };
}
function vendors(rows: VendorRow[], sessions: Level[], now: number, series: ReturnType<typeof vendorMeters>, usualOf: UsualOf) {
  const { meterKey } = series;
  const samples = (key: string) => vendorSamples(rows, key);
  const joined = series.codexSamples(rows, sessions);
  const single = (provider: string, name: string, readings: Sample[], key: string) => ({ provider, name, accounts: 1,
    limits: [{ ...limit("weekly", name, [{ account: provider, rows: readings, windowMs: vendorWindowMs(windowOf(rows, key)) }],
      now, undefined, undefined, undefined, usualOf(provider + "/weekly", meterKey(rows, key))), ...series.named(rows, key) }] });
  const limits = (["gemini", "other"] as const).map(id => {
    const key = "antigravity-" + id;
    const windows = samples(key + "-5h"), short = windows.at(-1);
    return limit(id, id === "gemini" ? "Gemini" : "Claude and GPT",
      [{ account: "antigravity", rows: samples(key + "-weekly") }], now, undefined,
      short && { ...short, share: id === "gemini" ? 26 : 50 }, windows, usualOf("antigravity/" + id, meterKey(rows, key + "-weekly")));
  });
  return [single("codex", "Codex", joined, series.codex), single("grok", "Grok Build", samples(series.cursor), series.cursor),
    { provider: "antigravity", name: "Antigravity", accounts: 1, limits }];
}

type Extra = { label: string; left: number; reset: number | null };
function allowances(snapshot: Snapshot): Extra[] {
  const windows = snapshot?.vendors?.cursor.windows ?? [];
  const labels = new Map([["totalPercentUsed","All models (plan total)"],
    ["autoPercentUsed","Grok, Composer & Auto"], ["apiPercentUsed","Other models"]]);
  return windows.flatMap(w => {
    const label = labels.get(w.id);
    return label ? [{ label, left: 100 - w.pct, reset: w.resets_at ? Date.parse(w.resets_at) : null }] : [];
  });
}

type Snapshot = (Awaited<ReturnType<typeof readVendorSnapshot>> & { series?: Partial<Sources> }) | null;
type Owner = { handle?: string | null; extra: Extra[] };
/** Whose reading a card is made of. The store names no account, so a snapshot speaks only for its own reading: the handle
 * and the allowances go with the reading of that very time. After a change of account the two differ until both are
 * renewed; then nothing is said. Snapshots seen before count too, for the reading the store holds until the next one. */
function owners() {
  const seen = new Map<string, Map<number, Owner>>();
  return (id: keyof Sources, key: string, rows: VendorRow[], snapshot: Snapshot, now: number) => {
    const history = seen.get(key) ?? new Map<number, Owner>();
    seen.set(key, history);
    const reading = snapshot?.vendors?.[id], read = Date.parse(reading?.observed_at ?? "");
    if (reading && Number.isFinite(read))
      history.set(read, { handle: reading.account_handle, extra: id === "cursor" ? allowances(snapshot) : [] });
    const shown = rows.reduce((t,r) => r.vendor === key && (toMs(r.reset) ?? Infinity) >= Number(r.at) ? Math.max(t, Number(r.at)) : t, 0);
    for (const t of history.keys()) if (t < shown || t !== shown && t < now - 24 * H) history.delete(t);
    return history.get(shown);
  };
}

type Card = ReturnType<typeof claude>["card"] & { extra: Extra[]; who: Who; stale_since: number | null };
type Answer = { at: number; cards: Card[] };
export function limitsAnswer(store: Store, source: Source, warm = false, averageWeek = true) {
  const weekly = reader<ClaudeRow>(store, claudeLiveSQL, row => row.credential + "/" + row.meter);
  const other = reader<VendorRow>(store, vendorLiveSQL);
  const levels = reader<Level>(store, sessionsSQL);
  const owner = owners();
  const series: Sources = { codex: "codex", cursor: "cursor" };
  const requested = { ...series };
  let kept: Level[] = [];
  // What the cards stand on now: the earlier stretches count the same accounts and the same meters.
  let counted: ReturnType<typeof claude>["counted"] | undefined, recent: VendorRow[] = [], plan: Plan | undefined;
  const selected = () => vendorMeters(series, requested);
  async function build(startup: boolean): Promise<Answer> {
    const at = Date.now(), signal = AbortSignal.timeout(10_000);
    const deadline = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    const safe = <T>(p: Promise<T>) => Promise.race([p, deadline]).catch(() => null);
    const [accounts, rows, vendor, sessions, snapshot] = await Promise.all([
      safe(Promise.resolve().then(() => source.observations())), safe(weekly(at, signal)),
      safe(other(at, signal)), safe(levels(at, signal)), safe<Snapshot>(Promise.race([
        Promise.resolve().then(() => source.snapshot?.() ?? null),
        new Promise<null>(resolve => setTimeout(() => resolve(null), 500))
      ]))
    ]);
    if (startup && (!accounts || !rows || !vendor)) throw Error("Warmup unavailable");
    for (const id of ["codex", "cursor"] as const) {
      if (snapshot?.vendors) requested[id] = snapshot.series?.[id] ?? id;
      // The collector publishes its choice before the insert completes.
      if (requested[id] !== series[id] && vendor?.some(r => r.vendor === requested[id] &&
        Number(r.at) <= at && (toMs(r.reset) ?? Infinity) > Number(r.at))) series[id] = requested[id];
    }
    kept = sessions ?? kept.filter(r => Number(r.at) >= at - WEEK);
    // A header can arrive during the read. The database windows still end at build start.
    const { card, counted: accountsNow, plan: planNow } = claude(source, rows ? accounts ?? [] : [], rows ?? [], Date.now(), usualOf, past.today);
    if (rows && accounts) { counted = accountsNow; plan = planNow; }
    if (vendor) recent = vendor;
    // Names and handles are those of the reading a card is made of. A kept card keeps its own, also when the hub answers again.
    const details = (provider: string): Pick<Card, "who" | "extra"> => {
      if (provider === "claude") return { who: rows && accounts ? source.who?.(accounts) ?? {} : {}, extra: [] };
      const id = ({ codex: "codex", grok: "cursor" } as const)[provider];
      const pendingChoice = id && series[id] !== requested[id];
      if (pendingChoice) owner(id, requested[id], vendor ?? [], snapshot, at);
      const own = id && owner(id, series[id], vendor ?? [], pendingChoice ? null : snapshot, at);
      return { who: own ? { [provider]: { handle: own.handle } } : {}, extra: own?.extra ?? [] };
    };
    const failed = [!accounts || !rows, !vendor, !vendor, !vendor];
    const cards = [card, ...vendors(vendor ?? [], vendor ? kept : [], at, selected(), usualOf)].map((current,i) => {
      const prior = last?.cards[i];
      if (failed[i] && prior) return { ...prior, stale_since: prior.stale_since ?? at };
      const late = failed[i] || current.provider === "grok" && source.snapshot && !snapshot?.vendors;
      return { ...current, ...details(current.provider), stale_since: late ? prior?.stale_since ?? at : null };
    });
    return { at: last && failed.every(Boolean) ? last.at : at, cards };
  }
  let last: Answer | undefined, pending: Promise<Answer> | undefined, again = false;
  /** One build at a time. `again`: a forced read came while one ran, also the very first, and wants what was stored since:
   * one more follows. Who waits for the first answer gets it when it is there, not when the next one is. */
  function rebuild(startup: boolean): Promise<Answer> {
    again = false;
    const run = build(startup).catch(error => { if (last) return last; throw error; }).then(answer => { last = answer; if (averageWeek) learn(); return answer; })
      .finally(() => { pending = undefined; if (again) rebuild(false); });
    run.catch(() => {}); // the one that follows may have nobody waiting for it
    return pending = run;
  }
  async function read(force = false, startup = false): Promise<Answer> {
    if (pending) again ||= force;
    else if (!last || force || Date.now() - last.at >= 20_000) rebuild(startup);
    try { return last ?? await pending!; }
    catch (error) {
      if (!startup && warming) return read();
      throw error;
    }
  }
  const past = earlierReadings(store);
  let learned = new Map<string, { of: string; usual: Usual | null }>(), learnedTo = 0, learning = false, retryAt = 0, changeAt = 0;
  function usualOf(limit: string, of: string) {
    const known = learned.get(limit);
    return known?.of === of ? known.usual : null;
  }
  /** The average weeks, worked out behind an answer that has gone out without them; one more answer then follows with them.
   * Once a UTC day, and when a card stands on other accounts or another meter, but for that at most every five minutes: a hub
   * that names others at every read would keep the store at work. After a failure again in five minutes. */
  function learn() {
    const now = Date.now(), end = closedUntil(now), accounts = (counted ?? []).map(a => a.account), of = accountsKey(accounts), shown = selected();
    const wanted: { limit: string; of: string; read: (rows: Rows) => Usual | null }[] = [];
    if (accounts.length) {
      const own = (rows: Rows, meter: string): Series[] => accounts.map(account => ({ account, rows: claudeSamples(rows.claude, account, meter) }));
      wanted.push({ limit: "claude/weekly", of, read: rows => usual(own(rows, "weekly"), end) },
        { limit: "claude/fable", of, read: rows => { const all = own(rows, "weekly"); return usual(own(rows, "fable").map((s, i) => ({ ...s, all: all[i] })), end); } });
    }
    // A vendor's meter is one we only look at, as in the earlier weeks. Which one is settled here, for its name and its
    // readings alike: a refresh during the reads can put another meter into `recent`.
    const meters = recent;
    const samples = (rows: Rows, key: string) => key === shown.codex ? shown.codexSamples(rows.vendors, rows.sessions, meters)
      : vendorSamples(rows.vendors, key, windowOf(meters, key));
    const meter = (limit: string, key: string, short?: string) => wanted.push({ limit, of: shown.meterKey(meters, key),
      read: rows => usual([{ account: limit, rows: samples(rows, key), refills: false }], end, short ? samples(rows, short) : []) });
    meter("codex/weekly", shown.codex);
    meter("grok/weekly", shown.cursor);
    for (const id of ["gemini", "other"]) meter("antigravity/" + id, `antigravity-${id}-weekly`, `antigravity-${id}-5h`);
    if (learning || now < retryAt || end === learnedTo && (now < changeAt || wanted.every(w => learned.get(w.limit)?.of === w.of))) return;
    learning = true;
    changeAt = now + 5 * 60_000;
    void (async () => {
      const rows: Rows = { claude: [], vendors: [], sessions: [] };
      // Week by week, so that a step back in time on the page gets its turn in between.
      for (let from = end - WEEKS * WEEK - SEED; from < end; from += WEEK) {
        const week = await past.days(from, from + WEEK, now, AbortSignal.timeout(30_000), "once");
        rows.claude = rows.claude.concat(week.claude);
        rows.vendors = rows.vendors.concat(week.vendors);
        rows.sessions = rows.sessions.concat(week.sessions);
      }
      learned = new Map(wanted.map(w => [w.limit, { of: w.of, usual: w.read(rows) }]));
      learnedTo = end;
    })().then(() => { learning = false; if (pending) again = true; else rebuild(false); },
      () => { learning = false; retryAt = Date.now() + 5 * 60_000; });
  }
  /** The nine days up to `before` (a closed UTC day's start, see `isBefore`): what was read, with every reset, and no
   * forecast. The accounts and meters are those of the cards now; one without readings then has an empty line.
   * `again`: what is kept of those days is read again. */
  async function earlier(before: number, again = false) {
    const now = Date.now(), signal = AbortSignal.timeout(15_000);
    if (!last) await read();
    // The hub has not answered since the start: whose Claude's readings are is not known, so its line alone is missing.
    // Taken once: the hub can come back while the store is read, and those rows were then counted for nobody.
    const own = counted, accounts = own ?? [], shown = selected(), keys = [shown.codex, shown.cursor, "antigravity-gemini-weekly", "antigravity-other-weekly"];
    const meters = recent;
    const { earliest, weekly } = await past.first(now, signal, again), from = before - SPAN;
    const known = [...accounts.map(a => a.account), ...keys].flatMap(id => earliest.get(id) ?? []);
    const oldest = known.length ? Math.min(...known) : null, days = reach(before, oldest);
    const rows = days ? await past.days(...days, now, signal, again && "again") : { claude: [], vendors: [], sessions: [] };
    const savedBy = savedResets(source);
    const claudeLimits = [{ id: "weekly", first: weekly }, { id: "fable", first: earliest }];
    // A vendor's meter is one we only look at: after a passed reset its level is not known until the next reading.
    const one = (id: string, account: string, samples: Sample[]) => ({ id, ...stretch([{ account, rows: samples, refills: false }], from, before) });
    const meter = (key: string) => vendorSamples(rows.vendors, key, windowOf(meters, key));
    return { before, from, oldest, cards: [
      { provider: "claude", limits: claudeLimits.map(({ id, first }) => !own ? { id, past: null, past_resets: [] } : ({ id, ...stretch(accounts.map(({ account, name }) => ({ account,
        first: first.get(account) ?? Infinity, saved: savedBy(name, id), rows: claudeSamples(rows.claude, account, id) })), from, before) })) },
      { provider: "codex", limits: [{ ...one("weekly", "codex", shown.codexSamples(rows.vendors, rows.sessions, meters)), ...shown.named(meters, shown.codex) }] },
      { provider: "grok", limits: [{ ...one("weekly", "grok", meter(shown.cursor)), ...shown.named(meters, shown.cursor) }] },
      { provider: "antigravity", limits: ["gemini", "other"].map(id => one(id, "antigravity", meter(`antigravity-${id}-weekly`))) }] };
  }
  let warming = warm;
  if (warm) void read(false, true).catch(() => {}).finally(() => { warming = false; });
  /** `working`: a newer answer than the last one given is being worked out, or the average weeks that one will have. */
  /** Claude's accounts one by one, as in the last answer's card; `stale`: that card is an older one, kept. Undefined before the first. */
  const planNow = () => plan && { ...plan, stale: !!last && last.cards[0]!.stale_since !== null };
  return Object.assign(read, { working: () => pending !== undefined || learning, earlier, plan: planNow,
    /** The same, once no newer answer is on its way: `read` hands out the last one at once, however old. */
    fresh: async (force = false) => { await read(force); while (pending) await pending; return planNow(); } });
}
