import { claude, compareRoutes } from './recovery-transfer';
import { claudeSummary } from './claude-meter';
import { labelHash } from '../lib/hash';
import { redactDeep } from '../lib/redact';
import { quotaFacts, windowMeasurement } from '../steer/quota';
import { isFable } from '../fable/core';
import type { Cooldown, Credential } from '../steer/types';

// Five writer cycles (60 s) and twenty drain cycles (15 s); matches dashboard Claude freshness.
export const ACCOUNT_STALE_MS = 300_000;
const legacyProjection = 'linear over last 60 min of hub quota observations';
export const projection = 'weekly pace from the last hour, or up to 24h of hub observations';
export function accountFreshness<T extends { status: string; active: boolean; observed_at?: unknown;
  weekly_observed_at?: unknown; fable_observed_at?: unknown; last_status?: unknown }>(account: T, now: number) {
  const times = [account.observed_at, account.weekly_observed_at, account.fable_observed_at]
    .flatMap(v => typeof v === 'string' && finite(Date.parse(v)) ? [Date.parse(v)] : []);
  const newest = times.length ? Math.max(...times) : null;
  const observation_age_s = newest === null ? null : Math.max(0, (now - newest) / 1000);
  const stale = newest === null || newest > now || now - newest > ACCOUNT_STALE_MS;
  const last_status = account.status === 'stale' && typeof account.last_status === 'string' ? account.last_status : account.status;
  return {...account, stale, observation_age_s, last_status,
    status: stale ? 'stale' : last_status, active: stale ? false : account.active};
}

function valid(condition: boolean, field: string): asserts condition {
  if (!condition) throw new Error('invalid ' + field);
}
function finite(value: unknown): value is number {
  return Number.isFinite(value);
}
/** The hub's account list, or an error when any entry has a part of the wrong kind. */
export function credentials(input: unknown): (Credential & { excluded_models?: unknown; ordinary?: unknown; quota_blocked?: unknown })[] {
  const files = (input as {files?:unknown} | null)?.files;
  valid(Array.isArray(files), 'credentials');
  return files.map(c => {
    valid(typeof c === 'object' && typeof c?.id === 'string' && typeof c.provider === 'string', 'credential');
    for (const key of ['account_type', 'status', 'next_retry_after', 'auth_index']) {
      valid(!(key in c) || c[key] === null || typeof c[key] === 'string', 'credential');
    }
    for (const key of ['disabled', 'unavailable']) valid(!(key in c) || typeof c[key] === 'boolean', 'credential');
    valid(!('priority' in c) || c.priority === null || finite(c.priority), 'priority');
    if ('cooldowns' in c && c.cooldowns !== null) {
      valid(Array.isArray(c.cooldowns) && c.cooldowns.every((cd: Cooldown) => cd && typeof cd === 'object' &&
        (cd.retry_at === undefined || typeof cd.retry_at === 'string') &&
        (cd.remaining_seconds === undefined || typeof cd.remaining_seconds === 'number')), 'cooldowns');
    }
    if ('quota' in c && c.quota !== null) {
      valid(typeof c.quota === 'object', 'quota');
      const {signals} = c.quota;
      valid(!('signals' in c.quota) || (signals !== null && typeof signals === 'object' &&
        Object.values(signals).every(v => typeof v === 'string')), 'signals');
    }
    return c as Credential;
  });
}
const knownStatus = (v: unknown) => ['allowed', 'rejected', 'unknown'].includes(v as string);
const iso = (ms: number | null) => ms === null ? null : new Date(ms).toISOString();

const quotaPrefix = 'anthropic-ratelimit-unified-';
function signals(c: Credential) {
  return Object.fromEntries(Object.entries(c.quota?.signals ?? {}).map(([k,v]) => [k.toLowerCase(),v.trim().toLowerCase()]));
}
function reading(fields: Record<string,string>, name: string, used: number | null, reset: number | null, now: number, rejected: boolean) {
  const keys = Object.keys(fields);
  if (keys.some(k => k.startsWith(quotaPrefix)) && !keys.some(k => k.startsWith(`${quotaPrefix}${name}-`)))
    return { used_pct: null, resets_at: null, absent: true };
  const raw = fields[`${quotaPrefix}${name}-reset`];
  const previous = raw ? Number(raw) * 1000 : NaN;
  if (!rejected && finite(previous) && previous <= now)
    return { used_pct: 0, resets_at: null, rolled_over: true };
  return { used_pct: used === null ? null : used * 100, resets_at: iso(reset) };
}

