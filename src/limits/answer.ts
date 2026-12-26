import type { Observation } from "../fable/core";
import type { ResetState } from "../fable/reset";
import { claudeReading } from "../usage/claude-meter";
import type { readVendorSnapshot } from "../dashboard/vendors";
import { claudeLiveSQL, vendorLiveSQL, toMs, type ClaudeRow, type VendorRow } from "../forecast/history";
import type { ClickHouse } from "../lib/clickhouse";
import { authBlocked } from "../lib/credential-serving";
import { labelHash } from "../lib/hash";
import { codex, limit, type Sample } from "./history";
import { H, WEEK } from "./project";

type Store = Pick<ClickHouse, "queryJSON">;
type Source = { observations(): Promise<Observation[]>; state(): ResetState;
  ranks(rows: Observation[]): Map<string, number>;
  quota(q: Observation["quota"], window: string): { observed_at: string | null; reset: unknown; utilization: number | null; status: string };
  model: string; snapshot?: typeof readVendorSnapshot;
  events?: () => { stage: string; kind: string; at: string; account: string }[] };
type Level = { at: unknown; pct: unknown };
const sessionsSQL = (from: number, cutoff: number) => `SELECT toUnixTimestamp64Milli(max(ts)) AS at,
 argMax(codex_primary_pct, ts) AS pct FROM tokenlayer.session_events
 WHERE ts >= fromUnixTimestamp64Milli(${from}) AND ts < fromUnixTimestamp64Milli(${cutoff})
 AND codex_primary_minutes = 10080 AND codex_primary_pct BETWEEN 0 AND 100
 GROUP BY toStartOfMinute(ts) ORDER BY at SETTINGS max_execution_time=10`;

// Reread the open hour until it closes, including the tail between the last poll and the hour boundary.
function reader<T extends { at: unknown }>(store: Store, sql: (from: number, cutoff: number) => string,
  anchorKey?: (row: T) => string) {
  let through = 0, closed: T[] = [];
  return async (now: number, signal: AbortSignal) => {
    const start = Math.floor(now / H) * H;
    const from = start - WEEK;
    // Cold Claude read only: seed each meter with its last pre-window level. On rollover
    // retain just the newest such row, so an account silent for a week stays in the pool.
    const startRead = anchorKey && through < from ? from - WEEK : Math.max(from, through);
    const fresh = await store.queryJSON<T>(sql(startRead, now + 1) + ", max_threads=2", { signal });
    signal.throwIfAborted();
    const anchors = new Map<string,T>();
    const rows = closed.concat(fresh).filter(r => {
      if (Number(r.at) >= from) return true;
      if (anchorKey && Number(r.at) >= from - WEEK) {
        const key = anchorKey(r);
        if (Number(anchors.get(key)?.at ?? 0) <= Number(r.at)) anchors.set(key,r);
      }
      return false;
    });
    rows.unshift(...anchors.values());
    through = start;
    closed = rows.filter(r => Number(r.at) < start);
    return rows;
  };
}

function claude(source: Source, obs: Observation[], rows: ClaudeRow[], now: number) {
  let state: ResetState | undefined;
  try { state = source.state(); } catch { /* Unknown mode uses the earliest reset. */ }
  const ranks = source.ranks(obs);
  const enabled = obs.filter(c => !c.disabled && c.status !== "disabled" && !authBlocked(c, now) && labelHash(c.auth_index))
    .sort((a,b) => ranks.get(a.id)! - ranks.get(b.id)!);
  let events: ReturnType<NonNullable<Source["events"]>> = [];
  try { events = source.events?.() ?? []; } catch { /* No proof of a saved reset. */ }
  const weekly = new Map<string, { rows: Sample[]; saved: number[] }>();
  const limits = (["weekly", "fable"] as const).map(id => {
    const series = enabled.map(c => {
      const account = labelHash(c.auth_index);
      const samples = rows.filter(r => r.credential === account && r.meter === id)
        .map(r => ({ at: Number(r.at), left: 100 - Number(r.u) * 100, reset: toMs(r.reset) }));
      const q = id === "weekly" ? source.quota(c.quota, "7d") : source.quota(c.model_quotas?.[source.model], "7d_oi");
      if (q.utilization !== null && q.observed_at)
        samples.push({ at: Date.parse(q.observed_at), left: 100 - q.utilization * 100, reset: toMs(q.reset) });
      // PR 475's currentReadings will take over selection here. Keep the prior header for the reset step.
      const recovery = state?.recovery?.[c.id];
      const meter = recovery && recovery.index === c.auth_index ? recovery.meters?.[id] : undefined;
      const current = claudeReading({ utilization: q.utilization, status: q.status, reset: toMs(q.reset),
        observedAt: q.observed_at ? Date.parse(q.observed_at) : null }, meter, now);
      // Record the measured level at its own time. The timeline inserts any later inferred refill.
      if (meter && current.source !== "header")
        samples.push({ at: meter.observedAt, left: 100 - meter.utilization * 100, reset: meter.reset });
      const cool = Math.max(0, ...(c.cooldowns ?? []).filter(x => x.scope === "credential").map(x =>
        Math.max(Date.parse(x.retry_at ?? "") || 0, now + (x.remaining_seconds ?? 0) * 1000)));
      const saved = events.filter(e => e.stage === "reset-used" && e.kind === id && e.account === (c.email ?? c.id))
        .map(e => Date.parse(e.at));
      if (id === "weekly") weekly.set(account, { rows: samples, saved });
      return { account, rows: samples, cool, saved, all: id === "fable" ? weekly.get(account) : undefined };
    });
    return limit(id, id === "weekly" ? "All models" : "Fable", series, now, state?.mode);
  });
  return { provider: "claude", name: "Claude", accounts: enabled.length, limits };
}

