import { expect, test } from 'bun:test';
import { defaults, plan, type Observation } from '../../src/fable/core';
import { migrate } from '../../src/fable/baseline';
import { fakeHub, state, models } from './fixtures';
import { execute } from '../../src/fable/io';
import { tick } from '../../src/steer/steer';
import { readFileSync } from 'node:fs';
const now = Date.now();
function setup() {
  const s = state();
  s.mode = 'drain';
  const hub = fakeHub();
  for (const [i, c] of hub.obs.entries()) {c.quota!.observed_at=new Date(now).toISOString(); c.quota!.signals!['Anthropic-Ratelimit-Unified-7d-Reset'] = String(Math.floor(now / 1000) + (i ? 2000 : 1000));}
  return { s, hub };
}
test('partition defaults, persisted OFF migration stays OFF', async () => {
  expect(defaults().requested.mode).toBe('partition');
  const {s, hub} = setup(); s.mode = 'off'; s.requested.mode = 'off';
  expect((await migrate(s, hub)).mode).toBe('off');
});
test('drain orders reset before freshness; rejected last then Fable tie', () => {
  const {s, hub} = setup();
  expect(plan(s,hub.obs,now).desired.a.priority).toBe(100);
  hub.obs[0].quota!.observed_at = new Date(now - 300001).toISOString();
  expect(plan(s,hub.obs,now).desired.a.priority).toBe(100);
  hub.obs[1].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Status']='rejected';
  expect(plan(s,hub.obs,now).desired.a.priority).toBe(100);
  hub.obs[0].quota!.observed_at = new Date(now).toISOString();
  hub.obs[1].quota = structuredClone(hub.obs[0].quota);
  expect(plan(s,hub.obs,now).desired.a.priority).toBe(100);
});
test('drain ignores reserve and strict; always clears exclusions', async () => {
  const {s,hub}=setup(); s.strictFableAccount=true; s.reserveFraction=0;
  hub.rules.a=['claude-*']; hub.rules.b=['claude-future-*'];
  await execute(s,plan(s,hub.obs),hub,'drain',()=>{},()=>{});
  expect(hub.rules).toEqual({a:[],b:[]});
  expect(Object.values(plan(s,hub.obs).desired).every(f=>f.excluded_models===null)).toBe(true);
});
test('steer cannot write even with dryRun false; launchd cannot start steer', async () => {
  const writes: string[]=[];
  await tick({list:async()=>[{id:'a',provider:'claude',account_type:'oauth'}],setPriority:async(id)=>{writes.push(id)}},{dryRun:false,log:()=>{}});
  expect(writes).toEqual([]);
  const xml=readFileSync(new URL('../../launchd/com.tokenlayer.steer.plist',import.meta.url),'utf8');
  expect(xml).toMatch(/<key>Disabled<\/key>\s*<true\/>/);
  expect(xml).not.toMatch(/<key>(?:RunAtLoad|KeepAlive)<\/key>\s*<true\/>/);
});

test('drain keeps a low weekly balance first until a quota block or exhaustion',()=>{
  const {s,hub}=setup();
  hub.obs[0].model_quotas![models[0]].signals!['Anthropic-Ratelimit-Unified-7d_oi-Status']='rejected';
  expect(plan(s,hub.obs).desired.a.priority).toBe(100);
  hub.obs[0].model_quotas![models[0]].signals!['Anthropic-Ratelimit-Unified-7d_oi-Status']='allowed';
  hub.obs[0].quota_blocked=true;
  expect(plan(s,hub.obs).desired.a.priority).toBe(50);
  hub.obs[0].quota_blocked=false;
  hub.obs[0].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Utilization']='0.99';
  expect(plan(s,hub.obs).desired.a.priority).toBe(100);
  hub.obs[0].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Utilization']='1';
  expect(plan(s,hub.obs).desired.a.priority).toBe(50);
});
test('drain without reset times keeps the legacy weekly threshold',()=>{
  const s=state(), hub=fakeHub();
  s.mode='drain';
  hub.obs[0].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Utilization']='0.96';
  expect(plan(s,hub.obs).desired.b.priority).toBe(100);
});
test('reload defers with no allowed alternative, then retries failure and rate-limits success', async()=>{
 const {releaseBindings,RELOAD_INTERVAL_MS}=await import('../../src/fable/drain');
 const {s,hub}=setup();s.reload={from:'b',to:'a',retryAt:0,failures:0};
 let calls=0;const api={...hub,reloadBindings:async()=>{if(++calls===1)throw Error('reload failed')}};
 hub.obs[0].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Status']='rejected';
 await releaseBindings(s,api,()=>{},now);expect(calls).toBe(0);
 hub.obs[0].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Status']='allowed';
 await releaseBindings(s,api,()=>{},now);expect(calls).toBe(1);expect(s.reload).toBeDefined();
 await releaseBindings(s,api,()=>{},now+999);expect(calls).toBe(1);
 await releaseBindings(s,api,()=>{},now+1000);expect(calls).toBe(1);expect(s.reload).toBeDefined();
 s.reload={from:'b',to:'a',retryAt:0,failures:0};
 await releaseBindings(s,api,()=>{},now+1001);expect(calls).toBe(1);
 // Refresh passive observations to isolate rate limiting from the freshness guard.
 for(const c of hub.obs) {c.quota!.observed_at=new Date(now+RELOAD_INTERVAL_MS+1000).toISOString();}
 await releaseBindings(s,api,()=>{},now+RELOAD_INTERVAL_MS+1000);expect(calls).toBe(2);
});
test('migration honors a persisted requested OFF even if applied mode was drain',async()=>{
 const {s,hub}=setup();s.requested.mode='off';
 expect((await migrate(s,hub)).mode).toBe('off');
});
test('weekly-allowed earliest B stays on top despite Fable rejection and model cooling',()=>{
 const {s,hub}=setup();
 s.fableAccount='b';
 hub.obs[0].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Reset']=String(Math.floor(now/1000)+3000);
 hub.obs[1].model_quotas![models[0]].signals!['Anthropic-Ratelimit-Unified-7d_oi-Status']='rejected';
 hub.obs[1].cooldowns=[{scope:'model',model_key:models[0],remaining_seconds:60}];
 expect(plan(s,hub.obs,now).desired.b.priority).toBe(100);
 expect(plan(s,hub.obs,now).desired.a.priority).toBe(50);
});

