import {expect, test} from 'bun:test';
import {enrich} from '../../src/usage/projection';
import {staleSnapshot} from '../../src/usage/snapshot';
import {labelHash} from '../../src/lib/hash';
const now = Math.floor(Date.now()/1000)*1000, H = 3600000;
const at = (t:number) => new Date(t).toISOString();
const file = (id:string, pct:number, reset=now+160*H) => ({id,auth_index:id,provider:'claude',account_type:'oauth',status:'active',quota:{observed_at:at(now),signals:{
 'anthropic-ratelimit-unified-7d-utilization':String(pct/100),'anthropic-ratelimit-unified-7d-status':'allowed',
 'anthropic-ratelimit-unified-7d-reset':String(reset/1000)}}});
const files = [file('acct1',77),file('acct2',0)];
const routing = {mode:'off',applied:'OFF',ranks:{[labelHash('acct1')]:0,[labelHash('acct2')]:1}};
const history = [{label:labelHash('acct1'),window:'weekly' as const,observed_at:at(now-H),pct:76,resets_at:at(now+160*H)}];
test('fill-first moves known pool demand to the idle account and publishes first/pool empty',()=>{
 const value = enrich({files,routing},history,now) as any;
 expect(value.accounts[0]).toMatchObject({projected_weekly_empty_at:at(now+23*H),projection_basis:'routed'});
 expect(value.accounts[1]).toMatchObject({projected_weekly_empty_at:at(now+123*H),projection_basis:'routed',burn_weekly_pct_per_hour:null});
 expect(value.claude).toMatchObject({first_empty_at:at(now+23*H),pool_empty_at:at(now+123*H)});
 expect(value.claude.summary).toContain('pool empty ');
 expect(value.claude.summary).toContain(' IST');
});
test('unknown pool demand stays unknown; unconfirmed and other modes keep own pace',()=>{
 expect((enrich({files,routing},[],now) as any).claude.pool_empty_at).toBeNull();
 for (const patch of [undefined,{...routing,mode:'partition'},{...routing,applied:'UNKNOWN'},{...routing,ranks:{}}]) {
  const value = enrich({files,routing:patch},history,now) as any;
  expect(value.accounts[0]).toMatchObject({projection_basis:'own-pace',projected_weekly_empty_at:at(now+23*H)});
  expect(value.accounts[1].projected_weekly_empty_at).toBeNull();
 }
});
test('route ranks control handoff and reset refill, disabled capacity cannot delay pool exhaustion',()=>{
 const value = enrich({files:[files[0],{...files[1],disabled:true}],routing},history,now) as any;
 expect(value.claude.pool_empty_at).toBe(at(now+23*H));
 const reversed = enrich({files,routing:{...routing,ranks:{[labelHash('acct1')]:1,[labelHash('acct2')]:0}}},[...history,{label:labelHash('acct2'),window:'weekly',observed_at:at(now-H),pct:0,resets_at:at(now+160*H)}],now) as any;
 expect(reversed.accounts[1].projected_weekly_empty_at).toBe(at(now+100*H));
 expect(reversed.accounts[0].projected_weekly_empty_at).toBe(at(now+123*H));
 const refill = enrich({files:[file('acct1',77,now+10*H),files[1]],routing},[{...history[0]!,resets_at:at(now+10*H)}],now) as any;
 expect(refill.accounts[0].projected_weekly_empty_at).toBe(at(now+110*H));
 expect(refill.claude.pool_empty_at).toBeNull(); // second reset refills before exhaustion
});
test('outage validates new fields, carries times and rebuilds words without free text',()=>{
 const {history:_,...value} = enrich({files,routing},history,now) as any;
 const stale = staleSnapshot({...value,claude:{...value.claude,summary:'private sentinel'}},now) as any;
 expect(stale.claude).toEqual(value.claude);
 expect(stale.accounts[1].projection_basis).toBe('routed');
 expect(stale.accounts[1].projected_weekly_empty_at).toBe(at(now+123*H));
 for (const patch of [{pool_empty_at:'private sentinel'},{first_empty_at:123}])
  expect(()=>staleSnapshot({...value,claude:{...value.claude,...patch}},now)).toThrow();
 expect(()=>staleSnapshot({...value,accounts:[{...value.accounts[0],projection_basis:'private sentinel'}]},now)).toThrow();
});
test('routing transfer ranks current priorities then Auth.ID bytes and emits only hashes and enums',async()=>{
 const {routingEnvelope} = await import('../../src/usage/recovery-transfer') as any;
 const credentials = [{...file('z',0),priority:9},file('a',0),file('Z',0),{...file('ignore',0),provider:'other'}];
 expect(routingEnvelope({mode:'off',applied:'OFF',email:'private sentinel'},credentials)).toEqual({mode:'off',applied:'OFF',ranks:{
  [labelHash('z')]:0,[labelHash('Z')]:1,[labelHash('a')]:2}});
 expect(routingEnvelope({mode:'private sentinel',applied:'private sentinel'},credentials)).toMatchObject({mode:null,applied:null});
});
test('bundled remote credentials pipeline reads once and attaches sanitized routing without leaking header',async()=>{
 const {mkdtempSync,writeFileSync,rmSync} = await import('node:fs');
 const {tmpdir} = await import('node:os');
 const root=mkdtempSync(tmpdir()+'/usage-routed-');
 try {
  const state={mode:'off',applied:'OFF',email:'private sentinel'};
  const statePath=root+'/state.json';writeFileSync(statePath,JSON.stringify(state));
  const credentials=root+'/credentials.json';writeFileSync(credentials,JSON.stringify({files}));
  const preload=root+'/preload.ts';writeFileSync(preload,`const fs=require('node:fs');const read=fs.readFileSync;fs.readFileSync=(path,...args)=>String(path).endsWith('/fable-switch.json')?read(${JSON.stringify(statePath)},...args):read(path,...args);`);
  const curl=root+'/curl';writeFileSync(curl,`#!${process.execPath}\nconst header=await Bun.stdin.text();if(header!=='Authorization: Bearer fixture-key\\n')process.exit(1);await Bun.write(Bun.stdout,await Bun.file(${JSON.stringify(credentials)}).text());`,{mode:0o755});
  const built=await Bun.build({entrypoints:['src/usage/recovery-transfer.ts'],target:'bun',outdir:root+'/bundle'});
  expect(built.success).toBe(true);
  const {usageRemote}=await import(built.outputs[0]!.path);
  const command=usageRemote.replace('. ~/.config/tokenlayer/hub.env;', 'CLIPROXY_MGMT_KEY=fixture-key;')
   .replace('/opt/homebrew/bin/bun -e',`'${process.execPath}' --preload '${preload}' -e`);
  const proc=Bun.spawn(['/bin/sh','-c',command],{stdout:'pipe',stderr:'pipe',env:{...process.env,PATH:root+':'+process.env.PATH}});
  const stdout=await new Response(proc.stdout).text(), stderr=await new Response(proc.stderr).text();
  expect(stderr).toBe('');expect(await proc.exited).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({files,routing});
  expect(stdout).not.toContain('private sentinel');expect(stdout).not.toContain('fixture-key');
 } finally {rmSync(root,{recursive:true,force:true});}
});
test('bundled writer persists routed fields and retains them on the next offline run',async()=>{
 const {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} = await import('node:fs');
 const {tmpdir} = await import('node:os');
 const {resolve} = await import('node:path');
 const root=mkdtempSync(tmpdir()+'/usage-writer-routed-');
 try {
  const dir=root+'/.config/tokenlayer';mkdirSync(dir,{recursive:true});
  writeFileSync(dir+'/usage-history.jsonl',history.map(s=>JSON.stringify(s)).join('\n')+'\n');
  const clock=root+'/clock.ts';
  const response=JSON.stringify({files,routing});
  writeFileSync(clock,`Date.now=()=>${now};Bun.spawn=()=>({stdout:new Blob([${JSON.stringify(response)}]).stream(),exited:Promise.resolve(0)});`);
  const build=await Bun.build({entrypoints:[resolve('src/usage/main.ts')],target:'bun',outdir:root+'/bundle'});
  expect(build.success).toBe(true);
  for (const offline of [false,true]) {
   if(offline) writeFileSync(clock,`Date.now=()=>${now};Bun.spawn=()=>({stdout:new Blob(['']).stream(),exited:Promise.resolve(1)});`);
   const proc=Bun.spawn([process.execPath,'--preload',clock,build.outputs[0]!.path],{stdout:'pipe',stderr:'pipe',env:{...process.env,HOME:root}});
   expect(await new Response(proc.stdout).text()).toBe('');
   const stderr=await new Response(proc.stderr).text();expect(stderr).toBe(offline ? 'Vendor transfer unavailable\n' : '');
   expect(await proc.exited).toBe(0);
   const published=JSON.parse(readFileSync(dir+'/usage.json','utf8'));
   expect(published.stale).toBe(offline);
   expect(published.accounts[1]).toMatchObject({projection_basis:'routed',projected_weekly_empty_at:at(now+123*H)});
   expect(published.claude).toMatchObject({first_empty_at:at(now+23*H),pool_empty_at:at(now+123*H)});
  }
 } finally {rmSync(root,{recursive:true,force:true});}
});

