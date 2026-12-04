import { labelHash } from '../lib/hash';
import { redactDeep } from '../lib/redact';
import { quotaFacts } from '../steer/quota';
import type { Credential } from '../steer/types';

// Five writer cycles (60 s) and twenty drain cycles (15 s); matches dashboard Claude freshness.
export const ACCOUNT_STALE_MS = 300_000;
export const projection = 'linear over last 60 min of hub quota observations';
export function accountFreshness<T extends { status: string; active: boolean; observed_at?: unknown;
  weekly_observed_at?: unknown; fable_observed_at?: unknown; last_status?: unknown }>(account: T, now: number) {
  const times = [account.observed_at, account.weekly_observed_at, account.fable_observed_at]
    .flatMap(v => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? [Date.parse(v)] : []);
  const newest = times.length ? Math.max(...times) : null;
  const observation_age_s = newest === null ? null : Math.max(0, (now - newest) / 1000);
  const stale = newest === null || newest > now || now - newest > ACCOUNT_STALE_MS;
  const last_status = account.status === 'stale' && typeof account.last_status === 'string' ? account.last_status : account.status;
  return {...account, stale, observation_age_s, last_status,
    status: stale ? 'stale' : last_status, active: stale ? false : account.active};
}

function credentials(input: unknown): Credential[] {
  if (!input || typeof input !== 'object' || !('files' in input) || !Array.isArray(input.files)) throw new Error('invalid credentials');
  return input.files.map((c: unknown) => {
    if (!c || typeof c !== 'object' || !('id' in c) || typeof c.id !== 'string' || !('provider' in c) || typeof c.provider !== 'string') throw new Error('invalid credential');
    // Validate the complete structure used by assess before trusting the API boundary.
    for (const key of ['account_type', 'status', 'next_retry_after', 'auth_index'] as const) {
      if (key in c && (c as Record<string, unknown>)[key] !== null && typeof (c as Record<string, unknown>)[key] !== 'string') throw new Error('invalid credential');
    }
    for (const key of ['disabled', 'unavailable'] as const) if (key in c && typeof (c as Record<string, unknown>)[key] !== 'boolean') throw new Error('invalid credential');
    if ('priority' in c && c.priority !== null && (typeof c.priority !== 'number' || !Number.isFinite(c.priority))) throw new Error('invalid priority');
    if ('cooldowns' in c && c.cooldowns !== null && (!Array.isArray(c.cooldowns) || c.cooldowns.some(cd => !cd || typeof cd !== 'object' || (cd.retry_at !== undefined && typeof cd.retry_at !== 'string') || (cd.remaining_seconds !== undefined && typeof cd.remaining_seconds !== 'number')))) throw new Error('invalid cooldowns');
    if ('quota' in c && c.quota !== null) {
      if (typeof c.quota !== 'object') throw new Error('invalid quota');
      if ('signals' in c.quota && (typeof c.quota.signals !== 'object' || c.quota.signals === null || Object.values(c.quota.signals).some(v => typeof v !== 'string'))) throw new Error('invalid signals');
    }
    return c as Credential;
  });
}
const later = (a: number | null, b: number | null) => (a ?? Infinity) - (b ?? Infinity);
const iso = (ms: number | null) => ms === null ? null : new Date(ms).toISOString();

function signals(c: Credential) {
  return Object.fromEntries(Object.entries(c.quota?.signals ?? {}).map(([k,v]) => [k.toLowerCase(),v.trim().toLowerCase()]));
}
function reading(c: Credential, name: string, used: number | null, reset: number | null, now: number, rejected: boolean) {
  const keys = Object.keys(signals(c));
  if (keys.some(k => k.startsWith('anthropic-ratelimit-unified-')) && !keys.some(k => k.startsWith(`anthropic-ratelimit-unified-${name}-`)))
    return { used_pct: null, resets_at: null, absent: true };
  const raw = signals(c)[`anthropic-ratelimit-unified-${name}-reset`];
  const previous = raw ? Number(raw) * 1000 : NaN;
  if (!rejected && Number.isFinite(previous) && previous <= now)
    return { used_pct: 0, resets_at: null, rolled_over: true };
  return { used_pct: used === null ? null : used * 100, resets_at: iso(reset) };
}

