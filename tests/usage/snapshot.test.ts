import { expect, test } from 'bun:test';
import fixture from '../fixtures/steer/credentials-live-redacted.json';
import { currentReadings } from '../../src/fable/current-readings';
import { enrich } from '../../src/usage/projection';
import { routingEnvelope } from '../../src/usage/recovery-transfer';
import { snapshot, staleSnapshot } from '../../src/usage/snapshot';
const now = Date.parse('2026-10-28T09:00:00Z');
test('fixture produces only safe exact account fields', () => {
  const result = snapshot(fixture, now);
  expect(result.generated_at).toBe('2026-10-28T09:00:00.000Z');
  expect(result.accounts).toHaveLength(2);
  expect(result.accounts[0]).toEqual({ label: expect.stringMatching(/^[a-f0-9]{16}$/), active: true, five_hour: { used_pct: 64, resets_at: '2026-10-28T12:50:00.000Z' }, weekly: { used_pct: 10, resets_at: '2026-10-30T19:00:00.000Z' }, status: 'allowed', priority: 0, disabled: false });
  expect(JSON.stringify(result)).not.toMatch(/@|sk-|Bearer/);
});
test('priority wins, blocked credentials cannot be active, ties follow rank', () => {
  const files = fixture.files.map((c, i) => ({ ...c, priority: i ? 100 : 50 }));
  expect(snapshot({files}, now).accounts.map(c => c.active)).toEqual([false, true]);
  files[1].disabled = true;
  expect(snapshot({files}, now).accounts.map(c => c.active)).toEqual([true, false]);
});
function account(id: string, priority: number, resetHours: number) {
  return { id, provider: 'claude', account_type: 'oauth', priority,
    quota: { observed_at: new Date(now).toISOString(), signals: {
      'anthropic-ratelimit-unified-7d-utilization': '0.3',
      'anthropic-ratelimit-unified-7d-reset': String(now / 1000 + resetHours * 3600),
    } } };
}
const fb21 = account('fb21', 100, 1), dc7e = account('dc7e', 50, 2);
const ordinary = ['claude-opus-4-6', 'claude-sonnet-4-6'];
const active = (...files: unknown[]) => snapshot({files}, now).accounts.map(c => c.active);

