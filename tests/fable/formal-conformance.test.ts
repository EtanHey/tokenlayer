import {test,expect} from 'bun:test';
import {readFileSync} from 'node:fs';
import {executeDrain,RELOAD_INTERVAL_MS} from '../../src/fable/drain';
import {MAX_REPLAN_POLLS,POLICY_POLL_MS} from '../../src/fable/schedule';
import {fakeHub,state,observed,models} from './fixtures';
import {plan} from '../../src/fable/core';
test('runtime intervals match the model clock abstraction',()=>{
 const model=readFileSync(new URL('../../formal/hub-routing/HubRouting.tla',import.meta.url),'utf8');
 expect(Number(/ReloadLimit == (\d+)/.exec(model)![1])*60000).toBe(RELOAD_INTERVAL_MS);
 expect(Number(/ReplanLimit == (\d+)/.exec(model)![1])).toBe(MAX_REPLAN_POLLS);
 expect(POLICY_POLL_MS).toBe(1000);
});
test('runtime ordering reads the model shared ordering cases, including both unknown',()=>{
 const model=readFileSync(new URL('../../formal/hub-routing/HubRouting.tla',import.meta.url),'utf8');
 const table=model.split('OrderingCases == <<')[1].split('OrderingTableCorrect')[0];
 const rows=[...table.matchAll(/<<"([a-z_]+)",(\d+),(\d+),"([a-z_]+)",(\d+),(\d+),(\d+),(\d+)>>/g)];
 expect(rows.length).toBeGreaterThanOrEqual(8);
 const epoch=Date.now(), day=86400000;
 for(const [,a,ageA,resetA,b,ageB,resetB,clock,winner] of rows) {
  const now=epoch+Number(clock)*day;
  const s=state();s.mode='drain';const obs=[observed('a'),observed('b')];
  for(const [i,status,age,reset] of [[0,a,ageA,resetA],[1,b,ageB,resetB]] as const) {
   obs[i].quota!.observed_at=new Date(now-Number(age)*300001).toISOString();
   obs[i].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Status']=status;
   obs[i].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Reset']=String((epoch+Number(reset)*day)/1000);
  }
  expect(plan(s,obs,now).desired[Number(winner)===1?'a':'b'].priority).toBe(100);
 }
});
test('untimed partition keeps A as the last route when B lacks a model, with either spill setting',()=>{
 const model=readFileSync(new URL('../../formal/hub-routing/Partition.tla',import.meta.url),'utf8');
 expect(model).toContain('Exclusion == ~(Spill /\\ s.bCap)');
 for(const spill of [false,true]) for(const capped of [false,true]) {
  const s=state();s.mode='partition';s.nonFableSpill=spill;
  const obs=[observed('a'),observed('b',capped?1:0.2)];
  s.baseline.b.models = [models[0],models[2]];
  obs[1].catalog = [...s.baseline.b.models];
  const p=plan(s,obs);
  expect(p.desired.a.excluded_models).toEqual(spill&&capped ? null : [models[2]]);
  expect(p.desired.b.excluded_models).toBeNull();
 }
 expect(model).toContain('s.kind="Other" /\\ 2 \\in s.listed /\\ Exclusion');
});

test('one known weekly reset selects B without any five-hour reset', () => {
  const s = state(), now = Date.now();
  s.mode = 'partition';
  const a = observed('a'), b = observed('b');
  b.quota!.signals!['Anthropic-Ratelimit-Unified-7d-Reset'] = String(Math.floor(now / 1000) + 3600);
  expect(plan(s, [a, b], now).desired).toEqual({
    a: { priority: 50, excluded_models: null },
    b: { priority: 100, excluded_models: null },
  });
});

test('timed partition follows every model reset order and journals exactly the top changes',async()=>{
 const model=readFileSync(new URL('../../formal/hub-routing/Partition.tla',import.meta.url),'utf8');
 const cases=model.split('TimedCases == {')[1].split('}')[0];
 const rows=[...cases.matchAll(/<<(\d+),(\d+),(\d+),(\d+),(\d+)>>/g)];
 expect(rows.length).toBeGreaterThanOrEqual(7);
 const now=Date.now();
 for(const [,weekA,weekB,fiveA,fiveB,winner] of rows) for(const old of ['a','b']) {
  const s=state(), hub=fakeHub(), obs=hub.obs;
  s.mode='partition';
  s.drainTop=old;
  s.lastReloadAttemptAt=now; // Keep the journal visible after policy readback.
  for(const c of obs) c.priority=c.id===old?100:50;
  for(const [i,week,five] of [[0,weekA,fiveA],[1,weekB,fiveB]] as const) {
   const signals=obs[i].quota!.signals!;
   if(Number(week)) signals['Anthropic-Ratelimit-Unified-7d-Reset']=String(Math.floor(now/1000)+Number(week)*86400);
   signals['Anthropic-Ratelimit-Unified-5h-Reset']=String(Math.floor(now/1000)+Number(five)*3600);
  }
  // The model's equal-rank case includes a warning and a nearly full Fable meter.
  const first = obs[Number(winner)-1].quota!.signals!;
  first['Anthropic-Ratelimit-Unified-7d-Status']='allowed_warning';
  first['Anthropic-Ratelimit-Unified-7d-Utilization']='0.96';
  first['Anthropic-Ratelimit-Unified-7d_oi-Utilization']='0.995';
  const {desired}=plan(s,obs,now);
  expect(desired.a).toEqual({priority:winner==='1'?100:50,excluded_models:null});
  expect(desired.b).toEqual({priority:winner==='2'?100:50,excluded_models:null});
  await executeDrain(s,hub,()=>{});
  const top=winner==='1'?'a':'b';
  expect(s.reload).toEqual(old===top?undefined:{from:old,to:top,retryAt:0,failures:0});
 }
});

for (const first of ['a', 'b'] as const) {
 test(`timed partition keeps both retry routes open with ${first} first until model refusal`,()=>{
  const s=state();s.mode='partition';
  const top=observed(first), other=observed(first==='a'?'b':'a');
  const now=Date.now(), prefix='Anthropic-Ratelimit-Unified-';
  top.quota!.signals![prefix+'7d-Reset']=String(Math.floor(now/1000)+3600);
  other.quota!.signals![prefix+'7d-Reset']=String(Math.floor(now/1000)+7200);
  function check(excluded: string[] | null) {
   const {desired}=plan(s,[top,other],now);
   expect(desired[first]).toEqual({priority:100,excluded_models:excluded});
   expect(desired[other.id]).toEqual({priority:50,excluded_models:null});
  }
  check(null);
  top.quota!.signals![prefix+'7d_oi-Utilization']='0.995';
  check(null);
  other.quota!.signals![prefix+'7d_oi-Utilization']='0.995';
  other.quota!.signals![prefix+'7d-Utilization']='0.96';
  delete other.quota!.signals![prefix+'7d-Reset'];
  top.cooldowns=[{scope:'model',model_key:models[0],remaining_seconds:60}];
  check([models[0]]);
  top.cooldowns=[];
  top.quota!.signals![prefix+'7d_oi-Status']='rejected';
  top.quota!.signals![prefix+'Representative-Claim']='seven_day_oi';
  top.quota!.signals![prefix+'Status']='rejected';
  check([models[0]]);
  other.quota!.signals![prefix+'7d_oi-Status']='rejected';
  check(null);
  top.cooldowns=[{scope:'model',model_key:models[1],remaining_seconds:60}];
  check([models[1]]);
  other.cooldowns=top.cooldowns;
  check(null);
 });
}
