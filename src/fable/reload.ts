import {closeSync,openSync,readFileSync,writeFileSync,fsyncSync,renameSync,lstatSync,fchmodSync,fchownSync,unlinkSync} from 'node:fs';
import {dirname,join,basename} from 'node:path';

function parse(text: string): unknown { return Bun.YAML.parse(text); }
function ttl(value: unknown): unknown {
  if (!value || typeof value!=='object' || !('routing' in value)) throw Error('reload config invalid');
  const routing=value.routing;
  if(!routing || typeof routing!=='object' || !('session-affinity-ttl' in routing)) throw Error('reload TTL missing');
  return routing['session-affinity-ttl'];
}
/** Toggle equivalent TTL spellings; never emit config bytes, including on errors. */
export function toggleAffinityTtl(path: string, readBack: (path:string)=>string = p=>readFileSync(p,'utf8')): void {
  const metadata=lstatSync(path);
  if(!metadata.isFile() || metadata.isSymbolicLink()) throw Error('reload requires regular config file');
  const originalBytes=readFileSync(path);
  const before=originalBytes.toString('utf8');
  if(!Buffer.from(before).equals(originalBytes)) throw Error('reload config encoding invalid');
  let replacement: string;
  try {
    const value=ttl(parse(before));
    if(value!=='1h' && value!=='3600s') throw Error();
    const lines=before.split(/(?<=\n)/);
    let inRouting=false, matches=0;
    replacement=lines.map(line=>{
      if(/^routing:\s*(?:#.*)?\r?\n?$/.test(line)) {if(inRouting) throw Error();inRouting=true;return line;}
      if(inRouting && /^\S/.test(line) && !line.startsWith('#')) inRouting=false;
      if(!inRouting || !/^  session-affinity-ttl:/.test(line)) return line;
      matches++;
      const pattern=/^(  session-affinity-ttl:\s*)(["'])(1h|3600s)\2([ \t]*(?:#[^\r\n]*)?\r?\n?)$/;
      if(!pattern.test(line)) throw Error();
      return line.replace(pattern,(_,prefix,quote,old,suffix)=>prefix+quote+(old==='1h'?'3600s':'1h')+quote+suffix);
    }).join('');
    if(matches!==1 || ttl(parse(replacement))==value) throw Error();
  } catch {throw Error('reload config or TTL invalid');}
  const stamp=new Date().toISOString().replaceAll(':','-')+'-'+crypto.randomUUID();
  const backup=path+'.backup-'+stamp;
  function atomic(target:string, bytes:string) {
    const temp=join(dirname(target),'.'+basename(target)+'.'+crypto.randomUUID());
    const fd=openSync(temp,'wx',metadata.mode&0o7777);
    try {
      writeFileSync(fd,bytes);
      fchownSync(fd,metadata.uid,metadata.gid);
      fchmodSync(fd,metadata.mode&0o7777);
      fsyncSync(fd);
    } catch {closeSync(fd);unlinkSync(temp);throw Error('reload write failed');}
    closeSync(fd);renameSync(temp,target);
    const dir=openSync(dirname(target),'r');try {fsyncSync(dir)} finally {closeSync(dir)}
  }
  // Back up before modifying the watched file; backups live beside it, never in logs.
  atomic(backup,before);
  if(readFileSync(path,'utf8')!==before) throw Error('reload config changed concurrently');
  try {
    atomic(path,replacement);
    const after=readBack(path);
    // Exact comparison proves every byte outside the one matched scalar stayed intact.
    if(after!==replacement || ttl(parse(after))!==ttl(parse(replacement))) throw Error();
    const actual=lstatSync(path);
    if(actual.mode!==metadata.mode || actual.uid!==metadata.uid || actual.gid!==metadata.gid) throw Error();
  } catch {
    try {atomic(path,readFileSync(backup,'utf8'));}
    catch {throw Error('reload verification failed; backup restore failed');}
    throw Error('reload verification failed; backup restored');
  }
}