const fableCooldown = {scope:'model', model_key:'claude-fable-5', reason:'quota', remaining_seconds:60};
test('a Fable-only cooldown leaves the ordinary winner allowed and active', () => {
  const files = [{...fb21, status:'active', unavailable:false, cooldowns:[fableCooldown]}, dc7e];
  expect(snapshot({files}, now).accounts.map(c => [c.status, c.active])).toEqual([
    ['allowed', true], ['allowed', false],
  ]);
});
for (const reason of ['model_not_supported', 'not_found', 'transient_error', 'transient_rate_limit']) {
  test(`only a model-scoped Fable ${reason} leaves ordinary requests allowed even at 99%`, () => {
    const signals = {...fb21.quota.signals, 'anthropic-ratelimit-unified-7d-utilization':'0.99'};
    const file = {...fb21, quota:{...fb21.quota, signals}};
    const cd = {...fableCooldown, reason};
    expect(snapshot({files:[{...file, cooldowns:[cd]}, dc7e]}, now).accounts[0])
      .toMatchObject({status:'allowed', active:true});
    for (const other of [{...cd, scope:'credential'}, {...cd, model_key:ordinary[0]}]) {
      expect(snapshot({files:[{...file, cooldowns:[cd, other]}, dc7e]}, now).accounts[0])
        .toMatchObject({status:'rejected', active:false});
    }
  });
}
test('only an unknown model-scoped Fable HTTP 529 leaves ordinary requests allowed', () => {
  const overload = {...fableCooldown, reason:'unknown', http_status:529};
  const account = (cd: typeof overload) => snapshot({files:[{...fb21, cooldowns:[cd]}, dc7e]}, now).accounts[0];
  expect(account(overload)).toMatchObject({status:'allowed', active:true});
  for (const cd of [
    {...overload, scope:'credential'}, {...overload, model_key:ordinary[0]},
    {...overload, http_status:400}, {...overload, http_status:530}, {...overload, reason:'cloudflare_challenge'},
  ]) expect(account(cd)).toMatchObject({status:'rejected', active:false});
});
for (const reason of ['invalid_grant', 'unauthorized', 'payment_required', 'credential_quota', 'cloudflare_challenge', 'unknown', undefined]) {
  test(`Fable cooldown with reason ${reason} rejects the account`, () => {
    const files = [{...fb21, cooldowns:[{...fableCooldown, reason}]}, dc7e];
    expect(snapshot({files}, now).accounts[0]).toMatchObject({status:'rejected', active:false});
  });
}
for (const window of ['5h', '7d']) {
  test(`a Fable quota cooldown blocks at 99% until the shared ${window} reset`, () => {
    const prefix = 'anthropic-ratelimit-unified-' + window;
    const signals = {...fb21.quota.signals, [prefix+'-utilization']:'0.99', [prefix+'-reset']:String(now/1000+30)};
    const file = {...fb21, quota:{...fb21.quota, signals}};
    const files = [{...file, cooldowns:[fableCooldown]}, dc7e];
    const below = {...file, quota:{...file.quota, signals:{...signals, [prefix+'-utilization']:'0.98'}}};
    expect(active({...below, cooldowns:[fableCooldown]}, dc7e)).toEqual([true, false]);
    expect(active(file, dc7e)).toEqual([true, false]);
    expect(snapshot({files}, now).accounts[0]).toMatchObject({status:'rejected', active:false});
    expect(snapshot({files}, now+30_000).accounts[0]).toMatchObject({status:'allowed', active:true});
    const transient = {...fableCooldown, reason:'transient_error'};
    for (const cooldowns of [[fableCooldown, transient], [transient, fableCooldown]]) {
      expect(snapshot({files:[{...file, cooldowns}, dc7e]}, now).accounts[0])
        .toMatchObject({status:'rejected', active:false});
    }
  });
}
const unified = 'anthropic-ratelimit-unified-';
const representativeWeek = {
  [unified+'5h-utilization']:'0.2', [unified+'5h-reset']:String(now/1000+120),
  [unified+'representative-claim']:'seven_day', [unified+'utilization']:'0.99',
};
for (const claim of ['seven_day', '7d']) {
  test(`representative weekly ${claim} keeps a Fable quota cooldown until reset in the writer`, () => {
    const signals = {...representativeWeek, [unified+'representative-claim']:claim, [unified+'reset']:String(now/1000+30)};
    const top = {...fb21, quota:{...fb21.quota, signals}, cooldowns:[fableCooldown]};
    const files = [top, dc7e].map(c => currentReadings(undefined, c, now).shown);
    expect(files[0]!.quota?.signals).toEqual(signals);
    const choices = (at: number) => enrich({files}, [], at).accounts.map(c => [c.status, c.active]);
    expect(choices(now)).toEqual([['rejected', false], ['allowed', true]]);
    expect(choices(now+30_000)).toEqual([['allowed', true], ['allowed', false]]);
  });
}
test('representative weekly evidence needs a live shared meter and yields to a direct reading', () => {
  const live = {...representativeWeek, [unified+'reset']:String(now/1000+30)};
  const below = {...live, [unified+'utilization']:'0.98'};
  const pick = (signals: Record<string,string>, cooldown = fableCooldown) =>
    active({...fb21, quota:{...fb21.quota, signals}, cooldowns:[cooldown]}, dc7e);
  expect(pick(below)).toEqual([true, false]);
  expect(pick(representativeWeek)).toEqual([true, false]);
  expect(pick({...live, [unified+'reset']:String(now/1000-1)})).toEqual([true, false]);
  expect(pick({...live, [unified+'representative-claim']:'seven_day_oi'})).toEqual([true, false]);
  expect(pick({...live, ...fb21.quota.signals})).toEqual([true, false]);
  const direct = {...below, ...fb21.quota.signals, [unified+'7d-utilization']:'0.99'};
  expect(active({...fb21, quota:{signals:direct}, cooldowns:[fableCooldown]}, dc7e)).toEqual([false, true]);
  expect(pick(live, {...fableCooldown, reason:'transient_error'})).toEqual([true, false]);
  expect(pick(below, {...fableCooldown, model_key:ordinary[0]!})).toEqual([false, true]);
  expect(active({...fb21, quota:{signals:live}, cooldowns:[fableCooldown]}, dc7e)).toEqual([true, false]);
  expect(active({...fb21, quota:{...fb21.quota, signals:live}}, dc7e)).toEqual([true, false]);
});
for (const [name, block] of Object.entries({
  'credential scope': {cooldowns:[{...fableCooldown, scope:'credential'}]},
  'missing scope': {cooldowns:[{...fableCooldown, scope:undefined}]},
  'ordinary model alongside Fable': {cooldowns:[fableCooldown, {...fableCooldown, model_key:ordinary[0]}]},
  'missing model key': {cooldowns:[{...fableCooldown, model_key:undefined}]},
  'account error alongside Fable': {status:'error', cooldowns:[fableCooldown]},
})) {
  test(name + ' still rejects the account', () => {
    const files = [{...fb21, ...block}, dc7e];
    expect(snapshot({files}, now).accounts.map(c => [c.status, c.active])).toEqual([
      ['rejected', false], ['allowed', true],
    ]);
  });
}

