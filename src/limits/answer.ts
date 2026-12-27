import type { Observation } from "../fable/core";
import { currentReadings } from "../fable/current-readings";
import type { ResetState } from "../fable/reset";
import { claudeReading } from "../usage/claude-meter";
import type { readVendorSnapshot } from "../dashboard/vendors";
import { claudeLiveSQL, vendorLiveSQL, toMs, type ClaudeRow, type VendorRow } from "../forecast/history";
import type { ClickHouse } from "../lib/clickhouse";
import { authBlocked } from "../lib/credential-serving";
import { labelHash } from "../lib/hash";
import { claudeSamples, earlierReadings, reach, sessionsSQL, SPAN, stretch, type Level } from "./earlier";
import { codex, forecast, limit, type Sample, type Series } from "./history";
import { H, WEEK, type Span } from "./project";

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

function claude(source: Source, obs: Observation[], rows: ClaudeRow[], now: number) {
  let state: ResetState | undefined;
  try { state = source.state(); } catch { /* Unknown mode uses the earliest reset. */ }
  const ranks = source.ranks(obs);
  const enabled = obs.filter(c => !c.disabled && c.status !== "disabled" && !authBlocked(c, now) && labelHash(c.auth_index))
    .sort((a,b) => ranks.get(a.id)! - ranks.get(b.id)!);
  const savedBy = savedResets(source);
  const weekly = new Map<string, Series>();
  const readings = enabled.map(c => currentReadings(state?.recovery?.[c.id], c, now));
  // Fable stops with All models: the first forecast hands its outages to the second.
  let closed = new Map<string, Span[]>();
  const limits = (["weekly", "fable"] as const).map(id => {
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
      const selected = all?.selected === null && own.withheld.weekly === "blocked" ? null
        : current.basis ? { at: current.observedAt!, left: 100 - current.utilization! * 100, reset: current.reset }
        : own.withheld[id] || q.status === "rejected" ? null : undefined;
      // Record measurements at their original time, before any inferred refill.
      if (measured) samples.push({ at: measured.observedAt, left: 100 - measured.utilization * 100, reset: measured.reset });
      else if (current.basis && (current.source !== "header" || q.observed_at !== raw.observed_at || q.utilization !== raw.utilization))
        samples.push(current.source !== "header" && meter
          ? { at: meter.observedAt, left: 100 - meter.utilization * 100, reset: meter.reset }
          : { at: current.observedAt!, left: 100 - q.utilization! * 100, reset: toMs(q.reset) });
      const cool = Math.max(0, ...(c.cooldowns ?? []).filter(x => x.scope === "credential").map(x =>
        Math.max(Date.parse(x.retry_at ?? "") || 0, now + (x.remaining_seconds ?? 0) * 1000)));
      const saved = savedBy(nameOf(c), id);
      const series = { account, rows: samples, selected, cool, saved, all };
      if (id === "weekly") weekly.set(account, series);
      return series;
    });
    const { outages, ...shown } = forecast(id, id === "weekly" ? "All models" : "Fable",
      series.map(s => ({ ...s, closed: closed.get(s.account) })), now, state?.mode);
    closed = outages;
    return shown;
  });
  return { counted: enabled.map(c => ({ account: labelHash(c.auth_index), name: nameOf(c) })),
    card: { provider: "claude", name: "Claude", accounts: enabled.length, limits } };
}

type Sources = { codex: string; cursor: string };
const byAt = (a: { at: unknown }, b: { at: unknown }) => Number(a.at) - Number(b.at);
/** The window a series' last reading is for. */
const windowOf = (rows: VendorRow[], key: string) => rows.filter(r => r.vendor === key).sort(byAt).at(-1)?.window;
const vendorSamples = (rows: VendorRow[], key: string, window = windowOf(rows, key)): Sample[] =>
  rows.filter(r => r.vendor === key && r.window === window).sort(byAt)
    .map(r => ({ at: Number(r.at), left: 100 - Number(r.pct), reset: toMs(r.reset) }));
const codexSamples = (samples: Sample[], sessions: Level[], series: Sources) => codex(samples, series.codex === "codex"
  ? sessions.map(r => ({ at: Number(r.at), left: 100 - Number(r.pct), reset: null })) : []);
