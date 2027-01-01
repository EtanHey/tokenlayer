import {expect,test} from 'bun:test';
import {resolve} from 'node:path';

test('deployed usage bundle contains quota evaluation and no steering display diagnostics or reveal payload',async()=>{
  const build=await Bun.build({entrypoints:[resolve('src/usage/main.ts')],target:'bun'});
  expect(build.success).toBe(true); expect(build.outputs).toHaveLength(1);
  const text=await build.outputs[0]!.text();
  expect(text.includes('// src/steer/rank.ts')).toBe(false);
  expect(text).not.toContain('writeIdentityWireReply');
  expect(text).not.toContain('/api/identity');
  expect(text).toContain('account_handle');
});

import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
for(const credits of [false,true,'hung'] as const)test(credits==='hung'?'a credits file that never answers: everything else is published and sent, and the job ends':credits?'with its companion and typed API credits, usage.json and the newest snapshot for the M1 also have the count'
  :'the actual standalone deployment bundle publishes bound account handles with no new runtime module',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'usage-bundle-'));
  try{
    const now=Date.now(),at=new Date(now).toISOString();
    mkdirSync(join(dir,'.t3/caches'),{recursive:true});
    for(const driver of ['codex','cursor'])writeFileSync(join(dir,'.t3/caches',driver+'.json'),JSON.stringify({
      driver,instanceId:driver,enabled:true,status:'ready',auth:{status:'authenticated',email:'generated@example.invalid'},
      usageLimits:{checkedAt:at,windows:[{id:driver==='codex'?'primary':'totalPercentUsed',kind:'session',usedPercent:20,windowDurationMins:300}]}}));
    const reset=String(Math.floor((now+3600_000)/1000));
    const hub={files:[false,true].map((disabled,i)=>({id:'generated-'+i,auth_index:'generated-'+i,provider:'claude',account_type:'oauth',disabled,
      quota:{observed_at:at,signals:{'anthropic-ratelimit-unified-7d-utilization':'0.4','anthropic-ratelimit-unified-7d-reset':reset}}}))};
    const build=await Bun.build({entrypoints:[resolve('src/usage/main.ts')],target:'bun',outdir:join(dir,'bin')});
    expect(build.success).toBe(true);expect(build.outputs).toHaveLength(1);
    if(credits){
      const companion=await Bun.build({entrypoints:[resolve('src/usage/m4-main.ts')],target:'bun'});
      writeFileSync(join(dir,'bin/threads-m4.js'),await companion.outputs[0]!.text());
      const spend=join(dir,'.local/state/golems/api-spend');
      mkdirSync(spend,{recursive:true});mkdirSync(join(dir,'.config/tokenlayer'),{recursive:true});
      writeFileSync(join(dir,'.config/tokenlayer/api-credits.json'),JSON.stringify({credits:[{id:'a',service:'OpenAI',key_files:['a.env'],
        usd:200,granted:new Date(now-86_400_000).toISOString(),expires:new Date(now+86_400_000).toISOString()}]}));
      writeFileSync(join(spend,`api-${at.slice(0,7)}.jsonl`),JSON.stringify({time:at,key_file:'a.env',purpose:'tests',usd:7})+'\n');
    }
    if(credits==='hung'){
      rmSync(join(dir,'.config/tokenlayer/api-credits.json'));
      expect(Bun.spawnSync(['/usr/bin/mkfifo',join(dir,'.config/tokenlayer/api-credits.json')]).exitCode).toBe(0);
    }
    const preload=join(dir,'offline.ts');
    writeFileSync(preload,`const os=require('node:os');os.homedir=()=>${JSON.stringify(dir)};
Bun.spawn=(argv,options)=>{const transfer=String(argv.at(-1)).includes('vendors-m4.json');
return {stdout:new Blob([JSON.stringify(${JSON.stringify(hub)})]).stream(),
exited:transfer?options.stdin.text().then(bytes=>{require('node:fs').writeFileSync(${JSON.stringify(join(dir,'sent.json'))},bytes);return 0;}):Promise.resolve(0),kill(){}};};
globalThis.fetch=()=>{throw Error('network forbidden in deployment fixture');};`);
    const child=Bun.spawn([process.execPath,'--preload',preload,build.outputs[0]!.path],{cwd:dir,stdout:'pipe',stderr:'pipe'});
    const [out,err,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
    expect(code,err).toBe(0); expect(out).toBe(''); expect(err).toBe(credits==='hung'?'The API credits cannot be read\n':'');
    const usage=JSON.parse(readFileSync(join(dir,'.config/tokenlayer/usage.json'),'utf8'));
    expect(usage.accounts.map((a:any)=>({status:a.status,active:a.active,weekly_pct:a.weekly_pct}))).toEqual([
      {status:'allowed',active:true,weekly_pct:40},{status:'rejected',active:false,weekly_pct:40}]);
    const sent=JSON.parse(readFileSync(join(dir,'sent.json'),'utf8').split('\n')[0]!);
    expect('api' in usage).toBe(credits===true);
    expect(sent.api).toEqual(credits==='hung'?null:usage.api);
    if(credits===true)expect(usage.api.spent).toEqual([{from:usage.api.credits[0].granted,file:'a.env',purpose:'tests',usd:7}]);
    for(const driver of ['codex','cursor']){
      expect(sent.vendors[driver].account_handle).toMatch(/^[0-9a-f]{32}$/);
      expect(sent.vendors[driver].account_handle).toBe(usage.vendors[driver].account_handle);
      expect(sent.vendors[driver].observed_at).toBe(at);
      expect(sent.vendors[driver].windows).toHaveLength(1);
    }
    expect(JSON.stringify(sent).includes('@')).toBe(false);
  }finally{rmSync(dir,{recursive:true,force:true});}
},30_000);
