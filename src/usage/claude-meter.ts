/** Shared weekly Claude interpretation. Reading timestamps stay honest when a reset is inferred. */
export type ClaudeReading = { utilization: number | null; reset: number | null; observedAt: number | null; status: string };
export type RecoveryMeter = { utilization: number; reset: number; observedAt: number; source: string };
const WEEK = 7 * 86400000;
export function recoveryMeter(raw: unknown, now: number): RecoveryMeter | null {
  const r = raw as RecoveryMeter | null;
  return r && (r.source === 'usage' || r.source === 'hub') && Number.isFinite(r.utilization) && r.utilization >= 0 && r.utilization <= 1
    && Number.isSafeInteger(r.reset) && r.reset > 0 && r.reset <= 8.64e15
    && Number.isSafeInteger(r.observedAt) && r.observedAt > 0 && r.observedAt <= now && r.reset > r.observedAt ? r : null;
}
export function claudeReading(header: ClaudeReading, raw: unknown, now: number) {
  const r = recoveryMeter(raw, now);
  const recovered = r && (!Number.isFinite(header.observedAt) || header.observedAt === null || r.observedAt > header.observedAt)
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
/** Totals are account percentage points, not weighted capacity. Never-read accounts remain explicit. */
export function claudeSummary(accounts: {left_pct: number | null; next_reset: string | null}[]) {
  const known = accounts.filter(a => a.left_pct !== null);
  const soonest_reset = known.map(a => a.next_reset).filter((s):s is string => !!s).sort()[0] ?? null;
  const clock = soonest_reset ? new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Jerusalem',weekday:'short',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(soonest_reset)) + ' IST' : 'unknown';
  return {left_pct_total:known.length ? Math.round(known.reduce((n,a)=>n+a.left_pct!,0)*10)/10 : null,
    accounts_full:known.filter(a=>a.left_pct===100).length, soonest_reset,
    summary:`Claude: ${accounts.map(a=>a.left_pct===null?'unknown':`${a.left_pct}%`).join(' + ')} left; next reset ${clock}`};
}
