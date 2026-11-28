import {test,expect} from 'bun:test';
import {mkdirSync,mkdtempSync,writeFileSync,readFileSync,statSync,readdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {toggleAffinityTtl} from '../../src/fable/reload';
function fixture(fn:(path:string, original:string)=>void) {
 mkdirSync(join(import.meta.dir,'../../.local'),{recursive:true});
 const dir=mkdtempSync(join(import.meta.dir,'../../.local/ttl-test-'));
 const original='# fixture only\nport: 8317\nrouting:\n  strategy: fill-first\n  session-affinity-ttl: "1h" # keep comment\n  session-affinity: true\nfixture-value: unchanged\n';
 const path=join(dir,'proxy.conf');writeFileSync(path,original,{mode:0o640});
 try {fn(path,original)} finally {rmSync(dir,{recursive:true,force:true})}
}
test('TTL toggle changes exactly one value, preserves metadata and stores backup',()=>fixture((path,original)=>{
 const before=statSync(path);toggleAffinityTtl(path);
 expect(readFileSync(path,'utf8')).toBe(original.replace('"1h"','"3599s"'));
 expect([statSync(path).mode,statSync(path).uid,statSync(path).gid]).toEqual([before.mode,before.uid,before.gid]);
 const backup=readdirSync(join(path,'..')).find(x=>x.startsWith('proxy.conf.backup-'))!;
 expect(readFileSync(join(path,'..',backup),'utf8')).toBe(original);
 expect(statSync(join(path,'..',backup)).mode & 0o777).toBe(0o600);
 toggleAffinityTtl(path);expect(readFileSync(path,'utf8')).toBe(original);
}));
test('unexpected TTL refuses without modifying any bytes',()=>fixture((path,original)=>{
 writeFileSync(path,original.replace('"1h"','"2h"'));const before=readFileSync(path,'utf8');
 expect(()=>toggleAffinityTtl(path)).toThrow();expect(readFileSync(path,'utf8')).toBe(before);
}));
test('a mismatching readback restores the backup before reporting failure',()=>fixture((path,original)=>{
 expect(()=>toggleAffinityTtl(path,p=>{writeFileSync(p,'corrupted');return 'corrupted'})).toThrow('backup restored');
 expect(readFileSync(path,'utf8')).toBe(original);
}));

test('backups are bounded to three private files',()=>fixture((path)=>{
 for(let i=0;i<6;i++) toggleAffinityTtl(path);
 const backups=readdirSync(join(path,'..')).filter(n=>n.startsWith('proxy.conf.backup-'));
 expect(backups).toHaveLength(3);
 for(const b of backups) expect(statSync(join(path,'..',b)).mode & 0o777).toBe(0o600);
}));

test('failed rename cleans its private temp file',()=>fixture((path,original)=>{
 expect(()=>toggleAffinityTtl(path,undefined,{rename:()=>{throw Error('fixture rename failure')}})).toThrow();
 expect(readdirSync(join(path,'..')).some(n=>n.startsWith('.proxy.conf'))).toBe(false);
 expect(readFileSync(path,'utf8')).toBe(original);
}));
test('hubupdate lock defers the reload without writing the config',async()=>{
 const {flockLock}=await import('../../src/hubupdate/run');
 const {reloadWithHubupdateLock}=await import('../../src/fable/reload');
 fixture((path,original)=>{
  const lock=join(path,'..','run.lock'),release=flockLock(lock)!;
  try {expect(()=>reloadWithHubupdateLock(path,lock)).toThrow('hubupdate');expect(readFileSync(path,'utf8')).toBe(original);}
  finally {release();}
  reloadWithHubupdateLock(path,lock);expect(readFileSync(path,'utf8')).toContain('3599s');
 });
});

test('toggle changes parsed duration, matching the model selector-swap guard',()=>fixture((path)=>{
 const parse=(value:string)=>{const m=/^(\d+)(h|s)$/.exec(value)!;return Number(m[1])*(m[2]==='h'?3600:1)};
 const scalar=()=>/session-affinity-ttl: "([^"]+)"/.exec(readFileSync(path,'utf8'))![1];
 const before=parse(scalar());toggleAffinityTtl(path);const after=parse(scalar());
 expect(before).toBe(3600);expect(after).toBe(3599);expect(after).not.toBe(before);
 expect(parse('3600s')).toBe(parse('1h'));
 const model=readFileSync(new URL('../../formal/hub-routing/HubRouting.tla',import.meta.url),'utf8');
 expect(model).toContain('IF s.routingTtl=3600 THEN 3599 ELSE 3600)#s.routingTtl');
}));
