import {expect,test} from 'bun:test';
import {reconcile} from '../../src/fable/recovery';
import {state,observed} from './fixtures';
test('both adopted accounts are measured in OFF, drain and partition modes', async()=>{
 const now=Date.now();
 for(const mode of ['off','drain','partition'] as const) {
  const s=state();s.mode=mode;
  const obs=['a','b'].map(id=>({...observed(id),provider:'claude',account_type:'oauth'}));
  let reads=0;
  await reconcile(s,{observations:async()=>obs,request:async(_,path)=>{
   expect(path).toBe('/requests/api-call');reads++;
   return {status_code:200,body:JSON.stringify({seven_day:{utilization:0,resets_at:new Date(now+86400000).toISOString()}})};
  }},()=>{},()=>now);
  expect(reads).toBe(2);
  for(const id of ['a','b']) expect(s.recovery![id].meters?.weekly).toMatchObject({utilization:0,source:'usage',observedAt:now});
 }
});
