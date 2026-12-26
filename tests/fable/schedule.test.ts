import {test,expect} from 'bun:test';
import {waitForPolicyChange,POLICY_TICK_MS} from '../../src/fable/schedule';
test('an observed rejection starts a new policy tick after the first poll',async()=>{
 let now=0,calls=0;
 const result=await waitForPolicyChange('old',async()=>{calls++;return 'rejection'},async(ms)=>{now+=ms},()=>now);
 expect(calls).toBe(1);expect(now).toBe(1000);expect(result).toBe('rejection');
});
test('unchanged observations retain the 30 second fallback deadline',async()=>{
 let now=0,calls=0;
 await waitForPolicyChange('old',async()=>{calls++;now+=500;return 'old'},async(ms)=>{now+=ms},()=>now);
 expect(now).toBeGreaterThanOrEqual(30_000);expect(now).toBeLessThanOrEqual(30_500);
 expect(now).toBeLessThanOrEqual(POLICY_TICK_MS+500);expect(calls).toBeLessThanOrEqual(30);
});

for(const change of ['reset','refusal']) test(`a new ${change} alone wakes policy at the first poll`,async()=>{
 const {policyFingerprint}=await import('../../src/fable/schedule');
 const {observed}=await import('./fixtures');
 const c=observed('a'), signals=c.quota!.signals!, rejected:Record<string,number>={};
 const reset='Anthropic-Ratelimit-Unified-7d-Reset';
 const next=Math.floor(Date.now()/1000)+3600;
 signals[reset]=String(next);
 const before=policyFingerprint([c],rejected);
 if(change==='reset') signals[reset]=String(next+3600);
 else rejected.a=1;
 let now=0;
 await waitForPolicyChange(before,async()=>policyFingerprint([c],rejected),async(ms)=>{now+=ms},()=>now);
 expect(now).toBe(1000);
});

test('traffic timestamps and cooldown countdowns do not wake; policy changes do',async()=>{
 const {policyFingerprint}=await import('../../src/fable/schedule');
 const {observed}=await import('./fixtures');const c=observed('a');
 c.cooldowns=[{scope:'model',model_key:'claude-fable-5-2',retry_at:new Date(Date.now()+10000).toISOString(),remaining_seconds:10}];
 const initial=policyFingerprint([c]);c.quota!.observed_at=new Date(Date.now()+1000).toISOString();c.cooldowns[0].remaining_seconds=9;
 expect(policyFingerprint([c])).toBe(initial);
 c.cooldowns=[];expect(policyFingerprint([c])).not.toBe(initial);
 const without=policyFingerprint([c]);c.quota!.signals!['Anthropic-Ratelimit-Unified-7d-Status']='rejected';
 expect(policyFingerprint([c])).not.toBe(without);
});
test('catalog-change throw still runs recovery and persists DEGRADED',async()=>{
 const {policyThenReconcile}=await import('../../src/fable/schedule');
 const {executeDrain}=await import('../../src/fable/drain');const {state,fakeHub}=await import('./fixtures');
 const s=state();s.mode='drain';const hub=fakeHub();let recovered=0,saved='';
 await expect(policyThenReconcile(()=>executeDrain(s,{...hub,catalog:async()=>['changed']},()=>{saved=s.applied}),async()=>{recovered++},()=>{})).rejects.toThrow('catalog');
 expect(recovered).toBe(1);expect(saved).toBe('DEGRADED');expect(s.reason).toContain('catalog');
});

test('a change in representative refusal scope wakes the controller', async () => {
 const {policyFingerprint}=await import('../../src/fable/schedule');
 const {observed}=await import('./fixtures');
 const c=observed('a'), signals=c.quota!.signals!;
 signals['Anthropic-Ratelimit-Unified-Status']='rejected';
 signals['Anthropic-Ratelimit-Unified-Representative-Claim']='seven_day_oi';
 const before=policyFingerprint([c]);
 signals['Anthropic-Ratelimit-Unified-Representative-Claim']='seven_day';
 expect(policyFingerprint([c])).not.toBe(before);
});

test('the check after a failed pass knows it, and its own error does not replace that of the pass', async () => {
 const {policyThenReconcile}=await import('../../src/fable/schedule');
 const told: boolean[]=[], also: unknown[]=[];
 const check=async(failed: boolean)=>{told.push(failed);throw Error('check');}, note=(error: unknown)=>{also.push(error);};
 await expect(policyThenReconcile(async()=>{throw Error('pass');},check,note)).rejects.toThrow('pass');
 expect(also).toEqual([Error('check')]); // Not lost: the caller can log it.
 await expect(policyThenReconcile(async()=>1,check,note)).rejects.toThrow('check');
 expect(told).toEqual([true,false]);
 expect(await policyThenReconcile(async()=>1,async()=>{},note)).toBe(1);
 await expect(policyThenReconcile(async()=>{throw Error('pass');},async()=>{},note)).rejects.toThrow('pass');
 expect(also).toHaveLength(1);
});