function vendors(rows: VendorRow[], sessions: Level[], now: number) {
  function samples(key: string): Sample[] {
    const matches = rows.filter(r => r.vendor === key).sort((a,b) => Number(a.at) - Number(b.at));
    return matches.filter(r => r.window === matches.at(-1)?.window)
      .map(r => ({ at: Number(r.at), left: 100 - Number(r.pct), reset: toMs(r.reset) }));
  }
  const joined = codex(samples("codex"), sessions.map(r => ({ at: Number(r.at), left: 100 - Number(r.pct), reset: null })));
  const single = (provider: string, name: string, readings: Sample[]) => ({ provider, name, accounts: 1,
    limits: [limit("weekly", name, [{ account: provider, rows: readings }], now)] });
  const limits = (["gemini", "other"] as const).map(id => {
    const key = "antigravity-" + id;
    const windows = samples(key + "-5h"), short = windows.at(-1);
    return limit(id, id === "gemini" ? "Gemini" : "Claude and GPT",
      [{ account: "antigravity", rows: samples(key + "-weekly") }], now, undefined,
      short && { ...short, share: id === "gemini" ? 26 : 50 }, windows);
  });
  return [single("codex", "Codex", joined), single("grok", "Grok Build", samples("cursor")),
    { provider: "antigravity", name: "Antigravity", accounts: 1, limits }];
}

type Extra = { label: string; left: number; reset: number | null };
function allowances(snapshot: Awaited<ReturnType<typeof readVendorSnapshot>> | null): Extra[] {
  const windows = snapshot?.vendors?.cursor.windows ?? [];
  const labels = new Map([["totalPercentUsed","All models (plan total)"],
    ["autoPercentUsed","Grok, Composer & Auto"], ["apiPercentUsed","Other models"]]);
  return windows.flatMap(w => {
    const label = labels.get(w.id);
    return label ? [{ label, left: 100 - w.pct, reset: w.resets_at ? Date.parse(w.resets_at) : null }] : [];
  });
}

type Card = ReturnType<typeof claude> & { extra: Extra[]; stale_since: number | null };
type Answer = { at: number; cards: Card[] };
export function limitsAnswer(store: Store, source: Source, warm = false) {
  const weekly = reader<ClaudeRow>(store, claudeLiveSQL, row => row.credential + "/" + row.meter);
  const other = reader<VendorRow>(store, vendorLiveSQL);
  const levels = reader<Level>(store, sessionsSQL);
  let kept: Level[] = [];
  async function build(startup: boolean): Promise<Answer> {
    const at = Date.now(), signal = AbortSignal.timeout(10_000);
    const deadline = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    const safe = <T>(p: Promise<T>) => Promise.race([p, deadline]).catch(() => null);
    const [accounts, rows, vendor, sessions, snapshot] = await Promise.all([
      safe(Promise.resolve().then(() => source.observations())), safe(weekly(at, signal)),
      safe(other(at, signal)), safe(levels(at, signal)), safe(Promise.race([
        Promise.resolve().then(() => source.snapshot?.() ?? null),
        new Promise<null>(resolve => setTimeout(() => resolve(null), 500))
      ]))
    ]);
    if (startup && (!accounts || !rows || !vendor)) throw Error("Warmup unavailable");
    kept = sessions ?? kept.filter(r => Number(r.at) >= at - WEEK);
    const card = claude(source, rows ? accounts ?? [] : [], rows ?? [], at);
    const failed = [!accounts || !rows, !vendor, !vendor, !vendor];
    const cards = [card, ...vendors(vendor ?? [], vendor ? kept : [], at)].map((current,i) => {
      const prior = last?.cards[i];
      if (failed[i] && prior) return { ...prior, stale_since: prior.stale_since ?? at };
      if (current.provider === "grok" && source.snapshot && !snapshot?.vendors)
        return { ...current, extra: prior?.extra ?? [], stale_since: prior?.stale_since ?? at };
      return { ...current, extra: current.provider === "grok" ? allowances(snapshot) : [],
        stale_since: failed[i] ? at : null };
    });
    return { at: last && failed.every(Boolean) ? last.at : at, cards };
  }
  let last: Answer | undefined, pending: Promise<Answer> | undefined;
  async function read(force = false, startup = false): Promise<Answer> {
    if (!last || force || Date.now() - last.at >= 20_000) {
      pending ??= build(startup).then(answer => last = answer).catch(error => {
        if (last) return last;
        throw error;
      }).finally(() => { pending = undefined; });
    }
    try { return last ?? await pending!; }
    catch (error) {
      if (!startup && warming) return read(true);
      throw error;
    }
  }
  let warming = warm;
  if (warm) void read(false, true).catch(() => {}).finally(() => { warming = false; });
  return read;
}
