import { expect, test } from 'bun:test';
import { cacheIdentity, readVendorIdentity } from '../../src/dashboard/identity';
import { vendorReading } from '../../src/usage/vendors';
import { envelope } from '../../src/usage/vendor-transfer';
const now = Date.now(), iso = new Date(now).toISOString();
const email = (name: string) => `${name}@example.invalid`;
function fixture(driver: 'codex'|'cursor' = 'codex') {
  const c = {driver, instanceId:driver, enabled:true, status:'ready', auth:{status:'authenticated',email:email(driver)},
    usageLimits:{checkedAt:iso,windows:[{id:driver==='codex'?'primary':'totalPercentUsed',kind:'session',usedPercent:20,windowDurationMins:300,resetsAt:new Date(now+3600_000).toISOString()}]}};
  const row = envelope({[driver]:vendorReading(c,now)},now).vendors[driver];
  return {c, reading:{observed_at:row.observed_at!,windows:row.windows!,source_generation:{mtime_ms:now,ctime_ms:now,ino:1}}};
}
for (const provider of ['codex','cursor'] as const) test(`identity source: ${provider} matches the real quota normalizer; wrong account/time/window fails closed`, () => {
  const {c,reading} = fixture(provider);
  expect(cacheIdentity(c,provider,reading,now)).toBe(email(provider));
  for (const mutate of [
    (x:any)=>x.auth.status='unauthenticated', (x:any)=>delete x.auth.email, (x:any)=>x.enabled=false,
    (x:any)=>x.driver='other', (x:any)=>x.usageLimits.checkedAt=new Date(now-1000).toISOString(),
    (x:any)=>x.usageLimits.windows[0].usedPercent=21, (x:any)=>x.usageLimits.windows[0].resetsAt=null,
    (x:any)=>x.usageLimits.unavailable={reason:'probeFailed'}, (x:any)=>x.status='error',
  ]) { const copy=structuredClone(c); mutate(copy); expect(cacheIdentity(copy,provider,reading,now)).toBeNull(); }
  expect(cacheIdentity(c,provider,reading,now+700_000)).toBeNull();
  expect(cacheIdentity(c,provider,{...reading,windows:[]},now)).toBeNull();
});
test('identity source: remote probe errors, oversized or malformed replies never echo private dependency text', async () => {
  const {reading} = fixture();
  for (const stdout of ['not json','x'.repeat(1025),JSON.stringify({email:'not-an-address'}),'{}'])
    expect(await readVendorIdentity('codex',reading,async () => ({exitCode:0,stdout,stderr:email('private')}))).toBeNull();
  expect(await readVendorIdentity('codex',reading,async () => {throw Error(email('private'));})).toBeNull();
  expect(await readVendorIdentity('codex',reading,async command => {
    expect(command).not.toContain(email('codex'));
    return {exitCode:0,stdout:JSON.stringify({email:email('generated')}),stderr:''};
  })).toBe(email('generated'));
});

test('identity source: the shipped remote program reads only its selected quota cache, not a different signed-in instance', async () => {
  const {mkdtempSync,mkdirSync,writeFileSync,rmSync,statSync} = await import('node:fs');
  const {tmpdir} = await import('node:os');
  const dir=mkdtempSync(tmpdir()+'/identity-source-');
  const {c,reading}=fixture();
  const save=(file:string,data:unknown)=>writeFileSync(dir+file,JSON.stringify(data));
  mkdirSync(dir+'/.config/tokenlayer',{recursive:true}); mkdirSync(dir+'/.t3/caches',{recursive:true});
  save('/.t3/caches/codex.json',c);
  save('/.t3/caches/other.json',{...c,instanceId:'other',auth:{status:'authenticated',email:email('other')}});
  const st=statSync(dir+'/.t3/caches/codex.json');
  reading.source_generation={mtime_ms:st.mtimeMs,ctime_ms:st.ctimeMs,ino:st.ino};
  let selected:any={...vendorReading(c,now),source_generation:reading.source_generation};
  save('/.config/tokenlayer/usage.json',{vendors:{codex:selected}});
  // Execute the production program, substituting only its home root with a throwaway fixture directory.
  const probe=async(remote:string)=>{
    const encoded=remote.slice("~/.bun/bin/bun -e '".length,-1).replaceAll("'\\''", "'");
    const code=encoded.replaceAll('os.homedir()',JSON.stringify(dir));
    const p=Bun.spawn([process.execPath,'-e',code],{stdout:'pipe',stderr:'pipe'});
    const [stdout,stderr,exitCode]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
    return {stdout,stderr,exitCode};
  };
  try {
    expect(await readVendorIdentity('codex',reading,probe)).toBe(email('codex'));
    // Deployment bundles the dashboard; both serialized functions must remain self-contained in the real Bun bundle.
    const built=await Bun.build({entrypoints:[new URL('../../src/dashboard/identity.ts',import.meta.url).pathname],target:'bun',outdir:dir+'/bundle'});
    expect(built.success).toBe(true);
    const bundled=await import(built.outputs[0]!.path);
    expect(await bundled.readVendorIdentity('codex',reading,probe)).toBe(email('codex'));
    // The same default file changes sign-in while retaining the old quota fields. Publication is now unproven.
    save('/.t3/caches/codex.json',{...c,auth:{status:'authenticated',email:email('changed')}});
    expect(await readVendorIdentity('codex',reading,probe)).toBeNull();
    save('/.t3/caches/codex.json',c);
    // A different instance with identical numeric quota is unproven, so never reveal its identity.
    selected={...selected,source:'t3-cache:other'}; save('/.config/tokenlayer/usage.json',{vendors:{codex:selected}});
    expect(await readVendorIdentity('codex',reading,probe)).toBeNull();
    selected={...selected,observed_at:new Date(now-1000).toISOString()}; save('/.config/tokenlayer/usage.json',{vendors:{codex:selected}});
    expect(await readVendorIdentity('codex',reading,probe)).toBeNull();
  } finally {rmSync(dir,{recursive:true,force:true});}
});