test('idle non-top earlier reset wins, five idle minutes do not select Fable, rollover swaps order',()=>{
 const {s,hub}=setup();s.fableAccount='b';
 expect(plan(s,hub.obs,now+300001).desired.a.priority).toBe(100);
 hub.obs[0].priority=50;hub.obs[1].priority=100;
 expect(plan(s,hub.obs,now+300001).desired.a.priority).toBe(100);
 expect(plan(s,hub.obs,now+1001000).desired.b.priority).toBe(100);
});
test('fresh rejected observation past reset is reset; stale rejection never demotes',()=>{
 const {s,hub}=setup();s.fableAccount='b';
 hub.obs[0].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Status']='rejected';
 expect(plan(s,hub.obs,now).desired.b.priority).toBe(100);
 expect(plan(s,hub.obs,now+300001).desired.a.priority).toBe(100);
 hub.obs[0].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Reset']=String(Math.floor(now/1000)-1);
 expect(plan(s,hub.obs,now).desired.b.priority).toBe(100);
 hub.obs[1].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Reset']=String(Math.floor(now/1000)+8*86400);
 expect(plan(s,hub.obs,now).desired.a.priority).toBe(100);
});
test('three unchanged drain ticks make zero PATCHes',async()=>{
 const {s,hub}=setup();hub.obs[0].priority=100;hub.obs[1].priority=50;
 for(let i=0;i<3;i++) await execute(s,plan(s,hub.obs),hub,'same',()=>{},()=>{});
 expect(hub.calls).toHaveLength(0);
});
test('catalog throw persists DEGRADED and reason',async()=>{
 const {s,hub}=setup();let saved='';
 await expect(execute(s,plan(s,hub.obs),{...hub,catalog:async()=>['new-model']},'drift',()=>{saved=s.applied},()=>{})).rejects.toThrow('catalog');
 expect(s.applied).toBe('DEGRADED');expect(saved).toBe('DEGRADED');expect(s.reason).toContain('catalog');
});
test('saved manual and on migrate to drain preserving account; off remains off',async()=>{
 const {s,hub}=setup();
 for(const mode of ['manual','on','auto']) {
  const raw=JSON.parse(JSON.stringify(s));raw.mode=mode;raw.requested.mode=mode;raw.fableAccount='b';
  const migrated=await migrate(raw,hub);expect(migrated.mode).toBe('drain');expect(migrated.requested.mode).toBe('drain');expect(migrated.fableAccount).toBe('b');
 }
});

test('superseded observations cannot disagree with written top or authorize release',async()=>{
 const {quotaKey}=await import('../../src/fable/core');
 const {s,hub}=setup();s.fableAccount='b';
 hub.obs[0].quota=null;hub.obs[1].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Status']='rejected';
 s.recovery={b:{index:'b',checkedAt:now,result:'cleared',superseded:[quotaKey(hub.obs[1].quota)]}};
 let reloads=0;
 await execute(s,plan(s,hub.obs),{...hub,reloadBindings:async()=>{reloads++}},'superseded',()=>{},()=>{});
 expect(s.drainTop).toBe('b');expect(hub.obs[1].priority).toBe(100);expect(reloads).toBe(0);
});


test('drain catalog growth still writes both priorities before DEGRADED readback', async () => {
  const {s,hub}=setup();
  hub.obs[0].priority=50;hub.obs[1].priority=100;
  const api={...hub,catalog:async(id:string)=>[...await hub.catalog(id),'new-upstream-model']};
  await expect(execute(s,plan(s,hub.obs),api,'drift',()=>{},()=>{})).rejects.toThrow();
  expect(hub.calls).toEqual([
    {id:'a',fields:{priority:100,excluded_models:null}},
    {id:'b',fields:{priority:50,excluded_models:null}},
  ]);
  expect(s.applied).toBe('DEGRADED');
  expect(s.reason).toContain('write unconfirmed');
});
