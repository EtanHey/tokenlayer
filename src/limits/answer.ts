import type { Observation } from "../fable/core";
import { claudeLiveSQL, vendorLiveSQL, toMs, type ClaudeRow, type VendorRow } from "../forecast/history";
import type { ClickHouse } from "../lib/clickhouse";
import { authBlocked } from "../lib/credential-serving";
import { labelHash } from "../lib/hash";
import { codex, limit, type Sample } from "./history";
import { H, WEEK } from "./project";

type Store = Pick<ClickHouse, "queryJSON">;
type Source = { observations(): Promise<Observation[]>; mode(): string | undefined;
  ranks(rows: Observation[]): Map<string, number>;
  quota(q: Observation["quota"], window: string): { observed_at: string | null; reset: unknown; utilization: number | null };
  model: string };
type Level = { at: unknown; pct: unknown };
const sessionsSQL = (from: number, cutoff: number) => `SELECT toUnixTimestamp64Milli(max(ts)) AS at,
 max(codex_primary_pct) AS pct FROM tokenlayer.session_events
 WHERE ts >= fromUnixTimestamp64Milli(${from}) AND ts < fromUnixTimestamp64Milli(${cutoff})
 AND codex_primary_minutes = 10080 AND codex_primary_pct BETWEEN 0 AND 100
 GROUP BY toStartOfMinute(ts) ORDER BY at SETTINGS max_execution_time=10`;

// Reread the open hour until it closes, including the tail between the last poll and the hour boundary.
function reader<T extends { at: unknown }>(store: Store, sql: (from: number, cutoff: number) => string) {
  let through = 0, closed: T[] = [];
  return async (now: number, signal: AbortSignal) => {
    const start = Math.floor(now / H) * H;
    const from = start - WEEK;
    const fresh = await store.queryJSON<T>(sql(Math.max(from, through), now + 1) + ", max_threads=2", { signal });
    signal.throwIfAborted();
    const rows = closed.filter(r => Number(r.at) >= from).concat(fresh);
    through = start;
    closed = rows.filter(r => Number(r.at) < start);
    return rows;
  };
}

function claude(source: Source, obs: Observation[], rows: ClaudeRow[], now: number) {
  let mode: string | undefined;
  try { mode = source.mode(); } catch { /* Unknown mode uses the earliest reset. */ }
  const ranks = source.ranks(obs);
  const enabled = obs.filter(c => !c.disabled && c.status !== "disabled" && !authBlocked(c, now) && labelHash(c.auth_index))
    .sort((a,b) => ranks.get(a.id)! - ranks.get(b.id)!);
  const limits = (["weekly", "fable"] as const).map(id => {
    const series = enabled.map(c => {
      const account = labelHash(c.auth_index);
      const samples = rows.filter(r => r.credential === account && r.meter === id)
        .map(r => ({ at: Number(r.at), left: 100 - Number(r.u) * 100, reset: toMs(r.reset) }));
      const q = id === "weekly" ? source.quota(c.quota, "7d") : source.quota(c.model_quotas?.[source.model], "7d_oi");
      if (q.utilization !== null && q.observed_at)
        samples.push({ at: Date.parse(q.observed_at), left: 100 - q.utilization * 100, reset: toMs(q.reset) });
      const cool = Math.max(0, ...(c.cooldowns ?? []).filter(x => x.scope === "credential").map(x =>
        Math.max(Date.parse(x.retry_at ?? "") || 0, now + (x.remaining_seconds ?? 0) * 1000)));
      return { account, rows: samples, cool };
    });
    return limit(id, id === "weekly" ? "All models" : "Fable", series, now, mode);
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
    const short = samples(key + "-5h").at(-1);
    return limit(id, id === "gemini" ? "Gemini" : "Claude and GPT",
      [{ account: "antigravity", rows: samples(key + "-weekly") }], now, undefined,
      short && { ...short, share: id === "gemini" ? 26 : 50 });
  });
  return [single("codex", "Codex", joined), single("grok", "Grok Build", samples("cursor")),
    { provider: "antigravity", name: "Antigravity", accounts: 1, limits }];
}

export function limitsAnswer(store: Store, source: Source) {
  const weekly = reader<ClaudeRow>(store, claudeLiveSQL);
  const other = reader<VendorRow>(store, vendorLiveSQL);
  const levels = reader<Level>(store, sessionsSQL);
  async function build() {
    const at = Date.now(), signal = AbortSignal.timeout(10_000);
    const deadline = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    const safe = <T>(p: Promise<T>) => Promise.race([p, deadline]).catch(() => null);
    const [accounts, rows, vendor, sessions] = await Promise.all([
      safe(Promise.resolve().then(() => source.observations())), safe(weekly(at, signal)),
      safe(other(at, signal)), safe(levels(at, signal))
    ]);
    if (!rows && !vendor && !sessions && last) throw Error("Limits unavailable");
    const card = claude(source, rows ? accounts ?? [] : [], rows ?? [], at);
    return { at, cards: [card, ...vendors(vendor ?? [], sessions ?? [], at)] };
  }
  type Answer = Awaited<ReturnType<typeof build>>;
  let last: Answer | undefined, pending: Promise<Answer> | undefined;
  return async (force = false) => {
    if (!last || force || Date.now() - last.at >= 20_000) {
      pending ??= build().then(answer => last = answer).catch(error => {
        if (last) return last;
        throw error;
      }).finally(() => { pending = undefined; });
    }
    return last ?? pending!;
  };
}
