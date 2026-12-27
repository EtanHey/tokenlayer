import { expect, test } from 'bun:test';
import { migrate } from '../../src/fable/baseline';
import { fakeHub, state } from './fixtures';

test('restart preserves persisted partition intent', async () => {
  const s = state();
  Object.assign(s, {mode: 'partition'});
  Object.assign(s.requested, {mode: 'partition'});
  const next = await migrate(s, fakeHub());
  expect(next.mode).toBe('partition');
  expect(next.requested.mode).toBe('partition');
});

import { defaults, plan, allowed, isFable } from '../../src/fable/core';
import { execute } from '../../src/fable/io';
import { executeDrain } from '../../src/fable/drain';
import { models, observed } from './fixtures';
function setup() {
  const s = state(); s.mode = 'partition';
  return {s, hub: fakeHub()};
}

const pair = models.slice(0, 2);
function transitionFixture(first: string, mask: number) {
  const {s, hub} = setup();
  s.lastReloadAttemptAt = Date.now(); // Keep the journal visible.
  for (const c of hub.obs) {
    s.baseline[c.id].models = pair;
    if (first !== 'untimed' && c.id === first)
      c.quota!.signals!['Anthropic-Ratelimit-Unified-7d-Reset'] = String(Date.now()/1000 + 3600);
    if (c.id === first || (first === 'untimed' && c.id === 'a'))
      c.cooldowns = pair.filter((_, i) => mask & (1 << i))
        .map(model_key => ({scope:'model', model_key, remaining_seconds:60}));
  }
  const catalog = hub.catalog;
  hub.catalog = async id => (await catalog(id)).filter(m => pair.includes(m));
  return {s, hub, desired: plan(s, hub.obs).desired};
}

test('every partition plan pair keeps both models registered across each write and failure', async () => {
  // A full handover changes priority: (a, all) equals (b, none), and (b, all) equals (a, none).
  // Untimed A can exclude Opus even when B leads.
  const cases = ['a','b'].flatMap(first => [0,1,2,3].map(mask => ({first, mask})));
  cases.push({first:'untimed', mask:1});
  const plans = cases.map(({first,mask}) => transitionFixture(first,mask).desired);
  expect(new Set(plans.map(p => JSON.stringify(p))).size).toBe(7);
  for (const before of plans) for (const {first,mask} of cases) {
    const {desired} = transitionFixture(first,mask);
    const writes = Object.keys(before).filter(id => JSON.stringify(before[id]) !== JSON.stringify(desired[id])).length;
    for (let fail = 0; fail <= writes; fail++) {
      const {s,hub} = transitionFixture(first,mask);
      for (const c of hub.obs) await hub.patch(c.id,before[c.id]);
      hub.calls.length = 0;
      const counts: number[][] = [];
      const count = async () => {
        const catalogs = await Promise.all(hub.obs.map(c => hub.catalog(c.id)));
        counts.push(pair.map(m => catalogs.filter(ms => ms.includes(m)).length));
      };
      const api = {...hub, patch: async (...args: Parameters<typeof hub.patch>) => {
        if (hub.calls.length + 1 === fail) throw Error('lost write');
        await hub.patch(...args);
        await count();
      }};
      const run = executeDrain(s,api,()=>{});
      if (fail) await expect(run).rejects.toThrow('lost write');
      else await run;
      await count();
      expect(counts.flat()).not.toContain(0);
      expect(hub.calls.length).toBe(fail ? fail-1 : writes);
      expect(s.applied).toBe(fail ? 'DEGRADED' : 'ON');
      if (!fail) for (const c of hub.obs) {
        expect(c.priority).toBe(desired[c.id].priority!);
        expect(await hub.catalog(c.id)).toEqual(allowed(pair,desired[c.id]));
      }
    }
  }
});

test('a peer listing only Fable cannot cover removal of Opus from b', async () => {
  const {s,hub} = transitionFixture('b',2);
  const api = {...hub, catalog: async (id:string) => id === 'a' ? [pair[0]] : hub.catalog(id)};
  await expect(executeDrain(s,api,()=>{})).rejects.toThrow('alternate catalog unconfirmed');
  expect(hub.calls.map(c=>c.id)).not.toContain('b');
});

test('a full handover to a peer listing only Fable fails and leaves both models on b', async () => {
  const {s,hub} = transitionFixture('b',3);
  const api = {...hub, catalog: async (id:string) => id === 'a' ? [pair[0]] : hub.catalog(id)};
  await expect(executeDrain(s,api,()=>{})).rejects.toThrow('catalog or priority mismatch');
  expect(s.applied).not.toBe('ON');
  expect(await hub.catalog('b')).toEqual(pair);
});

