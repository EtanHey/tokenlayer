import {test,expect} from 'bun:test';
import {mkdirSync,mkdtempSync,writeFileSync,readFileSync,statSync,readdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {toggleAffinityTtl} from '../../src/fable/reload';
const fourSpaceConfig=`config-version: 8
server:
    host: "127.0.0.1"
    port: 8317
routing:
    force-model-prefix: true
    strategy: "fill-first"
    session-affinity: true
    session-affinity-ttl: "1h"
    session-affinity-subagents: true
    session-affinity-rebind-on: "quota"
    retry:
        request-retry: 3
        max-retry-interval: 30
upstream:
    claude:
        model-level-cooling: true
`;
function fixture(fn:(path:string, original:string)=>void, config?:string) {
 mkdirSync(join(import.meta.dir,'../../.local'),{recursive:true});
 const dir=mkdtempSync(join(import.meta.dir,'../../.local/ttl-test-'));
 const original=config ?? '# fixture only\nport: 8317\nrouting:\n  strategy: fill-first\n  session-affinity-ttl: "1h" # keep comment\n  session-affinity: true\nfixture-value: unchanged\n';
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

for(const spaces of [2,4]) {
 test(`${spaces}-space routing toggles exactly its direct TTL in both directions`,()=>{
  const config=spaces===4?fourSpaceConfig:fourSpaceConfig.replace(/^( +)/gm,indent=>' '.repeat(indent.length/2));
  fixture((path,original)=>{
   toggleAffinityTtl(path);
   expect(readFileSync(path,'utf8')).toBe(original.replace('"1h"','"3599s"'));
   toggleAffinityTtl(path);
   expect(readFileSync(path,'utf8')).toBe(original);
  },config);
 });
}
test('four-space routing skips blank/comment lines and preserves single quotes and comments',()=>fixture((path,original)=>{
 toggleAffinityTtl(path);
 expect(readFileSync(path,'utf8')).toBe(original.replace("'1h'","'3599s'"));
},fourSpaceConfig.replace('routing:\n','routing:\n  # not a child\n\n').replace('"1h"',"'1h' # keep comment")));
for(const spaces of [2,4]) {
 test(`${spaces}-space routing refuses a nested-only TTL without writing`,()=>fixture((path,original)=>{
  expect(()=>toggleAffinityTtl(path)).toThrow();
  expect(readFileSync(path,'utf8')).toBe(original);
  expect(readdirSync(join(path,'..'))).toEqual(['proxy.conf']);
 },`routing:\n${' '.repeat(spaces)}retry:\n${' '.repeat(spaces*2)}session-affinity-ttl: "1h"\n`));
 test(`${spaces}-space routing leaves a nested TTL intact`,()=>fixture((path,original)=>{
  toggleAffinityTtl(path);
  expect(readFileSync(path,'utf8')).toBe(original.replace('"1h"','"3599s"'));
 },`routing:\n${' '.repeat(spaces)}session-affinity-ttl: "1h"\n${' '.repeat(spaces)}retry:\n${' '.repeat(spaces*2)}session-affinity-ttl: "1h"\n`));
}
test('duplicate routing TTL is refused without writing',()=>fixture((path,original)=>{
 const duplicate=original.replace('  session-affinity: true','  session-affinity-ttl: "1h"');
 writeFileSync(path,duplicate);
 expect(()=>toggleAffinityTtl(path)).toThrow();
 expect(readFileSync(path,'utf8')).toBe(duplicate);
}));
test('pruning preserves handmade backup names and their permissions',()=>fixture(path=>{
 const names=['proxy.conf.backup-manual','proxy.conf.backup-2026-11-28T12-00-00.000Z-not-a-uuid','proxy.conf.backup-2026-11-28T12-00-00.000Z-00000000-0000-4000-8000-000000000000.notes'];
 for(const name of names) writeFileSync(join(path,'..',name),'handmade fixture',{mode:0o640});
 for(let i=0;i<6;i++) toggleAffinityTtl(path);
 for(const name of names) {
  expect(readFileSync(join(path,'..',name),'utf8')).toBe('handmade fixture');
  expect(statSync(join(path,'..',name)).mode & 0o777).toBe(0o640);
 }
 expect(readdirSync(join(path,'..')).filter(name=>name.startsWith('proxy.conf.backup-'))).toHaveLength(names.length+3);
}));
