import {test,expect} from 'bun:test';
import {readFileSync} from 'node:fs';
import {RELOAD_INTERVAL_MS} from '../../src/fable/drain';
import {MAX_REPLAN_POLLS,POLICY_POLL_MS} from '../../src/fable/schedule';
import {state,observed} from './fixtures';
import {plan} from '../../src/fable/core';
test('runtime intervals match the model clock abstraction',()=>{
 const model=readFileSync(new URL('../../formal/hub-routing/HubRouting.tla',import.meta.url),'utf8');
 expect(Number(/ReloadLimit == (\d+)/.exec(model)![1])*60000).toBe(RELOAD_INTERVAL_MS);
 expect(Number(/ReplanLimit == (\d+)/.exec(model)![1])).toBe(MAX_REPLAN_POLLS);
 expect(POLICY_POLL_MS).toBe(1000);
});
test('weekly state ordering covers all pairs independently of Fable metadata',()=>{
 const cases:[string,string,string][]=[['allowed','unknown','a'],['unknown','allowed','b'],['allowed','rejected','a'],['rejected','allowed','b'],['unknown','rejected','a'],['rejected','unknown','b']];
 for(const [a,b,winner] of cases) {
  const s=state();s.mode='drain';const obs=[observed('a'),observed('b')];
  for(const [i,status] of [a,b].entries()) {
   if(status==='unknown')obs[i].quota=null;
   else obs[i].quota!.signals!['Anthropic-Ratelimit-Unified-7d-Status']=status;
   obs[i].model_quotas={};
  }
  expect(plan(s,obs).desired[winner].priority).toBe(100);
 }
 const s=state();s.mode='drain';s.fableAccount='b';const obs=[observed('a'),observed('b')];
 expect(plan(s,obs).desired.b.priority).toBe(100);
});
