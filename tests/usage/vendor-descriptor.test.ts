import {expect,test} from 'bun:test';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';

// A separate process keeps the frozen-handle fixture out of every sibling module's fs imports.
for(const changed of ['none','mtimeMs','ctimeMs','size','directory','oversized','malformed'])test('vendor descriptor stays frozen and closes on '+changed,async()=>{
  const dir=mkdtempSync(join(tmpdir(),'vendor-fd-'));
  try{
    const script=join(dir,'case.ts');
    writeFileSync(script,`const fs=require('node:fs/promises');
const changed=${JSON.stringify(changed)};let closed=0,stats=0,reads=0;
const now=Date.now(),cache={driver:'codex',instanceId:'codex',enabled:true,status:'ready',auth:{status:'authenticated',email:'fixture'+'@example.invalid'},
usageLimits:{checkedAt:new Date(now).toISOString(),windows:[{id:'primary',kind:'session',usedPercent:20,windowDurationMins:300}]}};
fs.readdir=async()=>['codex.json'];fs.open=async()=>({
stat:async()=>{const s={mtimeMs:1,ctimeMs:2,ino:3,size:10,isFile:()=>changed!=='directory'};if(changed==='oversized')s.size=1048577;
 if(stats++ && ['mtimeMs','ctimeMs','size'].includes(changed))s[changed]++;return s;},
readFile:async()=>{reads++;return changed==='malformed'?'{':JSON.stringify(cache);},close:async()=>{closed++;}});
const {readVendors}=await import(${JSON.stringify(resolve('src/usage/vendors.ts'))});
const row=(await readVendors('/generated',now,${JSON.stringify(dir)})).codex;
process.stdout.write(JSON.stringify({pct:row.pct,bound:typeof row.account_handle==='string',closed,reads}));`);
    const p=Bun.spawn([process.execPath,script],{stdout:'pipe',stderr:'pipe'});
    const [out,err,code]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
    expect(code,err).toBe(0);
    const result=JSON.parse(out);
    expect(result.closed).toBe(1);
    expect(result.pct).toBe(changed==='none'?20:null);
    expect(result.bound).toBe(changed==='none');
    if(['directory','oversized'].includes(changed))expect(result.reads).toBe(0);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