export function snapshot(input: unknown, now = Date.now()) {
  const rows = credentials(input).filter(c => c.provider?.toLowerCase() === 'claude' && c.account_type === 'oauth').map(c => {
    const a = quotaFacts(c, now);
    const rejected = a.block !== 0 || c.status === 'rejected' || ['', '5h-', '7d-'].some(w => signals(c)[`anthropic-ratelimit-unified-${w}status`] === 'rejected');
    return { c, a, rejected };
  });
  const winner = rows.filter(r => !r.rejected).sort((x, y) => (y.c.priority ?? 0) - (x.c.priority ?? 0) || later(x.a.reset7dMs, y.a.reset7dMs) || later(x.a.reset5hMs, y.a.reset5hMs) || x.c.id.localeCompare(y.c.id))[0];
  return {
    generated_at: new Date(now).toISOString(), source: 'cliproxy-hub', stale: false,
    accounts: rows.map(r => {
      const five = reading(r.c, '5h', r.a.util5h, r.a.reset5hMs, now, r.rejected);
      const weekly = reading(r.c, '7d', r.a.util7d, r.a.reset7dMs, now, r.rejected);
      return {
        label: labelHash(r.c.auth_index || r.c.id),
        active: r === winner,
        five_hour: five, weekly,
        status: r.rejected ? 'rejected' : [five, weekly].some(w => w.used_pct !== null) ? 'allowed' : 'unknown',
        priority: r.c.priority ?? 0, disabled: r.c.disabled === true || r.c.status === 'disabled',
      };
    }),
  };
}
// Previous files are untrusted input too: validate values and rebuild every level.
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid previous snapshot');
  return value as Record<string, unknown>;
}
function date(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw new Error('invalid snapshot date');
  return value;
}
function window(value: unknown) {
  const v = record(value);
  if (v.used_pct !== null && (typeof v.used_pct !== 'number' || !Number.isFinite(v.used_pct) || v.used_pct < 0 || v.used_pct > 100)) throw new Error('invalid snapshot percentage');
  if (v.absent !== undefined && (v.absent !== true || v.used_pct !== null || v.resets_at !== null || v.rolled_over !== undefined)) throw new Error('invalid absent window');
  if (v.rolled_over !== undefined && (v.rolled_over !== true || v.used_pct !== 0 || v.resets_at !== null)) throw new Error('invalid rollover');
  return { used_pct: v.used_pct, resets_at: date(v.resets_at), ...(v.rolled_over === true ? {rolled_over:true} : {}), ...(v.absent === true ? {absent:true} : {}) };
}
export function staleSnapshot(input: unknown, now = Date.now()) {
  const previous = record(input);
  if (previous.source !== 'cliproxy-hub' || typeof previous.stale !== 'boolean' || !Array.isArray(previous.accounts)
    || ('last_error' in previous && previous.last_error !== 'hub unavailable')) throw new Error('invalid previous snapshot');
  const generated_at = date(previous.generated_at);
  if (generated_at === null && (!previous.stale || previous.accounts.length !== 0)) throw new Error('invalid empty snapshot');
  const accounts = previous.accounts.map(value => {
    const a = record(value);
    if (typeof a.label !== 'string' || !/^[a-f0-9]{16}$/.test(a.label)
      || typeof a.active !== 'boolean' || typeof a.disabled !== 'boolean'
      || typeof a.priority !== 'number' || !Number.isFinite(a.priority)
      || !['allowed', 'rejected', 'unknown', 'stale'].includes(a.status as string)) throw new Error('invalid snapshot account');
    if ('last_status' in a && !['allowed', 'rejected', 'unknown'].includes(a.last_status as string)) throw new Error('invalid last status');
    if (a.status === 'stale' && !('last_status' in a)) throw new Error('missing last status');
    if ('stale' in a && typeof a.stale !== 'boolean') throw new Error('invalid account freshness');
    if ('observation_age_s' in a && a.observation_age_s !== null
      && (typeof a.observation_age_s !== 'number' || !Number.isFinite(a.observation_age_s) || a.observation_age_s < 0)) throw new Error('invalid observation age');
    const extra: Record<string, unknown> = {};
    for (const key of ['weekly_pct','fable_pct','burn_weekly_pct_per_hour','burn_fable_pct_per_hour']) {
      if (!(key in a)) continue;
      const n = a[key];
      if (n !== null && (typeof n !== 'number' || !Number.isFinite(n)
        || (key.endsWith('_pct') && (n < 0 || n > 100)))) throw new Error('invalid projection number');
      extra[key] = n;
    }
    for (const key of ['weekly_resets_at','fable_resets_at','observed_at','weekly_observed_at',
      'fable_observed_at','projected_weekly_empty_at','projected_fable_cap_at']) {
      if (key in a) extra[key] = date(a[key]);
    }
    for (const key of ['weekly_status','fable_status']) {
      if (!(key in a)) continue;
      if (a[key] !== null && !['allowed','allowed_warning','rejected'].includes(a[key] as string))
        throw new Error('invalid projection status');
      extra[key] = a[key];
    }
    return accountFreshness({ ...extra, label: a.label, active: a.active, five_hour: window(a.five_hour), weekly: window(a.weekly), status: a.status as string, last_status: a.last_status, priority: a.priority, disabled: a.disabled }, now);
  });
  if ('projection' in previous && previous.projection !== projection) throw new Error('invalid projection method');
  return { ...('projection' in previous ? {projection} : {}), generated_at, source: 'cliproxy-hub', stale: true, accounts, last_error: 'hub unavailable' };
}
export function serialize(value: unknown): string {
  return JSON.stringify(redactDeep(value)) + '\n';
}