test('two-minute cooling preserves future pool/first exhaustion in the writer',()=>{
 const value=enrich({files:[{...files[0],cooldowns:[{scope:'credential',remaining_seconds:120}]},{...files[1],disabled:true}],routing},history,now);
 expect(value.claude.pool_empty_at).toBe(at(now+23*H+120000));
 expect(value.claude.first_empty_at).toBe(at(now+23*H+120000));
});
test('unknown serving pace and idle measured zero publish explicit unknown demand, including stale fallback',()=>{
 const idle=[{label:labelHash('acct2'),window:'weekly' as const,observed_at:at(now-H),pct:0,resets_at:at(now+160*H)}];
 const value=enrich({files,routing},idle,now) as any;
 expect(value.claude.pool_demand_pct_per_hour).toBeNull();
 expect(value.claude.pool_empty_at).toBeNull();
 expect(value.claude.first_empty_at).toBeNull();
 expect(value.accounts.every((a:any)=>a.projected_weekly_empty_at===null)).toBe(true);
 expect(value.claude.summary).toContain('pool demand unknown');
 const stale=staleSnapshot(value,now) as any;
 expect(stale.claude.pool_demand_pct_per_hour).toBeNull();
 expect(stale.claude.summary).toContain('pool demand unknown');
 for(const bad of [-1,'0',Infinity]) expect(()=>staleSnapshot({...value,claude:{...value.claude,pool_demand_pct_per_hour:bad}},now)).toThrow();
});
test('bundled main publishes fresh own-pace telemetry when remote routing extraction throws',async()=>{
 const {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const root=mkdtempSync(tmpdir()+'/usage-routing-throws-');
 try {
  const dir=root+'/.config/tokenlayer';mkdirSync(dir,{recursive:true});
  writeFileSync(dir+'/usage-history.jsonl',history.map(s=>JSON.stringify(s)).join('\n')+'\n');
  writeFileSync(dir+'/fable-switch.json',JSON.stringify({mode:'off',applied:'OFF'}));
  const creds=root+'/credentials.json';writeFileSync(creds,JSON.stringify({files}));
  writeFileSync(root+'/curl',`#!${process.execPath}\nawait Bun.stdin.text();await Bun.write(Bun.stdout,await Bun.file(${JSON.stringify(creds)}).text());`,{mode:0o755});
  const remote=root+'/remote.ts';
  writeFileSync(remote,`const sort=Array.prototype.sort;Array.prototype.sort=function(...args){if(new Error().stack?.includes('routingEnvelope'))throw Error('fixture routing failed');return sort.apply(this,args)};`);
  const preload=root+'/main.ts';
  writeFileSync(preload,`Date.now=()=>${now};const spawn=Bun.spawn;Bun.spawn=(argv,opts)=>{const cmd=argv.at(-1);if(cmd.includes('TOKENLAYER_USAGE_TRANSFER'))return spawn(['/bin/sh','-c',cmd.replace('. ~/.config/tokenlayer/hub.env;', 'true;').replace('/opt/homebrew/bin/bun -e',${JSON.stringify(process.execPath+' --preload '+remote+' -e')})],opts);return {exited:Promise.resolve(0)};};`);
  const build=await Bun.build({entrypoints:['src/usage/main.ts'],target:'bun',outdir:root+'/bundle'});expect(build.success).toBe(true);
  const proc=Bun.spawn([process.execPath,'--preload',preload,build.outputs[0]!.path],{stdout:'pipe',stderr:'pipe',env:{...process.env,HOME:root,PATH:root+':'+process.env.PATH}});
  expect(await new Response(proc.stdout).text()).toBe('');expect(await new Response(proc.stderr).text()).toBe('');expect(await proc.exited).toBe(0);
  const published=JSON.parse(readFileSync(dir+'/usage.json','utf8'));
  expect(published.stale).toBe(false);
  expect(published.generated_at).toBe(at(now));
  expect(published.accounts[0]).toMatchObject({projection_basis:'own-pace',projected_weekly_empty_at:at(now+23*H)});
  expect(published.claude.first_empty_at).toBe(at(now+23*H));
 } finally {rmSync(root,{recursive:true,force:true});}
});

test('no serving-capable account publishes pool empty now even when demand is unknown',()=>{
 const blocked=[{...files[0],disabled:true},{...files[1],status:'error',unavailable:true,status_message:'401 unauthorized'}];
 const value=enrich({files:blocked,routing},[],now);
 expect(value.claude.pool_empty_at).toBe(at(now));
 expect(value.claude.first_empty_at).toBeNull();
});
test('writer uses the dashboard auth rule: model cooling and non-auth errors retain routing capacity',()=>{
 for(const patch of [
  {status:'error',status_message:'temporary upstream failure'},
  {status:'error',unavailable:true,status_message:'model cooling',cooldowns:[{scope:'model',remaining_seconds:120}]},
  {status:'refreshing',unavailable:true},
 ]) {
  const value=enrich({files:[{...files[0],...patch},{...files[1],disabled:true}],routing},history,now);
  expect(value.accounts[0]!.projected_weekly_empty_at).toBe(at(now+23*H));
  expect(value.claude.pool_empty_at).toBe(at(now+23*H));
 }
 const terminal=enrich({files:[{...files[0],status_message:'401 unauthorized',cooldowns:[{scope:'credential',remaining_seconds:120}]},{...files[1],disabled:true}],routing},history,now);
 expect(terminal.accounts[0]!.projected_weekly_empty_at).toBeNull();
 expect(terminal.claude.pool_empty_at).toBe(at(now));
});
