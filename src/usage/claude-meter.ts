/** Shared weekly Claude interpretation. Reading timestamps stay honest when a reset is inferred. */
export type ClaudeReading = { utilization: number | null; reset: number | null; observedAt: number | null; status: string };
/** `reset` is null for a week that has not begun: a usage read showed 0% and no reset time. */
export type RecoveryMeter = { utilization: number; reset: number | null; observedAt: number; source: string };
const WEEK = 7 * 86400000;
export function recoveryMeter(raw: unknown, now: number): RecoveryMeter | null {
  const r = raw as RecoveryMeter | null;
  return r && (r.source === 'usage' || r.source === 'hub') && Number.isFinite(r.utilization) && r.utilization >= 0 && r.utilization <= 1
    && Number.isSafeInteger(r.observedAt) && r.observedAt > 0 && r.observedAt <= now
    && (r.reset === null ? r.source === 'usage' && r.utilization === 0
      : Number.isSafeInteger(r.reset) && r.reset <= 8.64e15 && r.reset > r.observedAt) ? r : null;
}
export function claudeReading(header: ClaudeReading, raw: unknown, now: number) {
  const r = recoveryMeter(raw, now);
  // A week not yet begun only fills a gap. A header the hub still lists speaks for itself.
  const recovered = r && (!Number.isFinite(header.observedAt) || header.observedAt === null ||
    r.reset && (header.utilization === null || r.observedAt > header.observedAt))
    ? r : null;
  const selected = recovered
    ? { utilization:recovered.utilization, reset:recovered.reset, observedAt:recovered.observedAt, status:recovered.utilization >= 1 ? 'rejected' : 'allowed' } : header;
  const valid = selected.utilization !== null && Number.isFinite(selected.utilization) && selected.utilization >= 0 && selected.utilization <= 1
    && selected.observedAt !== null && Number.isFinite(selected.observedAt) && selected.observedAt <= now;
  const inferred = valid && selected.reset !== null && Number.isFinite(selected.reset) && selected.reset > 0 && selected.reset <= now;
  const reset = inferred ? selected.reset! + (Math.floor((now-selected.reset!)/WEEK)+1)*WEEK : selected.reset;
  return {...selected, source:recovered?.source ?? 'header', reset, utilization:inferred ? 0 : selected.utilization,
    status:inferred ? 'allowed' : selected.status, basis:valid ? inferred ? 'inferred' as const : 'measured' as const : null,
    inferred_from:inferred ? reset! - WEEK : null};
}
/** Totals are account percentage points, not weighted capacity. Never-read accounts remain explicit. A disabled account
 * cannot serve, so it never counts; a measured reading past its freshness is named stale (an inferred one is never stale:
 * it rests on the reset, not on the reading's age). */
export function claudeSummary(rows: {left_pct: number | null; next_reset: string | null; disabled?: boolean; basis?: string | null; weekly_observed_at?: string | null}[],
  now: number, staleMs = 300_000, forecast?: {pool_empty_at:string | null; first_empty_at:string | null; pool_demand_pct_per_hour?:number | null}) {
  // Staleness is the WEEKLY reading's own age: an account-wide freshness also counts a newer Fable reading.
  const accounts = rows.map(a => {
    const t = typeof a.weekly_observed_at === 'string' ? Date.parse(a.weekly_observed_at) : NaN;
    return {...a, stale: a.basis === 'measured' && (!Number.isFinite(t) || t > now || now - t > staleMs)};
  });
  const usable = accounts.filter(a => a.disabled !== true);
  const known = usable.filter(a => a.left_pct !== null);
  const soonest_reset = known.map(a => a.next_reset).filter((s):s is string => !!s).sort()[0] ?? null;
  const clockAt = (at: string) => new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Jerusalem',weekday:'short',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(at)) + ' IST';
  const clock = soonest_reset ? clockAt(soonest_reset) : 'unknown';
  const word = (a: typeof accounts[number]) => a.left_pct === null ? 'unknown'
    : `${a.left_pct}%${a.basis === 'inferred' ? ' (inferred)' : a.stale === true ? ' (stale)' : ''}`;
  const disabled = accounts.length - usable.length;
  return {...(forecast ?? {}), left_pct_total:known.length ? Math.round(known.reduce((n,a)=>n+a.left_pct!,0)*10)/10 : null,
    accounts_full:known.filter(a=>a.left_pct===100).length, soonest_reset,
    stale_accounts:known.filter(a=>a.basis !== 'inferred' && a.stale === true).length, disabled_accounts:disabled,
    summary:`Claude: ${usable.map(word).join(' + ') || 'no usable account'} left; next reset ${clock}` +
      (disabled ? `; ${disabled} disabled account${disabled === 1 ? '' : 's'} not counted` : '') +
      (forecast?.pool_demand_pct_per_hour === null ? '; pool demand unknown' : '') +
      (forecast?.pool_empty_at ? `; pool empty ${clockAt(forecast.pool_empty_at)}` : '')};
}
