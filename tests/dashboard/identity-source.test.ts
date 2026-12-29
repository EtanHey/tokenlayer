import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, chmodSync, existsSync, writeFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readVendorIdentity, readVendorProof } from '../../src/dashboard/identity';
import { localVendorSource } from '../../src/dashboard/vendor-sources';
import { accountKey } from '../../src/lib/account-handle';
import { readVendors } from '../../src/usage/vendors';
import { envelope } from '../../src/usage/vendor-transfer';

for (const provider of ['codex','cursor'] as const) test(provider+' stable reveal uses current authentication across quota cache rewrites',async()=>{
  const home=mkdtempSync(join(tmpdir(),'mask-source-')), dir=join(home,'.config/tokenlayer'), cacheDir=join(home,'.t3/caches');
  try {
    mkdirSync(dir,{recursive:true}); mkdirSync(cacheDir,{recursive:true});
    const key=accountKey(dir)!;
    expect(key.length).toBe(32);
    expect(key.equals(accountKey(dir)!)).toBe(true);
    expect(statSync(join(dir,'account-mask.key')).mode & 0o777).toBe(0o600);
    // The deployed Bun subprocess verifies against the OS clock even when another test uses fake timers.
    const now=statSync(join(dir,'account-mask.key')).mtimeMs, current=new Date(now).toISOString(), old=new Date(now-86400_000).toISOString();
    const email=(n:string)=>n+'@example.invalid';
    const cache={driver:provider,instanceId:String(provider),enabled:true,status:'ready',checkedAt:current,
      auth:{status:'authenticated',email:email('first'),workspaceId:'one'},usageLimits:{checkedAt:old,windows:[]}};
    const save=(c=cache)=>{writeFileSync(join(cacheDir,'next'),JSON.stringify(c));renameSync(join(cacheDir,'next'),join(cacheDir,provider+'.json'));};
    const publish=async()=>{
      const vendors=await readVendors(cacheDir,now,dir);
      writeFileSync(join(dir,'usage.json'),JSON.stringify({vendors}));
      return envelope(vendors).vendors[provider].account_handle;
    };
    save(); const handle=(await publish())!;
    expect(handle).toMatch(/^[a-f0-9]{32}$/);
    const bundled=await Bun.build({entrypoints:[new URL('../../src/dashboard/identity.ts',import.meta.url).pathname],target:'bun',outdir:join(home,'bundle')});
    expect(bundled.success).toBe(true);
    const deployed = await import(bundled.outputs[0]!.path) as {readVendorIdentity: typeof readVendorIdentity; readVendorProof: typeof readVendorProof};
    const switchHook=join(home,'switch.ts'), switched=join(home,'switched');
    writeFileSync(switchHook,`const fs=require('node:fs'), open=fs.openSync, file=${JSON.stringify(join(cacheDir,provider+'.json'))};
let reads=0;
fs.openSync=function(path,...args){
  if(path===file && ++reads===2) {
    fs.renameSync(file+'.next',file);
    fs.writeFileSync(${JSON.stringify(switched)},'switched');
  }
  return open.call(this,path,...args);
};`);
    const probe=(switchDuringRead=false)=>async(remote: string)=>{
      // Run the actual production shell quoting and Bun bundle, replacing only the fixture home and executable.
      const executable=JSON.stringify(process.execPath)+(switchDuringRead?' --preload '+JSON.stringify(switchHook):'');
      const script=remote.replace('~/.bun/bin/bun',executable).replaceAll('os.homedir()',JSON.stringify(home));
      const proc=Bun.spawn(['/bin/sh','-c',script],{stdout:'pipe',stderr:'pipe'});
      const [stdout,stderr,exitCode]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited]);
      expect(exitCode===0 && stderr==='').toBe(true);
      return {stdout,stderr,exitCode};
    };
    const read = (switchDuringRead = false) => deployed.readVendorIdentity(provider, handle, probe(switchDuringRead));
    const challenge = 'c'.repeat(64);
    const expected = (await readVendors(cacheDir, now, dir, challenge))[provider]!.account_proof;
    expect(expected).toMatch(/^[a-f0-9]{32}$/);
    expect(await deployed.readVendorProof(provider, handle, challenge, async remote => {
      const result = await probe()(remote);
      expect(Object.keys(JSON.parse(result.stdout))).toEqual(['proof']);
      return result;
    })).toBe(expected);
    expect(await read()===cache.auth.email).toBe(true);
    cache.usageLimits.checkedAt=new Date(0).toISOString(); save();
    expect(await read()===cache.auth.email).toBe(true);
    expect(await publish()===handle).toBe(true);
    if (provider === 'codex') {
      // T3 reports a provider warning when model discovery times out, even with a current sign-in.
      const warning = {...cache, status: 'warning'};
      save(warning);
      expect(await publish()).toBe(handle);
      expect(await read() === cache.auth.email).toBe(true);
      save({...warning, auth: {...warning.auth, status: 'unauthenticated'}});
      expect(await read()).toBeNull();
      save();
    }
    const replacement={...cache,auth:{...cache.auth,email:email('second')}};
    writeFileSync(join(cacheDir,provider+'.json.next'),JSON.stringify(replacement));
    expect(await read(true)===null).toBe(true);
    expect(existsSync(switched)).toBe(true);
    for(const change of [
      (c:typeof cache)=>{c.auth.email=email('second');}, c=>{c.auth.workspaceId='two';}, c=>{c.auth.status='unauthenticated';},
      c=>{c.auth.email='';}, c=>{c.enabled=false;}, c=>{c.status='error';}, c=>{c.checkedAt=old;},
      c=>{c.checkedAt=new Date(now+86400_000).toISOString();}, c=>{c.instanceId='other';}
    ] as Array<(c:typeof cache)=>void>) {
      const copy=structuredClone(cache);change(copy);save(copy);expect(await read()===null).toBe(true);
    }
    save();
    const keyPath=join(dir,'account-mask.key');
    chmodSync(keyPath,0o644);
    expect(accountKey(dir)).toBeNull(); expect(await read()===null).toBe(true);
    chmodSync(keyPath,0o600);
    cache.auth.email=email('second'); save();
    expect(await publish()===handle).toBe(false);
    expect(await read()===null).toBe(true);
    save();writeFileSync(join(dir,'usage.json'),JSON.stringify({vendors:{[provider]:{source:'t3-cache:custom',account_handle:handle}}}));
    expect(await read()===null).toBe(true);
  } finally {rmSync(home,{recursive:true,force:true});}
});

