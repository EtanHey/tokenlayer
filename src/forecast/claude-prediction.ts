import { dispatchPool, type DispatchAccount } from '../lib/pool-dispatch';

const HOUR = 3_600_000;
export const CLAUDE_LOOKBACK = 24;
type Reading = { at: number; pct: number; reset: number | null };
type Account = Omit<DispatchAccount, 'used'> & {
  used: number | null;
  rank: number | undefined;
  observed: number;
  measured: boolean;
  rows: Reading[];
};
const iso = (at: number | null) => at === null ? null : new Date(at).toJSON();

/** Same-cycle pace ending at the reported reading. A duplicate poll adds no evidence. */
export function measuredPace(rows: Reading[], current: Reading, now: number, hours: number) {
  const samples = rows.filter(r => r.at >= now - hours * HOUR && r.at <= current.at)
    .sort((a, b) => a.at - b.at);
  if (current.at >= now - hours * HOUR && !samples.some(r => r.at === current.at)) samples.push(current);
  let start = 0;
  for (let i = 1; i < samples.length; i++) {
    if (samples[i]!.reset !== samples[i - 1]!.reset || samples[i]!.pct < samples[i - 1]!.pct) start = i;
  }
  const first = samples[start], last = samples.at(-1);
  const span = first && last ? last.at - first.at : 0;
  return span >= HOUR / 4 && last?.at === current.at && last.reset === current.reset && last.pct === current.pct
    ? (last.pct - first!.pct) * HOUR / span : null;
}

/** Canonical weekly exhaustion estimate. Only confirmed fill-first routes pool demand. */
export function predictClaude(accounts: Account[], routing: { mode?: string; applied?: string } | undefined, now: number) {
  const routed = routing?.mode === 'off' && routing.applied === 'OFF' && accounts.length > 0
    && accounts.every(a => Number.isSafeInteger(a.rank) && a.rank! >= 0)
    && new Set(accounts.map(a => a.rank)).size === accounts.length;
  const until = now + 168 * HOUR;
  const estimates = accounts.map(a => {
    const current = { at: a.observed, pct: a.used!, reset: a.reset };
    const rate = a.measured && a.used !== null && a.reset !== null
      ? measuredPace(a.rows, current, now, 1) ?? measuredPace(a.rows, current, now, CLAUDE_LOOKBACK) : null;
    return { ...a, rate };
  });
  const enabled = estimates.filter(a => a.enabled).sort((a, b) => a.rank! - b.rank!);
  const serving = enabled.find(a => a.used! < 100 && (a.cool ?? 0) <= now) ?? enabled.find(a => a.used! < 100);
  const total = enabled.reduce((sum, a) => sum + (a.rate ?? 0), 0);
  // Zero on a waiting route alone cannot establish that pool demand is zero.
  const demand = total > 0 || (!serving || serving.rate !== null) && enabled.some(a => a.rate !== null) ? total : null;
  const dispatch = routed && enabled.every(a => a.used !== null)
    ? dispatchPool(enabled as DispatchAccount[], demand, now, until) : null;
  const dated = enabled.every(a => a.reset !== null) ? dispatch : null;
  const results = estimates.map(a => {
    const end = a.rate && a.enabled ? now + (100 - a.used!) * HOUR / a.rate : Infinity;
    return { id: a.id, rate: a.rate, empty_at: iso(routed
      ? dated?.routes[a.id]?.pts.find(p => p.v >= 100)?.t ?? null
      : end <= Math.min(a.reset ?? until, until) ? end : null) };
  });
  const times = results.map(a => a.empty_at).filter(Boolean).sort();
  return {
    basis: routed ? 'routed' as const : 'own-pace' as const,
    dispatch, accounts: results, until,
    pool_empty_at: iso(routed && enabled.every(a => a.used !== null && a.used >= 100)
      ? now : dated?.emptyAt ?? null),
    first_empty_at: times[0] ?? null,
    pool_demand_pct_per_hour: routed ? demand : undefined,
  };
}
