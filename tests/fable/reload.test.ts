import {test,expect} from 'bun:test';
import {mkdtempSync,writeFileSync,readFileSync,statSync,readdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {toggleAffinityTtl} from '../../src/fable/reload';
function fixture(fn:(path:string, original:string)=>void) {
 const dir=mkdtempSync(join(import.meta.dir,'../../.local/ttl-test-'));
 const original='# fixture only\nport: 8317\nrouting:\n  strategy: fill-first\n  session-affinity-ttl: "1h" # keep comment\n  session-affinity: true\nfixture-value: unchanged\n';
 const path=join(dir,'proxy.conf');writeFileSync(path,original,{mode:0o640});
 try {fn(path,original)} finally {rmSync(dir,{recursive:true,force:true})}
}
test('TTL toggle changes exactly one value, preserves metadata and stores backup',()=>fixture((path,original)=>{
 const before=statSync(path);toggleAffinityTtl(path);
 expect(readFileSync(path,'utf8')).toBe(original.replace('"1h"','"3600s"'));
 expect([statSync(path).mode,statSync(path).uid,statSync(path).gid]).toEqual([before.mode,before.uid,before.gid]);
 const backup=readdirSync(join(path,'..')).find(x=>x.startsWith('proxy.conf.backup-'))!;
 expect(readFileSync(join(path,'..',backup),'utf8')).toBe(original);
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