for (const fault of ['stale catalog', 'changed identity']) test(`${fault} stops the shrink and retains the release journal`, async () => {
  const {s,hub} = transitionFixture('b',2);
  const previous = transitionFixture('a',2).desired;
  for (const c of hub.obs) await hub.patch(c.id,previous[c.id]);
  hub.calls.length = 0;
  const api = {...hub, catalog: async (id:string) => {
    if (hub.calls.length && id === 'a') {
      if (fault === 'stale catalog') return [pair[0]];
      hub.obs[0].auth_index = 'replacement';
    }
    return hub.catalog(id);
  }};
  await expect(executeDrain(s,api,()=>{})).rejects.toThrow(
    fault === 'stale catalog' ? 'alternate catalog unconfirmed' : 'inventory changed');
  expect(hub.calls.map(c=>c.id)).toEqual(['a']);
  expect(s.reload?.from).toBe('b');
});
const weekCap = (hub: ReturnType<typeof fakeHub>, value: string) => {
  hub.obs[1].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Utilization'] = value;
};

// Fixed cap expectations from main (3545af5). A's cap affects Fable priority,
// B's cap affects non-Fable spill. Neither depends on reset ordering.
for (const split of ['reset-first', 'fable-on-a'] as const) {
  test(`partition matches main's split and cap rules (${split})`, () => {
    const now = Date.now(), prefix = 'Anthropic-Ratelimit-Unified-';
    const variants = (id: string) => {
      const rows = ['unknown', 'active', 'pending', 'refreshing', undefined].map(status => {
        const c = observed(id);
        c.status = status;
        c.quota = null;
        c.model_quotas = {};
        return { c, capped: status !== 'active' };
      });
      for (const [signal, value, capped] of [
        ['5h-Status', 'rejected', false], ['Status', 'rejected', false],
        ['7d-Utilization', '0.95', true], ['7d-Status', 'rejected', true],
      ] as const) {
        const c = observed(id);
        c.quota!.signals![prefix + signal] = value;
        rows.push({ c, capped });
      }
      return rows;
    };
    const s = state();
    s.mode = 'partition';
    s.fableSplit = split;
    if (split === 'fable-on-a') {
      // Supply a known reset even for quota-less rows.
      s.recovery = { b: { index: 'b', checkedAt: now, result: 'checked', meters: {
        weekly: { utilization: 0.2, reset: now + 3600000, observedAt: now, source: 'usage' },
      } } };
    }
    const aCases = variants('a'), bCases = variants('b');
    for (const a of aCases) for (const b of bCases) for (const spill of [false, true]) {
      s.nonFableSpill = spill;
      expect(plan(s, [a.c, b.c], now)).toEqual({
        applied: 'ON', exceptions: {},
        reason: 'partition: Fable prefers A; non-Fable prefers B; unknown quota neutral',
        desired: {
          a: { priority: a.capped ? 50 : 100, excluded_models: spill && b.capped ? null : models.slice(1) },
          b: { priority: a.capped ? 100 : 50, excluded_models: null },
        },
      });
    }
  });
}

