import {expect, test} from 'bun:test';
import {meter, pace, outlook} from '../../src/dashboard/overview';
import {enrich} from '../../src/usage/projection';
import {labelHash} from '../../src/lib/hash';
const now = Math.floor(Date.now()/1000)*1000, H = 3600000, WEEK = 168*H;
const at = (t:number) => new Date(t).toISOString();
const header = {utilization:1, status:'rejected', reset:(now-2*H)/1000, observed_at:at(now-3*H)};
const files = [{id:'fixture',auth_index:'fixture-index',provider:'claude',account_type:'oauth',quota:{observed_at:header.observed_at,signals:{
 'anthropic-ratelimit-unified-7d-utilization':'1', 'anthropic-ratelimit-unified-7d-status':'rejected',
 'anthropic-ratelimit-unified-7d-reset':String(header.reset)}}}];
test('passed reset is full inferred with a future weekly reset, no fabricated pace',()=>{
 const m = meter(header,now);
 expect(m).toMatchObject({state:'inferred-full',pct:0,basis:'inferred',reset_at:at(now-2*H+WEEK),observed_at:header.observed_at});
 expect(m.words).toContain('Full');
 const p = pace([{at:now-4*H,pct:90,reset:now-2*H}],m,now,168);
 expect(p.per_hour).toBeNull();
 expect(outlook(m,p,now).words).toContain('Full; resets');
 expect(meter({...header,reset:(now-2*WEEK)/1000},now).reset_at).toBe(at(now+WEEK));
});
test('newer recovery measurement wins; old, future or malformed recovery cannot win',()=>{
 const measured = {utilization:0.3,reset:now+5*24*H,observedAt:now-60000,source:'usage'};
 expect(meter(header,now,undefined,measured)).toMatchObject({state:'fresh',pct:30,basis:'measured',reset_at:at(measured.reset)});
 for(const candidate of [{...measured,observedAt:now-4*H},{...measured,observedAt:now+1},{...measured,utilization:2}])
  expect(meter(header,now,undefined,candidate).state).toBe('inferred-full');
});
test('writer carries inferred and measured weekly capacity and combined answer',()=>{
 const inferred = enrich({files},[],now);
 expect(inferred.accounts[0]).toMatchObject({weekly_pct:0,left_pct:100,basis:'inferred',next_reset:at(now-2*H+WEEK)});
 const measured = enrich({files,recovery_meters:{[labelHash('fixture-index')]:{weekly:{utilization:0.7,reset:now+4*H,observedAt:now-60000,source:'usage'}}}},[],now);
 expect(measured.accounts[0]).toMatchObject({weekly_pct:70,left_pct:30,basis:'measured',next_reset:at(now+4*H),observed_at:at(now-60000)});
 expect(measured.claude).toMatchObject({left_pct_total:30,accounts_full:0,soonest_reset:at(now+4*H)});
 expect(measured.claude.summary).toContain('Claude: 30% left');
});

test('outage preserves validated capacity fields and rebuilds the combined answer', async()=>{
 const {staleSnapshot} = await import('../../src/usage/snapshot');
 const {history,...value} = enrich({files},[],now);
 const stale = staleSnapshot({...value,claude:{...value.claude,summary:'private sentinel'}},now);
 expect(stale.accounts[0]).toMatchObject({left_pct:100,basis:'inferred',next_reset:at(now-2*H+WEEK)});
 expect(stale.claude).toEqual(value.claude);
 expect(JSON.stringify(stale)).not.toContain('private sentinel');
 for(const patch of [{basis:'secret'},{left_pct:101},{next_reset:'secret'}])
  expect(()=>staleSnapshot({...value,accounts:[{...value.accounts[0],...patch}]},now)).toThrow();
});