function vendors(rows: VendorRow[], sessions: Level[], now: number, series: Sources) {
  const samples = (key: string) => vendorSamples(rows, key);
  const joined = codexSamples(samples(series.codex), sessions, series);
  const single = (provider: string, name: string, readings: Sample[]) => ({ provider, name, accounts: 1,
    limits: [limit("weekly", name, [{ account: provider, rows: readings }], now)] });
  const limits = (["gemini", "other"] as const).map(id => {
    const key = "antigravity-" + id;
    const windows = samples(key + "-5h"), short = windows.at(-1);
    return limit(id, id === "gemini" ? "Gemini" : "Claude and GPT",
      [{ account: "antigravity", rows: samples(key + "-weekly") }], now, undefined,
      short && { ...short, share: id === "gemini" ? 26 : 50 }, windows);
  });
  return [single("codex", "Codex", joined), single("grok", "Grok Build", samples(series.cursor)),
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
export function limitsAnswer(store: Store, source: Source, warm = false) {
  const weekly = reader<ClaudeRow>(store, claudeLiveSQL, row => row.credential + "/" + row.meter);
  const other = reader<VendorRow>(store, vendorLiveSQL);
  const levels = reader<Level>(store, sessionsSQL);
  const owner = owners();
  const series: Sources = { codex: "codex", cursor: "cursor" };
  const requested = { ...series };
  let kept: Level[] = [];
  // What the cards stand on now: the earlier stretches count the same accounts and the same meters.
  let counted: ReturnType<typeof claude>["counted"] | undefined, recent: VendorRow[] = [];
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
    const { card, counted: accountsNow } = claude(source, rows ? accounts ?? [] : [], rows ?? [], Date.now());
    if (rows && accounts) counted = accountsNow;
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
    const cards = [card, ...vendors(vendor ?? [], vendor ? kept : [], at, series)].map((current,i) => {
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
    const run = build(startup).catch(error => { if (last) return last; throw error; }).then(answer => last = answer)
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
  /** The nine days up to `before` (a closed UTC day's start, see `isBefore`): what was read, with every reset, and no
   * forecast. The accounts and meters are those of the cards now; one without readings then has an empty line.
   * `again`: what is kept of those days is read again. */
  async function earlier(before: number, again = false) {
    const now = Date.now(), signal = AbortSignal.timeout(15_000);
    if (!last) await read();
    // The hub has not answered since the start: whose Claude's readings are is not known, so its line alone is missing.
    // Taken once: the hub can come back while the store is read, and those rows were then counted for nobody.
    const own = counted, accounts = own ?? [], shown = { ...series }, keys = [shown.codex, shown.cursor, "antigravity-gemini-weekly", "antigravity-other-weekly"];
    const first = await past.first(now, signal), from = before - SPAN;
    const known = [...accounts.map(a => a.account), ...keys].flatMap(id => first.get(id) ?? []);
    const oldest = known.length ? Math.min(...known) : null, days = reach(before, oldest);
    const rows = days ? await past.days(...days, now, signal, again) : { claude: [], vendors: [], sessions: [] };
    const savedBy = savedResets(source);
    // A vendor's meter is one we only look at: after a passed reset its level is not known until the next reading.
    const one = (id: string, account: string, samples: Sample[]) => ({ id, ...stretch([{ account, rows: samples, refills: false }], from, before) });
    const meter = (key: string) => vendorSamples(rows.vendors, key, windowOf(recent, key));
    return { before, from, oldest, cards: [
      { provider: "claude", limits: ["weekly", "fable"].map(id => !own ? { id, past: null, past_resets: [] } : ({ id, ...stretch(accounts.map(({ account, name }) => ({ account,
        first: first.get(account) ?? Infinity, saved: savedBy(name, id), rows: claudeSamples(rows.claude, account, id) })), from, before) })) },
      { provider: "codex", limits: [one("weekly", "codex", codexSamples(meter(shown.codex), rows.sessions, shown))] },
      { provider: "grok", limits: [one("weekly", "grok", meter(shown.cursor))] },
      { provider: "antigravity", limits: ["gemini", "other"].map(id => one(id, "antigravity", meter(`antigravity-${id}-weekly`))) }] };
  }
  let warming = warm;
  if (warm) void read(false, true).catch(() => {}).finally(() => { warming = false; });
  /** `working`: a newer answer than the last one given is being worked out. */
  return Object.assign(read, { working: () => pending !== undefined, earlier });
}
