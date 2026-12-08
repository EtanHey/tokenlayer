import { dispatchPool } from '../lib/pool-dispatch';
import { authBlocked } from '../lib/credential-serving';
import { claudeReading, claudeSummary } from './claude-meter';
import { accountFreshness, snapshot, projection } from './snapshot';
import { labelHash } from '../lib/hash';
const HOUR = 3600000;
export { projection } from './snapshot';
type Sample = { label: string; window: 'weekly' | 'fable'; observed_at: string; pct: number; resets_at: string | null };
const round = (n: number) => Math.round(n * 10) / 10;
export function iso(value: unknown): string | null {
  // Date.toJSON returns null for an invalid date and UTC ISO text for a valid one.
  return typeof value === 'string' ? new Date(value).toJSON() : null;
}
export function parseHistory(body: string): Sample[] {
  return body.split('\n').flatMap(line => {
    try {
      const s = JSON.parse(line);
      if (!/^[a-f0-9]{16}$/.test(s.label) || !['weekly','fable'].includes(s.window)
        || !iso(s.observed_at) || typeof s.pct !== 'number'
        || !(s.pct >= 0 && s.pct <= 100) || (s.resets_at !== null && !iso(s.resets_at))) return [];
      return [{ label:s.label, window:s.window, observed_at:iso(s.observed_at)!, pct:s.pct, resets_at:iso(s.resets_at) }];
    } catch { return []; }
  });
}
function reading(quota: any, name: string) {
  const signals = Object.fromEntries(Object.entries(quota?.signals ?? {}).map(([k,v]) => [k.toLowerCase(),v]));
  const prefix = `anthropic-ratelimit-unified-${name}-`;
  const raw = signals[prefix+'utilization'];
  const fraction = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  const seconds = Number(signals[prefix+'reset']);
  const status = String(signals[prefix+'status']);
  return {
    pct: fraction >= 0 && fraction <= 1 ? round(fraction*100) : null,
    status: ['allowed','allowed_warning','rejected'].includes(status) ? status : null,
    resets_at: seconds > 0 && seconds < 8640000000000
      ? new Date(seconds*1000).toISOString() : null,
    observed_at: iso(quota?.observed_at),
  };
}
export function enrich(input: unknown, previous: Sample[], now = Date.now()) {
  const base = snapshot(input, now);
  let history = previous.filter(s => Date.parse(s.observed_at) >= now-2*HOUR && Date.parse(s.observed_at) <= now);
  const files = (input as {files:any[]}).files;
  const accounts = base.accounts.map(account => {
    const c = files.find(c => labelHash(c.auth_index || c.id) === account.label);
    const recovery = (input as any).recovery_meters?.[account.label];
    function current(value: ReturnType<typeof reading>, raw: unknown) {
      const selected = claudeReading({utilization:value.pct === null ? null : value.pct/100,
        status:value.status ?? 'unknown', reset:value.resets_at ? Date.parse(value.resets_at) : null,
        observedAt:value.observed_at ? Date.parse(value.observed_at) : null}, raw, now);
      return {pct:selected.utilization === null ? null : round(selected.utilization*100), status:selected.status === 'unknown' ? null : selected.status,
        resets_at:selected.reset !== null && Number.isFinite(selected.reset) ? new Date(selected.reset).toISOString() : null,
        observed_at:selected.observedAt !== null && Number.isFinite(selected.observedAt) ? new Date(selected.observedAt).toISOString() : null, basis:selected.basis};
    }
    const weekly = current(reading(c.quota,'7d'), recovery?.weekly);
    const fable = current(reading(c.model_quotas?.['claude-fable-5-2'],'7d_oi'), recovery?.fable);
    function estimate(window: 'weekly' | 'fable', value: ReturnType<typeof reading>) {
      if ((value as typeof weekly).basis === 'inferred') return {burn:null,end:null};
      if (value.pct !== null && value.observed_at && Date.parse(value.observed_at) <= now
        && Date.parse(value.observed_at) >= now-2*HOUR
        && !history.some(s => s.label === account.label && s.window === window && s.observed_at === value.observed_at)) {
        history.push({label:account.label, window, observed_at:value.observed_at, pct:value.pct, resets_at:value.resets_at});
      }
      const samples = history.filter(s => s.label === account.label && s.window === window
        && Date.parse(s.observed_at) >= now-HOUR).sort((a,b) => Date.parse(a.observed_at)-Date.parse(b.observed_at));
      // Start again after a reset or a utilization decrease; never span quota cycles.
      let start = 0;
      for (let i=1;i<samples.length;i++) {
        if (samples[i]!.resets_at !== samples[i-1]!.resets_at || samples[i]!.pct < samples[i-1]!.pct) start=i;
      }
      const first = samples[start], last = samples.at(-1);
      const span = first && last ? Date.parse(last.observed_at)-Date.parse(first.observed_at) : 0;
      const burn = span >= 15*60000 ? (last!.pct-first!.pct)/(span/HOUR) : null;
      const end = burn !== null && burn > 0 && value.pct !== null && value.observed_at === last?.observed_at
        ? Date.parse(last.observed_at)+(100-value.pct)/burn*HOUR : NaN;
      return {burn:burn === null ? null : round(burn), end:Number.isFinite(end) && end <= 8640000000000000
        ? new Date(end).toISOString() : null};
    }
    const w = estimate('weekly',weekly), f = estimate('fable',fable);
    return accountFreshness({...account,
      left_pct:weekly.basis === null || weekly.pct === null ? null : round(100-weekly.pct), basis:weekly.basis, next_reset:weekly.resets_at,
      fable_left_pct:fable.basis === null || fable.pct === null ? null : round(100-fable.pct), fable_basis:fable.basis,
      weekly_pct:weekly.pct, weekly_status:weekly.status, weekly_resets_at:weekly.resets_at,
      fable_pct:fable.pct, fable_status:fable.status, fable_resets_at:fable.resets_at,
      observed_at:weekly.observed_at, weekly_observed_at:weekly.observed_at, fable_observed_at:fable.observed_at,
      burn_weekly_pct_per_hour:w.burn, burn_fable_pct_per_hour:f.burn,
      projection_basis:'own-pace' as 'routed' | 'own-pace', projected_weekly_empty_at:w.end, projected_fable_cap_at:f.end}, now);
  });
  const routing = (input as any).routing;
  let pool_empty_at: string | null = null;
  let pool_demand_pct_per_hour: number | null | undefined;
  const ranked = accounts.map(a => ({a, rank:routing?.ranks?.[a.label]}));
  // Rank completeness is required: a missing route must not silently become the last route.
  const fillFirst = routing?.mode === 'off' && routing?.applied === 'OFF' && ranked.length > 0
    && ranked.every(({rank}) => Number.isSafeInteger(rank) && rank >= 0)
    && new Set(ranked.map(r=>r.rank)).size === ranked.length;
  if (fillFirst) {
    const states = ranked.sort((a,b)=>a.rank-b.rank).map(({a}) => {
      const c = files.find(c=>labelHash(c.auth_index || c.id) === a.label);
      const cool = Math.max(0, ...(c.cooldowns ?? []).filter((x:any)=>x.scope === 'credential').map((x:any)=>
        Math.max(Date.parse(x.retry_at ?? '') || 0, now+(x.remaining_seconds ?? 0)*1000)));
      return {id:a.label, used:a.weekly_pct!, reset:a.weekly_resets_at ? Date.parse(a.weekly_resets_at) : null,
        enabled:!a.disabled && !authBlocked(c,now), cool};
    });
    const serving = states.find(s=>s.enabled && s.used < 100 && !((s.cool ?? 0)>now))
      || states.find(s=>s.enabled && s.used < 100);
    const known = accounts.filter(a=>a.burn_weekly_pct_per_hour !== null && a.burn_weekly_pct_per_hour >= 0);
    const demand = known.length && (!serving || accounts.find(a=>a.label===serving.id)!.burn_weekly_pct_per_hour !== null)
      ? known.reduce((n,a)=>n+a.burn_weekly_pct_per_hour!,0) : null;
    pool_demand_pct_per_hour = demand;
    // Match the dashboard's 7-day recent-pace horizon. Missing capacity means no routed answer.
    const routed = accounts.every(a=>a.weekly_pct !== null && a.basis !== null)
      ? dispatchPool(states,demand,now,now+168*HOUR) : null;
    for (const a of accounts) {
      a.projection_basis = 'routed';
      const empty = routed?.routes[a.label]?.pts.find(p=>p.v >= 100);
      a.projected_weekly_empty_at = states.find(s=>s.id === a.label)?.enabled && empty ? new Date(empty.t).toISOString() : null;
    }
    // Capacity is unavailable now even if an unknown pace prevents a forecast. Temporary cooling is not exhaustion.
    pool_empty_at = states.every(s=>!s.enabled || s.used >= 100) ? new Date(now).toISOString()
      : routed?.emptyAt !== null && routed?.emptyAt !== undefined ? new Date(routed.emptyAt).toISOString() : null;
  }
  const times = accounts.filter(a=>!a.disabled).map(a=>a.projected_weekly_empty_at).filter((v):v is string=>v !== null).sort();
  const first_empty_at = times[0] ?? null;
  return {...base, projection, accounts, claude:claudeSummary(accounts, now, undefined, {pool_empty_at,first_empty_at,...(pool_demand_pct_per_hour !== undefined ? {pool_demand_pct_per_hour} : {})}), history};
}