const reset = Date.parse('2026-12-25T21:00:00Z');
function refusal(window: string, at?: number) {
  const prefix = 'anthropic-ratelimit-unified-' + window + '-';
  return { [prefix+'status']: 'rejected', ...(at === undefined ? {} : {[prefix+'reset']: String(at / 1000)}) };
}
const full = { ...fb21, quota: { observed_at: '2026-12-25T11:00:00Z', signals: {
  ...refusal('7d', reset), 'anthropic-ratelimit-unified-7d-utilization': '1',
} } };
test('an idle account can win again after its rejected week resets', () => {
  const later = Date.parse('2026-12-26T00:15:00Z');
  const files = [full, {...dc7e, quota:null}];
  expect(snapshot({files}, later).accounts[0]).toMatchObject({
    status:'allowed', active:true, weekly:{used_pct:0, resets_at:null, rolled_over:true},
  });
  expect(enrich({files}, [], later).accounts[0]).toMatchObject({status:'stale', last_status:'allowed', active:false});
});
for (const [name, field] of [['5h','five_hour'], ['7d','weekly']] as const) {
  test(name + ' refusal ends exactly at its own reset', () => {
    const files = [{...full, quota:{signals:refusal(name, reset)}}];
    expect(snapshot({files}, reset-1).accounts[0]).toMatchObject({status:'rejected', active:false});
    expect(snapshot({files}, reset).accounts[0]).toMatchObject({
      status:'allowed', active:true, [field]:{used_pct:0, rolled_over:true},
    });
  });
  test(name + ' refusal with a future or missing reset survives the other reset', () => {
    for (const at of [undefined, reset+1000]) {
      const signals = {...refusal(name === '5h' ? '7d' : '5h', reset), ...refusal(name, at)};
      expect(snapshot({files:[{...full, quota:{signals}}]}, reset).accounts[0]).toMatchObject({status:'rejected', active:false});
    }
  });
}
test('a weekly reset cannot clear credential blocks', () => {
  for (const block of [{status:'error'}, {status:'rejected'}, {disabled:true}, {status:'disabled'},
    {unavailable:true}, {cooldowns:[{remaining_seconds:1}]}, {next_retry_after:new Date(reset+1000).toISOString()}]) {
    expect(snapshot({files:[{...full, ...block}]}, reset).accounts[0]).toMatchObject({status:'rejected', active:false});
  }
});
test('a refused renewal leaves a serving account active', () => {
  const files = [{...fb21, status:'active', requires_sign_in:true, quota:{
    ...fb21.quota, signals:{...fb21.quota.signals, 'anthropic-ratelimit-unified-7d-status':'allowed'},
  }}];
  expect(snapshot({files}, now).accounts[0]).toMatchObject({status:'allowed', active:true});
});

