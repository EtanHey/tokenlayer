import {expect,test} from 'bun:test';
import {assess} from '../../src/steer/rank';
import {quotaFacts} from '../../src/steer/quota';
import type {Credential} from '../../src/steer/types';
const now=Math.floor(Date.now()/1000)*1000;
const reset=String((now+3600_000)/1000);
const make=(fields:Partial<Credential>={},signals:Record<string,string>={})=>({id:'generated',provider:'claude',account_type:'oauth',
  quota:{signals:{'anthropic-ratelimit-unified-5h-reset':reset,'anthropic-ratelimit-unified-7d-reset':reset,
    'anthropic-ratelimit-unified-5h-utilization':'0.2','anthropic-ratelimit-unified-7d-utilization':'0.4',...signals}},...fields} as Credential);
const cases:[string,Credential][]=[
  ['',make()],['disabled',make({disabled:true,status:'error',unavailable:true})],['error',make({status:'error',unavailable:true})],
  ['unavailable',make({unavailable:true,next_retry_after:new Date(now+1000).toISOString()})],
  ['cooling down',make({next_retry_after:new Date(now+1000).toISOString()})],
  ['cooling down',make({cooldowns:[{remaining_seconds:5}]})],
  ['7d exhausted',make({}, {'anthropic-ratelimit-unified-7d-utilization':'1','anthropic-ratelimit-unified-5h-status':'rejected'})],
  ['5h exhausted',make({}, {'anthropic-ratelimit-unified-5h-status':'rejected','anthropic-ratelimit-unified-status':'rejected'})],
  ['rejected',make({}, {'anthropic-ratelimit-unified-status':'rejected'})],
];
for(const [reason,c] of cases)test('quota facts preserve steering diagnostics and first-blocker precedence: '+(reason||'healthy'),()=>{
  const view=assess(c,now),facts=quotaFacts(c,now);
  expect(view).toEqual({kind:'max',healthy:!reason,reason,reset5hMs:now+3600_000,reset7dMs:now+3600_000,util5h:0.2,util7d:reason==='7d exhausted'?1:0.4});
  expect(facts.block===0).toBe(view.healthy);
  expect(Object.keys(facts)).not.toContain('reason');
});
test('steering still routes to a week at 0.99 allowed_warning',()=>{
  const c=make({}, {'anthropic-ratelimit-unified-7d-status':'allowed_warning','anthropic-ratelimit-unified-7d-utilization':'0.99',
    'anthropic-ratelimit-unified-representative-claim':'seven_day','anthropic-ratelimit-unified-status':'allowed_warning',
    'anthropic-ratelimit-unified-reset':reset});
  expect(quotaFacts(c,now)).toMatchObject({block:0,util7d:0.99});
  expect(assess(c,now)).toMatchObject({healthy:true,reason:''});
});
test('non-native assessments still skip native blocker checks',()=>{
  for(const [provider,account_type,kind,reason] of [['codex','oauth','other','not claude'],['claude','api_key','api_key','api key']]){
    const c=make({provider,account_type,status:7 as never,cooldowns:{} as never});
    expect(assess(c,now)).toMatchObject({kind,reason,healthy:false,util5h:0.2,util7d:0.4});
  }
});
test('quota facts retain expired-reset and malformed-number behavior',()=>{
  const c=make({}, {'anthropic-ratelimit-unified-7d-reset':String((now-1000)/1000),
    'anthropic-ratelimit-unified-7d-status':'rejected','anthropic-ratelimit-unified-5h-utilization':'not a number'});
  expect(assess(c,now)).toMatchObject({healthy:true,reason:'',reset7dMs:null,util7d:null,util5h:null});
});