test('source errors and malformed replies stay private',async()=>{
  for(const stdout of ['{}','not JSON','x'.repeat(1025),JSON.stringify({email:'invalid'})])
    expect(await readVendorIdentity('codex','a'.repeat(32),async()=>({stdout,exitCode:0,stderr:'private'}))).toBeNull();
});

test('a confirmed pair survives dashboard restart and a changed local sign-in needs a fresh proof', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vendor-pairs-'));
  const cache = join(dir, 'cache');
  try {
    mkdirSync(cache);
    const now = Date.now(), remote = 'a'.repeat(32);
    const save = (name: string) => writeFileSync(join(cache, 'codex.json'), JSON.stringify({
      driver:'codex', instanceId:'codex', status:'ready', enabled:true,
      auth:{status:'authenticated', email:name + '@example.invalid'},
    }));
    save('first');
    const pair = localVendorSource(cache, dir, async (_id, _remote, key) =>
      (await readVendors(cache, now, dir, key)).codex!.account_proof ?? null);
    const first = (await pair.read(now)).codex!.account_handle!;
    expect(await pair.match('codex', first, remote)).toBe(true);
    const disk = join(dir, 'vendor-account-pairs.json');
    expect(statSync(disk).mode & 0o777).toBe(0o600);
    const offline = localVendorSource(cache, dir, async () => null);
    expect(await offline.match('codex', first, remote)).toBe(true);
    save('second');
    const second = (await offline.read(now)).codex!.account_handle!;
    expect(second === first).toBe(false);
    expect(await offline.match('codex', second, remote)).toBeNull();
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
});

test('a matched pair that could not be saved is saved with a later match, and then survives a restart without network', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'account-pair-unsaved-')), cache = join(dir, 'caches'), now = Date.now();
  const disk = join(dir, 'vendor-account-pairs.json'), remote = '2'.repeat(32);
  try {
    mkdirSync(cache);
    accountKey(dir);
    writeFileSync(join(cache, 'codex.json'), JSON.stringify({driver:'codex', instanceId:'codex', enabled:true, status:'ready', checkedAt:new Date(now).toISOString(),
      auth:{status:'authenticated', email:'someone@example.com'}}));
    let asked = 0;
    const pair = localVendorSource(cache, dir, async (_id, _remote, key) => { asked++; return (await readVendors(cache, now, dir, key)).codex!.account_proof ?? null; });
    const local = (await pair.read(now)).codex!.account_handle!;
    mkdirSync(disk); // nothing can be put in its place
    expect(await pair.match('codex', local, remote)).toBe(true);
    expect(statSync(disk).isDirectory()).toBe(true);
    rmSync(disk, {recursive:true});
    expect(await pair.match('codex', local, remote)).toBe(true);
    const restarted = localVendorSource(cache, dir, async () => null);
    expect(await restarted.match('codex', local, remote)).toBe(true);
    expect(asked).toBe(1); // the answer is known: only the saving was missing
    const saved = statSync(disk).mtimeMs, ino = statSync(disk).ino;
    await pair.match('codex', local, remote);
    expect([statSync(disk).mtimeMs, statSync(disk).ino]).toEqual([saved, ino]); // once saved, it is left alone
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
});