test('steady partition reserves A for Fable and never excludes Fable on either account', () => {
  const {s,hub} = setup();
  expect(defaults().nonFableSpill).toBe(true);
  const p=plan(s,hub.obs);
  expect(p.desired.a).toEqual({priority:100,excluded_models:models.filter(m=>!isFable(m))});
  expect(p.desired.b).toEqual({priority:50,excluded_models:null});
});
test('A Fable or weekly cap puts B first and leaves both Fable paths eligible', () => {
  for(const kind of ['7d_oi','7d']) {
    const {s,hub}=setup();
    hub.obs[0].quota!.signals!['Anthropic-Ratelimit-Unified-'+kind+'-Utilization']='1';
    const p=plan(s,hub.obs);
    expect(p.desired.b.priority).toBe(100);
    for(const id of ['a','b']) expect(allowed(models,p.desired[id])).toContain(models[0]);
  }
});
for (const [label, patch] of [
  ['Fable cooldown', { cooldowns: [{ scope: 'model', model_key: models[0], remaining_seconds: 60 }] }],
  ['unavailable', { unavailable: true }],
  ['disabled', { disabled: true }],
] as const) test(`A ${label} puts B first for Fable`, () => {
  const { s, hub } = setup();
  Object.assign(hub.obs[0], patch);
  const p = plan(s, hub.obs);
  expect(p.desired.a.priority).toBe(50);
  expect(p.desired.b.priority).toBe(100);
  expect(allowed(models, p.desired.b)).toContain(models[0]);
});
test('B cap spills only with preference enabled; B cooldown lifts only affected model', () => {
  const {s,hub}=setup(); weekCap(hub,'1');
  expect(plan(s,hub.obs).desired.a.excluded_models).toBeNull();
  s.nonFableSpill=false;
  expect(plan(s,hub.obs).desired.a.excluded_models).toEqual(models.slice(1));
  s.nonFableSpill=true;weekCap(hub,'0.2');
  hub.obs[1].cooldowns=[{scope:'model',model_key:models[1],remaining_seconds:60}];
  expect(plan(s,hub.obs).desired.a.excluded_models).toEqual([models[2]]);
});
test('unknown/stale quota stays neutral; never lifts A restrictions on speculative B exhaustion', () => {
  // The fixture has no 7d reset, so a stale capped reading has no window to estimate: unknown.
  const {s,hub}=setup();weekCap(hub,'1');
  hub.obs[1].quota!.observed_at=new Date(Date.now()-300001).toISOString();
  expect(plan(s,hub.obs).desired.a.excluded_models).toEqual(models.slice(1));
  hub.obs[0].quota=null;hub.obs[0].model_quotas={};
  expect(plan(s,hub.obs).desired.a.priority).toBe(100);
});
test('B back restores exclusions and releases exactly once, despite listing exclusions null', async () => {
  const {s,hub}=setup(); let reloads=0;
  const api={...hub,reloadBindings:async()=>{reloads++}};
  weekCap(hub,'1');
  await execute(s,plan(s,hub.obs),api,'spill',()=>{},()=>{});
  expect(hub.rules.a).toEqual([]);
  weekCap(hub,'0.2');
  await execute(s,plan(s,hub.obs),api,'back',()=>{},()=>{});
  expect(hub.rules.a).toEqual(models.slice(1));expect(reloads).toBe(1);
  await execute(s,plan(s,hub.obs),api,'again',()=>{},()=>{});
  expect(reloads).toBe(1);expect(s.applied).toBe('ON');
});
test('failed readback retains release obligation across restart', async () => {
  const {s,hub}=setup(); let fail=false, reloads=0;
  const api={...hub,patch:async(...args: Parameters<typeof hub.patch>)=>{await hub.patch(...args);fail=true},
    catalog:async(id:string)=>{if(fail)throw Error('readback failed');return hub.catalog(id)},
    reloadBindings:async()=>{reloads++}};
  await expect(execute(s,plan(s,hub.obs),api,'fail',()=>{},()=>{})).rejects.toThrow();
  expect(s.reload?.from).toBe('a');
  const restarted=await migrate(JSON.parse(JSON.stringify(s)),hub);
  await execute(restarted,plan(restarted,hub.obs),{...hub,reloadBindings:api.reloadBindings},'retry',()=>{},()=>{});
  expect(reloads).toBe(1);
});

test('A recovery journals Fable binding release before writes and releases once', async () => {
  const {s,hub}=setup();let reloads=0;
  hub.rules.a=models.slice(1);
  hub.obs[0].priority=100;hub.obs[1].priority=50;
  const api={...hub,reloadBindings:async()=>{reloads++}};
  hub.obs[0].quota!.signals!['Anthropic-Ratelimit-Unified-7d_oi-Utilization']='1';
  await execute(s,plan(s,hub.obs),api,'cap',()=>{},()=>{});
  const before=reloads;let journaled=false;
  hub.obs[0].quota!.signals!['Anthropic-Ratelimit-Unified-7d_oi-Utilization']='0.2';
  await execute(s,plan(s,hub.obs),{...api,patch:async(id,fields)=>{
    expect(s.reload?.from).toBe('b');expect(s.reload?.to).toBe('a');
    journaled=true;await hub.patch(id,fields);
  }},'recover',()=>{},()=>{});
  expect(journaled).toBe(true);expect(reloads).toBe(before+1);
  await execute(s,plan(s,hub.obs),api,'again',()=>{},()=>{});
  expect(reloads).toBe(before+1);expect(s.reload).toBeUndefined();
});

test('partition recovery pending release uses partition reason and survives restart', async () => {
  const {s,hub}=setup();hub.rules.a=models.slice(1);
  hub.obs[0].priority=50;hub.obs[1].priority=100;s.drainTop='b';
  s.lastReloadAttemptAt=Date.now();
  let reloads=0;const api={...hub,reloadBindings:async()=>{reloads++}};
  await execute(s,plan(s,hub.obs),api,'recover',()=>{},()=>{});
  expect(s.reload?.from).toBe('b');
  expect(s.reason).toBe('partition active; affinity refresh pending');
  const restarted=await migrate(JSON.parse(JSON.stringify(s)),hub);
  await execute(restarted,plan(restarted,hub.obs),api,'restart',()=>{},()=>{});
  expect(reloads).toBe(0);expect(restarted.reload?.from).toBe('b');
});

