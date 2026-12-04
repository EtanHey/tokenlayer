import {expect,test} from 'bun:test';
import {resolve} from 'node:path';

test('deployed usage bundle contains quota evaluation and no steering display diagnostics or reveal payload',async()=>{
  const build=await Bun.build({entrypoints:[resolve('src/usage/main.ts')],target:'bun'});
  expect(build.success).toBe(true); expect(build.outputs).toHaveLength(1);
  const text=await build.outputs[0]!.text();
  expect(text.includes('// src/steer/rank.ts')).toBe(false);
  expect(text).not.toContain('writeIdentityWireReply');
  expect(text).not.toContain('/api/identity');
  expect(text).toContain('source_generation');
  expect(text).toContain('quota_source');
});

import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('the actual standalone deployment bundle publishes bound generations with no new runtime module',async()=>{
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
    const preload=join(dir,'offline.ts');
    writeFileSync(preload,`const os=require('node:os');os.homedir=()=>${JSON.stringify(dir)};
Bun.spawn=(argv,options)=>{const transfer=String(argv.at(-1)).includes('vendors-m4.json');
return {stdout:new Blob([JSON.stringify(${JSON.stringify(hub)})]).stream(),
exited:transfer?options.stdin.text().then(bytes=>{require('node:fs').writeFileSync(${JSON.stringify(join(dir,'sent.json'))},bytes);return 0;}):Promise.resolve(0),kill(){}};};
globalThis.fetch=()=>{throw Error('network forbidden in deployment fixture');};`);
    const child=Bun.spawn([process.execPath,'--preload',preload,build.outputs[0]!.path],{cwd:dir,stdout:'pipe',stderr:'pipe'});
    const [out,err,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
    expect(code,err).toBe(0); expect(out).toBe(''); expect(err).toBe('');
    const usage=JSON.parse(readFileSync(join(dir,'.config/tokenlayer/usage.json'),'utf8'));
    expect(usage.accounts.map((a:any)=>({status:a.status,active:a.active,weekly_pct:a.weekly_pct}))).toEqual([
      {status:'allowed',active:true,weekly_pct:40},{status:'rejected',active:false,weekly_pct:40}]);
    const sent=JSON.parse(readFileSync(join(dir,'sent.json'),'utf8'));
    for(const driver of ['codex','cursor']){
      expect(sent.vendors[driver].quota_source).toBe('m4-t3-default');
      expect(sent.vendors[driver].source_generation).toEqual(usage.vendors[driver].source_generation);
      expect(sent.vendors[driver].observed_at).toBe(at);
      expect(sent.vendors[driver].windows).toHaveLength(1);
    }
    expect(JSON.stringify(sent).includes('@')).toBe(false);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
