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
