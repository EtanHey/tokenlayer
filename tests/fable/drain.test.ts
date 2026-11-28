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
  for (const [i, c] of hub.obs.entries()) c.quota!.signals!['Anthropic-Ratelimit-Unified-7d-Reset'] = String(Math.floor(now / 1000) + (i ? 2000 : 1000));
  return { s, hub };
}
test('drain defaults, persisted OFF migration stays OFF', async () => {
  expect(defaults().requested.mode).toBe('drain');
  const {s, hub} = setup(); s.mode = 'off'; s.requested.mode = 'off';
  expect((await migrate(s, hub)).mode).toBe('off');
});
test('drain orders fresh allowed, unknown, rejected; earliest reset then Fable tie', () => {
  const {s, hub} = setup();
  expect(plan(s,hub.obs,now).desired.a.priority).toBe(100);
  hub.obs[0].quota!.observed_at = new Date(now - 300001).toISOString();
  expect(plan(s,hub.obs,now).desired.b.priority).toBe(100);
  hub.obs[1].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Status']='rejected';
  expect(plan(s,hub.obs,now).desired.a.priority).toBe(100);
  hub.obs[0].quota!.observed_at = new Date(now).toISOString();
  hub.obs[1].quota = structuredClone(hub.obs[0].quota);
  expect(plan(s,hub.obs,now).desired.a.priority).toBe(100);
});
test('drain ignores utilization caps, reserve and strict; always clears exclusions', async () => {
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

test('release retries ambiguous disable and failed enable; always enables the account left', async () => {
  const {releaseBindings}=await import('../../src/fable/drain');
  const {s,hub}=setup();
  const calls: boolean[]=[]; let disabled=false;
  const api={...hub,setDisabled:async(id:string,value:boolean)=>{
    expect(id).toBe('b'); calls.push(value);
    if(calls.length===1) {disabled=true;throw Error('ambiguous disable')}
    if(calls.length===3) throw Error('failed enable');
    disabled=value;
  }};
  // A has fresh allowance for every registered model.
  await releaseBindings(s,api,'b',()=>{},async()=>{});
  expect(calls).toEqual([true,true,false,false]);
  expect(disabled).toBe(false); expect(s.release).toBeUndefined();
});
test('release refuses to disable the only allowed account', async () => {
  const {releaseBindings}=await import('../../src/fable/drain');
  const {s,hub}=setup(); hub.obs[0].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Status']='rejected';
  const writes:boolean[]=[];
  await releaseBindings(s,{...hub,setDisabled:async(_,v)=>{writes.push(v)}},'b',()=>{},async()=>{});
  expect(writes).toEqual([]);
});

test('release guard rechecks after failed disable and restores an ambiguous commit', async () => {
  const {releaseBindings}=await import('../../src/fable/drain');
  const {s,hub}=setup(); const calls:boolean[]=[];
  await releaseBindings(s,{...hub,setDisabled:async(_,v)=>{
    calls.push(v);
    if(v) {hub.obs[0].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Status']='rejected';throw Error('committed disable')}
  }},'b',()=>{},async()=>{});
  expect(calls).toEqual([true,false]); expect(s.release).toBeUndefined();
});
test('Fable rejection and quota_blocked demote immediately; low remaining quota does not',()=>{
  const {s,hub}=setup();
  hub.obs[0].model_quotas![models[0]].signals!['Anthropic-Ratelimit-Unified-7d_oi-Status']='rejected';
  expect(plan(s,hub.obs).desired.b.priority).toBe(100);
  hub.obs[0].model_quotas![models[0]].signals!['Anthropic-Ratelimit-Unified-7d_oi-Status']='allowed';
  hub.obs[0].quota_blocked=true;
  expect(plan(s,hub.obs).desired.b.priority).toBe(100);
  hub.obs[0].quota_blocked=false;
  hub.obs[0].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Utilization']='0.99';
  expect(plan(s,hub.obs).desired.a.priority).toBe(100);
});