test('unset priorities follow Auth.ID byte order even when the other account resets first', () => {
  const files = [{...account('a', 0, 1), priority: null}, {...account('Z', 0, 2), priority: null}];
  const routing = routingEnvelope({mode: 'off', applied: 'OFF'}, files);
  const accounts = enrich({files, routing}, [], now).accounts;
  expect(accounts.map(c => routing.ranks[c.label])).toEqual([1, 0]);
  expect(accounts.map(c => c.active)).toEqual([false, true]);
});
test('equal resets and priorities use byte order, independent of locale', () => {
  expect(active(account('a', 50, 1), account('Z', 50, 1))).toEqual([false, true]);
});
test('exclusions ignore blanks and match trimmed Fable patterns regardless of case', () => {
  const excluded_models = ['', '  ', ' Claude-Fable-*\t'];
  expect(active({...fb21, excluded_models}, dc7e)).toEqual([true, false]);
  expect(active({...fb21, excluded_models: [...excluded_models, ' Claude-Opus-* ']}, dc7e)).toEqual([false, true]);
});
test('old partition skips the higher priority account reserved for Fable', () => {
  expect(active({...fb21, excluded_models: ordinary}, dc7e)).toEqual([false, true]);
  expect(active({...fb21, excluded_models: ['claude-fable-*', ordinary[0]]}, dc7e)).toEqual([false, true]);
});
test('reset-first priorities apply with no exclusions or only Fable exclusions', () => {
  expect(active(dc7e, fb21)).toEqual([false, true]);
  expect(active(dc7e, {...fb21, excluded_models: ['claude-fable-*', 'claude-fable-5-2']})).toEqual([false, true]);
});
test('confirmed OFF keeps the higher priority active even when another account resets first', () => {
  const files = [account('A', 50, 1), account('B', 100, 2)];
  const routing = routingEnvelope({mode: 'off', applied: 'OFF'}, files);
  expect(enrich({files, routing}, [], now).accounts.map(c => c.active)).toEqual([false, true]);
});
test('missing weekly history and controller thresholds cannot be re-derived from the snapshot', () => {
  expect(active({...fb21, quota: null}, dc7e)).toEqual([true, false]);
  const nearLimit = account('A', 50, 1);
  nearLimit.quota.signals['anthropic-ratelimit-unified-7d-utilization'] = '0.91';
  expect(active(nearLimit, account('B', 100, 48))).toEqual([false, true]);
});
test('when all candidates exclude ordinary models, fall back to one non-rejected priority winner', () => {
  const high = {...fb21, excluded_models: ordinary}, low = {...dc7e, excluded_models: ordinary};
  expect(active(low, high)).toEqual([false, true]);
  expect(active(low, {...fb21, disabled: true})).toEqual([true, false]);
  expect(active({...low, disabled: true}, {...high, disabled: true})).toEqual([false, false]);
});
test('null and malformed exclusion lists are ignored as a whole', () => {
  for (const excluded_models of [null, [], 'claude-opus-4-6', {}, [null], [...ordinary, 42]]) {
    expect(active({...fb21, excluded_models}, dc7e)).toEqual([true, false]);
  }
});
test('outage keeps accounts and timestamp, discards arbitrary errors', () => {
  const previous = snapshot(fixture, now);
  expect(staleSnapshot(previous)).toEqual({...previous, accounts:previous.accounts.map(a => ({...a, active:false, status:'stale', last_status:a.status, stale:true, observation_age_s:null})), stale:true, last_error:'hub unavailable'});
  expect(() => snapshot({files:[{id:'bad'}]}, now)).toThrow();
});
test('opaque labels and allowlist discard secrets even in credential IDs', () => {
  const result = snapshot({files: [{...fixture.files[0], id:'person@example.com-sk-1234567890', access_token:'arbitrary-secret'}]}, now);
  expect(JSON.stringify(result)).not.toMatch(/@|sk-|Bearer|arbitrary-secret/);
});
test('unknown windows stay null and empty fleet has no active account', () => {
  const result = snapshot({files:[{id:'unknown',provider:'claude',account_type:'oauth'}]},now);
  expect(result.accounts[0]?.five_hour).toEqual({used_pct:null,resets_at:null});
  expect(result.accounts[0]?.status).toBe('unknown');
  expect(snapshot({files:[]},now).accounts).toEqual([]);
});

test('labels share hub credential identity with steer and drain', async()=>{
 const {labelHash}=await import('../../src/lib/hash');
 const c={...fixture.files[0]!,id:'synthetic@example.invalid',auth_index:'hub-id'};
 expect(snapshot({files:[c]},now).accounts[0]!.label).toBe(labelHash(c.auth_index));
 const {auth_index, ...withoutIndex} = c;
 expect(snapshot({files:[withoutIndex]},now).accounts[0]!.label).toBe(labelHash(c.id));
});

for (const present of ['5h','7d']) test(`only ${present} signals mark the other window absent and survive stale validation`, () => {
  const data = snapshot({files:[{id:'one-window',provider:'claude',account_type:'oauth',quota:{signals:{
    [`Anthropic-Ratelimit-Unified-${present}-Utilization`]:'0.12',
  }}}]},now);
  expect(data.accounts[0]![present === '5h' ? 'weekly' : 'five_hour']).toEqual({used_pct:null,resets_at:null,absent:true});
  expect(staleSnapshot(data, now).accounts).toEqual(data.accounts.map(a => ({...a, active:false, status:'stale', last_status:a.status, stale:true, observation_age_s:null})));
});
test('partial present signals stay unknown rather than absent', () => {
  const data = snapshot({files:[{id:'partial',provider:'claude',account_type:'oauth',quota:{signals:{'anthropic-ratelimit-unified-5h-status':'allowed'}}}]},now);
  expect(data.accounts[0]!.five_hour).toEqual({used_pct:null,resets_at:null});
});
test('a Fable-only refusal keeps the account active for ordinary requests, like the controller', () => {
  const fableRefused = (base: ReturnType<typeof account>) => ({ ...base, quota: { ...base.quota, signals: { ...base.quota.signals,
    'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-representative-claim': 'seven_day_oi',
    'anthropic-ratelimit-unified-7d-status': 'allowed',
    'anthropic-ratelimit-unified-7d_oi-status': 'rejected',
  } } });
  expect(active(fableRefused(fb21), dc7e)).toEqual([true, false]);
  // A real weekly refusal still takes the account out.
  const weeklyRefused = { ...fb21, quota: { ...fb21.quota, signals: { ...fb21.quota.signals,
    'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-representative-claim': 'seven_day',
    'anthropic-ratelimit-unified-7d-status': 'rejected' } } };
  expect(active(weeklyRefused, dc7e)).toEqual([false, true]);
});
