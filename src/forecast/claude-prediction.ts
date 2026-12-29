import { dispatchPool, type DispatchAccount } from '../lib/pool-dispatch';

const HOUR = 3_600_000;
export const CLAUDE_LOOKBACK = 24;
type Reading = { at: number; pct: number; reset: number | null };
type Account = Omit<DispatchAccount, 'used'> & {
  used: number | null;
  rank: number | undefined;
  observed: number;
  measured: boolean;
  /** A refusal can set used to 100 for dispatch while the meter still reads lower. */
  measuredPct?: number;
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

type Metered = { rows: Reading[]; rate: number | null };
/** Points all accounts used per hour of the time in which their readings show use. Time nobody read is left out.
 * An account that stood still says nothing about the others: a flat stretch before its first or after its last rise
 * counts for at most the time it took per point, and a flat step of over 15 minutes for nothing.
 * When only `still` moved, or no account did, this is the own pace of `still`. */
function sharedPace(accounts: Metered[], still: Metered | undefined, now: number, hours: number) {
  // Each run holds its first and last reading, and the rises between: from the reading before the first to the last.
  const runs: (Reading & { a: Metered; high: number; last: number; from: number; to: number })[] = [];
  for (const a of accounts) {
    let c: typeof runs[number] | undefined;
    for (const r of a.rows.filter(r => r.at >= now - hours * HOUR).sort((x, y) => x.at - y.at)) {
      // A one-point dip is overlapping requests, not a refill.
      const same = c?.reset === r.reset && r.pct > c.high - 2, high = same ? c!.high : r.pct;
      if (!same || r.pct <= high && r.at - c!.last > HOUR / 4)
        runs.push(c = { ...r, a, pct: high, high, last: r.at, from: 0, to: 0 });
      if (r.pct > high) Object.assign(c!, { from: c!.from || c!.last, to: r.at, high: r.pct });
      c!.last = r.at;
    }
  }
  const rose = runs.filter(c => c.to);
  if (rose.every(c => c.a === still)) return still?.rate ?? null;
  let used = 0, time = 0, end = 0;
  for (const c of rose) {
    const points = c.high - c.pct, each = (c.to - c.from) / points;
    used += points;
    c.from = Math.max(c.at, c.from - each);
    c.to = Math.min(c.last, c.to + each);
  }
  for (const c of rose.sort((x, y) => x.from - y.from)) {
    time += Math.max(0, c.to - Math.max(c.from, end));
    end = Math.max(end, c.to);
  }
  return time >= HOUR / 4 ? used * HOUR / time : null;
}

/** Canonical weekly exhaustion estimate. Only confirmed fill-first routes pool demand. */
export function predictClaude(accounts: Account[], routing: { mode?: string; applied?: string } | undefined, now: number) {
  const routed = routing?.mode === 'off' && routing.applied === 'OFF' && accounts.length > 0
    && accounts.every(a => Number.isSafeInteger(a.rank) && a.rank! >= 0)
    && new Set(accounts.map(a => a.rank)).size === accounts.length;
  const until = now + 168 * HOUR;
  const estimates = accounts.map(a => {
    const current = a.measured && a.used !== null && a.reset !== null
      ? { at: a.observed, pct: a.measuredPct ?? a.used, reset: a.reset } : null;
    const hourly = current && measuredPace(a.rows, current, now, 1);
    const rate = hourly ?? (current && measuredPace(a.rows, current, now, CLAUDE_LOOKBACK));
    return { ...a, hourly, rate, rows: current ? [...a.rows, current].filter(r => r.at <= current.at) : [] };
  });
  const enabled = estimates.filter(a => a.enabled).sort((a, b) => a.rank! - b.rank!);
  const serving = enabled.find(a => a.used! < 100 && (a.cool ?? 0) <= now) ?? enabled.find(a => a.used! < 100);
  // Disabled accounts count too: the stream may just have left one. A pool that stood still is read from the serving
  // account, because zero on a waiting route alone cannot establish that pool demand is zero.
  const shared = (hours: number) => sharedPace(estimates, serving ?? enabled.find(a => a.rate !== null), now, hours);
  const hour = shared(1);
  // An hour too thin for the serving account's own pace may miss its use, so there the day can raise the demand.
  const demand = hour !== null && serving?.hourly !== null ? hour : [shared(CLAUDE_LOOKBACK), serving?.rate]
    .reduce<number | null>((most, pace) => pace == null ? most : Math.max(most ?? 0, pace), hour);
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
