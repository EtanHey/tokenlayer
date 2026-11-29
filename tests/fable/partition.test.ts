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
import { models } from './fixtures';
function setup() {
  const s = state(); s.mode = 'partition';
  return {s, hub: fakeHub()};
}
const weekCap = (hub: ReturnType<typeof fakeHub>, value: string) => {
  hub.obs[1].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Utilization'] = value;
};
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

test('dashboard preference validates, locks, persists and round-trips without changing mode', async () => {
  const {createHandler}=await import('../../src/dashboard/server');
  const {mkdtempSync,writeFileSync,readFileSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {locked,Hub}=await import('../../src/fable/io');
  const {s,hub}=setup(); const dir=mkdtempSync(tmpdir()+'/partition-dash-');
  const path=dir+'/state';writeFileSync(path,JSON.stringify(s));
  const handler=createHandler({origin:'https://dash.test',logins:['owner'],secret:'fixture',path,events:dir+'/events',
    hub:Object.assign(new Hub('https://hub.invalid','fixture'),hub,{reloadBindings:async()=>{},
      request:async()=>{throw Error('unexpected network request')}}),ch:{queryJSON:async()=>[]}});
  const headers={'Tailscale-User-Login':'owner'};
  try {
    const page=await (await handler(new Request('https://dash.test/',{headers}))).text();
    const token=page.match(/content="([a-f0-9]+)"/)![1];
    const post=(value:unknown)=>handler(new Request('https://dash.test/api/non-fable-spill',{method:'POST',
      headers:{...headers,Origin:'https://dash.test','Content-Type':'application/json','X-CSRF-Token':token},body:JSON.stringify({nonFableSpill:value})}));
    expect((await post('false')).status).toBe(400);
    let pending: Promise<Response> | undefined;
    await locked(async()=>{
      pending=post(false);
      await Bun.sleep(25);
      expect(JSON.parse(readFileSync(path,'utf8')).nonFableSpill).toBe(true);
    },path);
    expect((await pending!).status).toBe(200);
    for(const value of [false,true]) {
      expect((await post(value)).status).toBe(200);
      const stored=JSON.parse(readFileSync(path,'utf8'));
      expect(stored.mode).toBe('partition');expect(stored.requested.nonFableSpill).toBe(value);
      const result=await (await handler(new Request('https://dash.test/api/state',{headers}))).json() as any;
      expect(result.state.nonFableSpill).toBe(value);
    }
  } finally {rmSync(dir,{recursive:true,force:true})}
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
