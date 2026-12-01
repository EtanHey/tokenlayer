import {expect,test} from 'bun:test';
import {resetPressed,type ResetState} from '../../src/fable/reset';
import {defaults} from '../../src/fable/core';
test('recovery intent persists before POST; a lost response is resolved by readback',async()=>{
 const s:ResetState={...defaults(),resets:{a:{left:2,confirmedByEtan:true}},resetOps:{}};
 let posts=0,persisted='';const events:unknown[]=[];
 const hub={request:async()=>{posts++;expect(JSON.parse(persisted).resetOps.op.recovery).toBe('pending');throw Error('lost response');},observations:async()=>[{id:'a',auth_index:'index',cooldowns:posts?[]:[{scope:'credential'}]}]};
 await resetPressed(s,'a','index','op',hub,()=>{persisted=JSON.stringify(s);},e=>events.push(e));
 expect(s.resets!.a.left).toBe(2);expect(s.resetOps!.op.recovery).toBe('recovered');
 await resetPressed(s,'a','index','op',hub,()=>{},e=>events.push(e));expect(posts).toBe(1);
 await expect(resetPressed(s,'other','index','op',hub,()=>{},()=>{})).rejects.toThrow('operation account mismatch');
});
test('failed recovery leaves an absent grant entry absent',async()=>{
 const s:ResetState={...defaults()};const hub={request:async()=>{},observations:async()=>[{id:'a',cooldowns:[{scope:'credential'}]}]};
 await resetPressed(s,'a','index','op',hub,()=>{},()=>{});
 expect(s.resets).toBeUndefined();expect(s.resetOps!.op.recovery).toBe('failed');
});

test('failed recovery retries with the same operation id',async()=>{
 const s:ResetState={...defaults(),resets:{a:{left:2,confirmedByEtan:true}}};let posts=0;
 const hub={request:async()=>{posts++},observations:async()=>[{id:'a',cooldowns:posts<2?[{scope:'credential'}]:[]}]};
 await resetPressed(s,'a','index','retry',hub,()=>{},()=>{});
 expect(s.resetOps!.retry.recovery).toBe('failed');
 await resetPressed(s,'a','index','retry',hub,()=>{},()=>{});
 expect(s.resetOps!.retry.recovery).toBe('recovered');expect(s.resets!.a.left).toBe(2);expect(posts).toBe(2);
});

test('no cooldown is not_needed; replay issues no new POST',async()=>{
 const s:ResetState={...defaults(),resets:{a:{left:2,confirmedByEtan:true}}};let posts=0;
 const hub={request:async()=>{posts++},observations:async()=>[{id:'a',auth_index:'index',cooldowns:[]}]};
 await resetPressed(s,'a','index','no-cooldown',hub,()=>{},()=>{});
 expect(s.resetOps!['no-cooldown'].recovery).toBe('not_needed');
 await resetPressed(s,'a','index','no-cooldown',hub,()=>{},()=>{});
 expect(s.resets!.a.left).toBe(2);expect(posts).toBe(1);
});

test('manual recovery preserves an already detected debit and its meter baseline', async () => {
 const s: ResetState = {
   ...defaults(),
   resets: { a: { left: 2, kind: 'fable', confirmedByEtan: true, source: 'detected', lastUsedAt: new Date().toISOString() } },
   recovery: { a: { index: 'index', checkedAt: 2, result: 'unchanged',
     meters: { fable: { utilization: 0, reset: 3, observedAt: 2, source: 'usage' } } } },
 };
 const initial = structuredClone(s);
 const events: unknown[] = [];
 let posts = 0;
 const hub = {
   request: async () => { posts++; },
   observations: async () => [{ id: 'a', auth_index: 'index', cooldowns: posts ? [] : [{ scope: 'credential' as const }] }],
 };
 await resetPressed(s, 'a', 'index', 'recover-after-detection', hub, () => {}, e => events.push(e));
 expect(s.resets).toEqual(initial.resets);
 expect(s.recovery).toEqual(initial.recovery);
 expect(s.resetOps!['recover-after-detection'].recovery).toBe('recovered');
 expect(events).toEqual([expect.objectContaining({ stage: 'reset-recovery', recovery: 'recovered' })]);
});
