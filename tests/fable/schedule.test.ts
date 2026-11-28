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
 expect(now).toBeLessThanOrEqual(POLICY_TICK_MS+500);expect(calls).toBeLessThanOrEqual(30);
});