// Ordinary Claude model names never contain "fable", so a pattern is Fable-only exactly when a literal
// piece of it (between wildcards) contains "fable": every name it can match then contains it too. No model
// list to keep in sync; an unknown pattern counts as excluding ordinary models (the conservative side).
const fableOnly = (pattern: string) => pattern.split('*').some(piece => piece.includes('fable'));

export function snapshot(input: unknown, now = Date.now()) {
  const rows = credentials(input).filter(claude).map(c => {
    let a = quotaFacts(c, now);
    if (a.block && c.cooldowns?.length) {
      const cooldowns = c.cooldowns.filter(cd => {
        if (cd.scope !== 'model' || typeof cd.model_key !== 'string' || !isFable(cd.model_key)) return true;
        if (cd.reason === 'quota') {
          // A shared window can stop at 99% just before the refusal. Direct readings take priority.
          if (a.reset5hMs !== null && (a.util5h ?? 0) >= 0.99) return true;
          if (a.util7d !== null) return a.reset7dMs !== null && a.util7d >= 0.99;
          const week = windowMeasurement(c.quota, false, now);
          return week?.reset != null && week.utilization >= 0.99;
        }
        if (cd.reason === 'unknown' && cd.http_status === 529) return false;
        return !['model_not_supported', 'not_found', 'transient_error', 'transient_rate_limit'].includes(cd.reason ?? '');
      });
      if (cooldowns.length !== c.cooldowns.length) a = quotaFacts({...c, cooldowns}, now);
    }
    const fields = signals(c);
    // quotaFacts expires each saved refusal at that window's own reset.
    const rejected = a.block !== 0 || c.status === 'rejected' || c.quota_blocked === true;
    return { c, a, fields, rejected };
  });
  const ranked = rows.filter(r => !r.rejected).sort((x, y) => compareRoutes(x.c, y.c));
  const eligible = ranked.filter(({c}) => {
    if (c.ordinary === false) return false;
    const excluded = c.excluded_models;
    if (!Array.isArray(excluded) || !excluded.every(m => typeof m === 'string')) return true;
    return excluded.every(m => {
      const pattern = m.trim().toLowerCase();
      return !pattern || fableOnly(pattern);
    });
  });
  // An unread catalog (ordinary null) is unknown, not ineligible: the hub still routes to the top account.
  const winner = eligible[0] ?? ranked[0];
  return {
    catalog_incomplete: rows.some(r => typeof r.c.ordinary !== 'boolean'),
    generated_at: new Date(now).toISOString(), source: 'cliproxy-hub', stale: false,
    accounts: rows.map(r => {
      const five = reading(r.fields, '5h', r.a.util5h, r.a.reset5hMs, now, r.rejected);
      const weekly = reading(r.fields, '7d', r.a.util7d, r.a.reset7dMs, now, r.rejected);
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
  valid(!!value && typeof value === 'object' && !Array.isArray(value), 'previous snapshot');
  return value as Record<string, unknown>;
}
function date(value: unknown): string | null {
  if (value === null) return null;
  valid(typeof value === 'string' && finite(Date.parse(value)) && new Date(value).toISOString() === value, 'snapshot date');
  return value;
}
function window(value: unknown) {
  const v = record(value);
  valid(v.used_pct === null || (finite(v.used_pct) && v.used_pct >= 0 && v.used_pct <= 100), 'snapshot percentage');
  valid(v.absent === undefined || (v.absent === true && v.used_pct === null && v.resets_at === null && v.rolled_over === undefined), 'absent window');
  valid(v.rolled_over === undefined || (v.rolled_over === true && v.used_pct === 0 && v.resets_at === null), 'rollover');
  return { used_pct: v.used_pct, resets_at: date(v.resets_at), ...(v.rolled_over ? {rolled_over:true} : {}), ...(v.absent ? {absent:true} : {}) };
}
export const emptySnapshot = {generated_at:null, source:'cliproxy-hub', stale:true, accounts:[], last_error:'hub unavailable'};
export function staleSnapshot(input: unknown, now = Date.now()) {
  const previous = record(input);
  valid(previous.source === 'cliproxy-hub' && typeof previous.stale === 'boolean' && Array.isArray(previous.accounts)
    && (!('last_error' in previous) || previous.last_error === emptySnapshot.last_error), 'previous snapshot');
  const generated_at = date(previous.generated_at);
  valid(generated_at !== null || (previous.stale && previous.accounts.length === 0), 'empty snapshot');
  const accounts = previous.accounts.map(value => {
    const a = record(value);
    valid(typeof a.label === 'string' && /^[a-f0-9]{16}$/.test(a.label)
      && typeof a.active === 'boolean' && typeof a.disabled === 'boolean' && finite(a.priority)
      && (a.status === 'stale' || knownStatus(a.status)), 'snapshot account');
    valid(!('last_status' in a) || knownStatus(a.last_status), 'last status');
    if (a.status === 'stale' && !('last_status' in a)) throw new Error('missing last status');
    valid(!('stale' in a) || typeof a.stale === 'boolean', 'account freshness');
    valid(!('observation_age_s' in a) || a.observation_age_s === null
      || (finite(a.observation_age_s) && a.observation_age_s >= 0), 'observation age');
    const extra: Record<string, unknown> = {};
    for (const key of ['weekly_pct','fable_pct','left_pct','fable_left_pct','burn_weekly_pct_per_hour','burn_fable_pct_per_hour']) {
      if (!(key in a)) continue;
      const n = a[key];
      valid(n === null || (finite(n) && (!key.endsWith('_pct') || (n >= 0 && n <= 100))), 'projection number');
      extra[key] = n;
    }
    for (const key of ['weekly_resets_at','fable_resets_at','observed_at','weekly_observed_at',
      'fable_observed_at','projected_weekly_empty_at','projected_fable_cap_at','next_reset']) {
      if (key in a) extra[key] = date(a[key]);
    }
    if ('projection_basis' in a) {
      valid(a.projection_basis === 'routed' || a.projection_basis === 'own-pace', 'projection basis');
      extra.projection_basis = a.projection_basis;
    }
    for (const key of ['basis','fable_basis']) {
      if (!(key in a)) continue;
      valid(a[key] === null || a[key] === 'measured' || a[key] === 'inferred', 'capacity basis');
      extra[key] = a[key];
    }
    for (const key of ['weekly_status','fable_status']) {
      if (!(key in a)) continue;
      valid(a[key] === null || ['allowed','allowed_warning','rejected'].includes(a[key] as string), 'projection status');
      extra[key] = a[key];
    }
    return accountFreshness({ ...extra, label: a.label, active: a.active, five_hour: window(a.five_hour), weekly: window(a.weekly), status: a.status as string, last_status: a.last_status, priority: a.priority, disabled: a.disabled }, now);
  });
  valid(!('projection' in previous) || previous.projection === projection || previous.projection === legacyProjection, 'projection method');
  const forecast: {pool_empty_at:string | null; first_empty_at:string | null; pool_demand_pct_per_hour?:number | null} = {pool_empty_at:null,first_empty_at:null};
  let hasForecast = false;
  if ('claude' in previous) {
    const c = record(previous.claude);
    for (const key of ['pool_empty_at','first_empty_at'] as const) if (key in c) { forecast[key] = date(c[key]); hasForecast = true; }
    if ('pool_demand_pct_per_hour' in c) {
      const demand = c.pool_demand_pct_per_hour;
      valid(demand === null || (finite(demand) && demand >= 0), 'pool demand');
      forecast.pool_demand_pct_per_hour = demand;
      hasForecast = true;
    }
  }
  return { ...emptySnapshot, generated_at, accounts, catalog_incomplete: previous.catalog_incomplete !== false,
    ...('claude' in previous ? {claude:claudeSummary(accounts.map(a => ({left_pct:null, next_reset:null, ...a})), now, undefined, hasForecast ? forecast : undefined)} : {}),
    ...('projection' in previous ? {projection:previous.projection as string} : {}) };
}
export function serialize(value: unknown): string {
  return JSON.stringify(redactDeep(value)) + '\n';
}
