import { CLAUDE_LOOKBACK, measuredPace, predictClaude } from '../forecast/claude-prediction';
import { authBlocked } from '../lib/credential-serving';
import { pairedWeeklyReset } from '../fable/current-readings';
import { claudeReading, claudeSummary, recoveryMeter } from './claude-meter';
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
      const observed_at = iso(s.observed_at), resets_at = iso(s.resets_at);
      if (!/^[a-f0-9]{16}$/.test(s.label) || !['weekly','fable'].includes(s.window) || !observed_at
        || !(typeof s.pct === 'number' && s.pct >= 0 && s.pct <= 100) || (s.resets_at !== null && !resets_at)) return [];
      return [{ label:s.label, window:s.window, observed_at, pct:s.pct, resets_at }];
    } catch { return []; }
  });
}
function reading(quota: any, name: string, recovery: unknown, now: number) {
  const signals = Object.fromEntries(Object.entries(quota?.signals ?? {}).map(([k,v]) => [k.toLowerCase(),v]));
  const prefix = `anthropic-ratelimit-unified-${name}-`;
  const raw = signals[prefix+'utilization'];
  const fraction = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  const seconds = Number(signals[prefix+'reset']);
  const status = String(signals[prefix+'status']);
  const header = {
    utilization: fraction >= 0 && fraction <= 1 ? fraction : null,
    status: ['allowed','allowed_warning','rejected'].includes(status) ? status : 'unknown',
    reset: seconds > 0 && seconds < 8640000000000 ? seconds*1000 : null,
    observedAt: Date.parse(quota?.observed_at),
  };
  // Older transfers can still carry the previous week's meter.
  const m = name === '7d' && header.utilization === null && header.reset ? recoveryMeter(recovery, now) : null;
  let past = null;
  if (m && header.reset && m.observedAt <= header.observedAt) {
    const reset = pairedWeeklyReset(m.reset, header.reset, now);
    if (reset === null || reset !== m.reset) {
      past = m;
      recovery = reset === null ? null : { ...m, reset };
    }
  }
  const selected = claudeReading(header, recovery, now);
  return {past, pct:selected.utilization === null ? null : round(selected.utilization*100),
    status:selected.status === 'unknown' ? null : selected.status,
    reset:selected.reset, at:selected.observedAt ?? NaN, basis:selected.basis};
}
export function enrich(input: unknown, previous: Sample[], now = Date.now()) {
  const base = snapshot(input, now);
  let history = previous.filter(s => Date.parse(s.observed_at) >= now-(s.window === 'weekly' ? CLAUDE_LOOKBACK : 2)*HOUR && Date.parse(s.observed_at) <= now);
  const files = (input as {files:any[]}).files;
  const inputs: Parameters<typeof predictClaude>[0] = [];
  const routing = (input as any).routing;
  const accounts = base.accounts.map(account => {
    const c = files.find(c => labelHash(c.auth_index || c.id) === account.label);
    const recovery = (input as any).recovery_meters?.[account.label];
    const weekly = reading(c.quota,'7d',recovery?.weekly,now);
    const fable = reading(c.model_quotas?.['claude-fable-5-2'],'7d_oi',recovery?.fable,now);
    const timestamp = (value: number | null) => value === null ? null : new Date(value).toJSON();
    const wAt = timestamp(weekly.at), wReset = timestamp(weekly.reset);
    const fAt = timestamp(fable.at), fReset = timestamp(fable.reset);
    function samples(window: 'weekly' | 'fable', value: typeof weekly, observed_at: string | null, resets_at: string | null) {
      const rows = history.filter(s => s.label === account.label && s.window === window);
      const measured = c.measured?.[window] ?? value.past;
      if (measured) observed_at = timestamp(measured.observedAt);
      if ((measured || value.basis === 'measured') && (measured?.observedAt ?? value.at) >= now - (window === 'weekly' ? CLAUDE_LOOKBACK : 2)*HOUR
        && !rows.some(s => s.observed_at === observed_at)) {
        const sample = {label:account.label, window, observed_at:observed_at!,
          pct:measured ? round(measured.utilization * 100) : value.pct!, resets_at:measured ? timestamp(measured.reset) : resets_at};
        history.push(sample);
        rows.push(sample);
      }
      return rows.map(s => ({at:Date.parse(s.observed_at),pct:s.pct,reset:Date.parse(s.resets_at!) || null}));
    }
    const cool = Math.max(0, ...(c.cooldowns ?? []).filter((x:any)=>x.scope === 'credential').map((x:any)=>
      Math.max(Date.parse(x.retry_at ?? '') || 0, now+(x.remaining_seconds ?? 0)*1000)));
    const meter = c.measured?.weekly;
    inputs.push({id:account.label, rank:routing?.ranks?.[account.label], cool,
      used:weekly.basis ? weekly.pct : null, reset:weekly.reset,
      observed:weekly.at, measured:weekly.basis === 'measured',
      measuredPct:weekly.status === 'rejected' && meter?.observedAt === weekly.at ? round(meter.utilization * 100) : undefined,
      enabled:!account.disabled && !authBlocked(c, now), rows:samples('weekly', weekly, wAt, wReset)});
    const fRows = samples('fable', fable, fAt, fReset);
    // A refusal leaves no room. Only the matching meter can tell us how much was used.
    const fMeter = c.measured?.fable;
    const pacePct = fable.status === 'rejected' && fMeter?.observedAt === fable.at ? round(fMeter.utilization * 100) : fable.pct!;
    const fRate = fable.basis === 'measured' ? measuredPace(fRows, {at:fable.at,pct:pacePct,reset:fable.reset}, now, 1) : null;
    const capAt = fRate && fRate > 0 ? fable.at+(100-fable.pct!)/fRate*HOUR : null;
    const fEnd = capAt !== null && fable.reset !== null && fable.reset > now && capAt >= fable.reset
      ? null : timestamp(capAt);
    return accountFreshness({...account,
      left_pct:weekly.basis === null || weekly.pct === null ? null : round(100-weekly.pct), basis:weekly.basis, next_reset:wReset,
      fable_left_pct:fable.basis === null || fable.pct === null ? null : round(100-fable.pct), fable_basis:fable.basis,
      weekly_pct:weekly.pct, weekly_status:weekly.status, weekly_resets_at:wReset,
      fable_pct:fable.pct, fable_status:fable.status, fable_resets_at:fReset,
      observed_at:wAt, weekly_observed_at:wAt, fable_observed_at:fAt,
      burn_fable_pct_per_hour:fRate === null ? null : round(fRate), projected_fable_cap_at:fEnd}, now);
  });
  const {basis, accounts: estimates, pool_empty_at, first_empty_at, pool_demand_pct_per_hour} = predictClaude(inputs, routing, now);
  const projected = accounts.map((a, i) => ({...a, projection_basis:basis,
    burn_weekly_pct_per_hour:estimates[i]!.rate === null ? null : round(estimates[i]!.rate!), projected_weekly_empty_at:estimates[i]!.empty_at}));
  return {...base, projection, accounts:projected, claude:claudeSummary(projected, now, undefined, {
    pool_empty_at, first_empty_at, ...(pool_demand_pct_per_hour === undefined ? {} : {pool_demand_pct_per_hour}),
  }), history};
}