test('remote recovery program emits only hashed meter fields, including from a bundled writer',async()=>{
 const {recoveryEnvelope} = await import('../../src/usage/recovery-transfer');
 const {mkdtempSync,writeFileSync,rmSync} = await import('node:fs');
 const {tmpdir} = await import('node:os');
 const root=mkdtempSync(tmpdir()+'/usage-transfer-');
 try {
  const weekly={utilization:0,reset:now+H,observedAt:now-60000,source:'usage'};
  const state={baseline:{fixture:{auth_index:'fixture-index',email:'sentinel'},empty:{auth_index:''},blank:{auth_index:'  '}},
   recovery:{fixture:{index:'fixture-index',meters:{weekly:{...weekly,private:'sentinel'}}},
    empty:{index:'',meters:{weekly}},blank:{index:'  ',meters:{weekly}}}};
  const expected=recoveryEnvelope(state,now);
  expect(Object.keys(expected)).toEqual([labelHash('fixture-index')]);
  expect(JSON.stringify(expected)).not.toContain('sentinel');
  const file=root+'/state.json';writeFileSync(file,JSON.stringify(state));
  const preload=root+'/preload.ts';writeFileSync(preload,`const fs=require('node:fs');const read=fs.readFileSync;fs.readFileSync=(path,...args)=>String(path).endsWith('/fable-switch.json')?read(${JSON.stringify(file)},...args):read(path,...args);`);
  const built=await Bun.build({entrypoints:['src/usage/recovery-transfer.ts'],target:'bun',outdir:root+'/bundle'});
  expect(built.success).toBe(true);
  const {recoveryRemote}=await import(built.outputs[0]!.path);
  const command=recoveryRemote.replace('/opt/homebrew/bin/bun -e',`'${process.execPath}' --preload '${preload}' -e`);
  const proc=Bun.spawn(['/bin/sh','-c',command],{stdout:'pipe',stderr:'pipe'});
  expect(await new Response(proc.stderr).text()).toBe('');
  expect(await proc.exited).toBe(0);
  expect(JSON.parse(await new Response(proc.stdout).text())).toEqual(expected);
 } finally {rmSync(root,{recursive:true,force:true});}
});
test('combined answer leaves disabled accounts out and names stale measured readings',async()=>{
 const {claudeSummary}=await import('../../src/usage/claude-meter');
 const s=claudeSummary([
  {left_pct:100,next_reset:at(now+5*24*H),basis:'inferred',weekly_observed_at:at(now-3*24*H)},
  {left_pct:30,next_reset:at(now+4*24*H),basis:'measured',weekly_observed_at:at(now-60000)},
  {left_pct:60,next_reset:at(now+H),basis:'measured',weekly_observed_at:at(now-H)},
  {left_pct:100,next_reset:at(now+2*H),basis:'inferred',disabled:true}],now);
 expect(s).toMatchObject({left_pct_total:190,accounts_full:1,stale_accounts:1,disabled_accounts:1,soonest_reset:at(now+H)});
 expect(s.summary).toContain('100% (inferred) + 30% + 60% (stale) left');
 expect(s.summary).toContain('1 disabled account not counted');
});
test('a weekly reading an hour old is stale even when the Fable reading is a minute old (writer and outage path)',async()=>{
 const {staleSnapshot}=await import('../../src/usage/snapshot');
 const sig=(name:string,u:string,reset:number,obs:number)=>({observed_at:at(obs),signals:{[`anthropic-ratelimit-unified-${name}-utilization`]:u,
  [`anthropic-ratelimit-unified-${name}-status`]:'allowed',[`anthropic-ratelimit-unified-${name}-reset`]:String(reset/1000)}});
 const mixed=[{id:'fixture',auth_index:'fixture-index',provider:'claude',account_type:'oauth',quota:sig('7d','0.4',now+24*H,now-H),
  model_quotas:{'claude-fable-5-2':sig('7d_oi','0.1',now+24*H,now-60000)}}];
 const live=enrich({files:mixed},[],now);
 expect(live.accounts[0]).toMatchObject({left_pct:60,basis:'measured',stale:false});
 expect(live.claude).toMatchObject({stale_accounts:1});
 expect(live.claude.summary).toContain('60% (stale)');
 const {history:_,...published}=live;
 const outage=staleSnapshot(JSON.parse(JSON.stringify(published)),now);
 expect(outage.claude).toMatchObject({stale_accounts:1,left_pct_total:60});
});