test('partition catalog growth refuses all writes', async () => {
  const {s,hub}=setup();
  await expect(execute(s,plan(s,hub.obs),{...hub,catalog:async(id:string)=>[
    ...await hub.catalog(id),'new-upstream-model']},'drift',()=>{},()=>{})).rejects.toThrow('catalog changed');
  expect(hub.calls).toHaveLength(0);expect(s.applied).toBe('DEGRADED');
});

test('A recovery readback failure keeps durable release across restart', async () => {
  const {s,hub}=setup();hub.rules.a=models.slice(1);
  hub.obs[0].priority=50;hub.obs[1].priority=100;s.drainTop='b';
  let fail=false,reloads=0;let saved=structuredClone(s);
  await expect(execute(s,plan(s,hub.obs),{...hub,
    patch:async(id,fields)=>{await hub.patch(id,fields);fail=true},
    catalog:async(id:string)=>{if(fail)throw Error('readback failed');return hub.catalog(id)},
    reloadBindings:async()=>{reloads++}},'recover',()=>{saved=structuredClone(s)},()=>{})).rejects.toThrow('readback failed');
  expect(saved.reload?.from).toBe('b');expect(saved.applied).toBe('DEGRADED');
  const restarted=await migrate(saved,hub);
  const api={...hub,reloadBindings:async()=>{reloads++}};
  await execute(restarted,plan(restarted,hub.obs),api,'restart',()=>{},()=>{});
  await execute(restarted,plan(restarted,hub.obs),api,'again',()=>{},()=>{});
  expect(reloads).toBe(1);expect(restarted.reload).toBeUndefined();
});

// Live incident behind #279: etanface (B) was rejected for the week with a reset 67 h away. Once its
// last hub reading aged past five minutes, partition read B as "unknown, not capped" and
// excluded Sonnet from A again, so the next Sonnet request went to B and got HTTP 429.
test('a stale hub reading that is rejected with its reset ahead keeps B capped: non-Fable spills to A', () => {
  const {s,hub} = setup();
  const now = Date.now();
  const b = hub.obs[1];
  b.quota = { observed_at: new Date(now - 2 * 3600000).toISOString(), signals: {
    'Anthropic-Ratelimit-Unified-7d-Utilization': '1.0', 'Anthropic-Ratelimit-Unified-7d-Status': 'rejected',
    'Anthropic-Ratelimit-Unified-7d-Reset': String(Math.floor((now + 67 * 3600000) / 1000)) } } as typeof b.quota;
  b.model_quotas = {};
  const p = plan(s, hub.obs, now);
  expect(p.applied).toBe('ON');
  expect(p.desired.a.priority).toBe(100);
  expect(p.desired.b.priority).toBe(50);
  expect(p.desired.a.excluded_models).toBeNull();
  for (const m of models) expect(allowed(models, p.desired.a)).toContain(m);
});
test('after the rejected window resets, B leads and A stays eligible for retries', () => {
  const {s,hub} = setup();
  const now = Date.now();
  const b = hub.obs[1];
  b.quota = { observed_at: new Date(now - 3 * 3600000).toISOString(), signals: {
    'Anthropic-Ratelimit-Unified-7d-Utilization': '1.0', 'Anthropic-Ratelimit-Unified-7d-Status': 'rejected',
    'Anthropic-Ratelimit-Unified-7d-Reset': String(Math.floor((now - 3600000) / 1000)) } } as typeof b.quota;
  b.model_quotas = {};
  const p = plan(s, hub.obs, now);
  expect(p.desired.b).toEqual({priority:100,excluded_models:null});
  expect(p.desired.a).toEqual({priority:50,excluded_models:null});
});
test('a stale reading below the threshold keeps B first and A eligible for retries', () => {
  const {s,hub} = setup();
  const now = Date.now();
  const b = hub.obs[1];
  b.quota = { observed_at: new Date(now - 2 * 3600000).toISOString(), signals: {
    'Anthropic-Ratelimit-Unified-7d-Utilization': '0.4', 'Anthropic-Ratelimit-Unified-7d-Status': 'allowed',
    'Anthropic-Ratelimit-Unified-7d-Reset': String(Math.floor((now + 67 * 3600000) / 1000)) } } as typeof b.quota;
  b.model_quotas = {};
  const p = plan(s, hub.obs, now);
  expect(p.desired.b).toEqual({priority:100,excluded_models:null});
  expect(p.desired.a).toEqual({priority:50,excluded_models:null});
});
