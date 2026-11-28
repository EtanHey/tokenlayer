import {closeSync,openSync,readFileSync,writeFileSync,fsyncSync,renameSync,lstatSync,fchmodSync,fchownSync,unlinkSync,readdirSync,mkdirSync,chmodSync} from 'node:fs';
import {flockLock} from '../hubupdate/run';
import {createHash} from 'node:crypto';
import {dirname,join,basename} from 'node:path';

function parse(text: string): unknown { return Bun.YAML.parse(text); }
function ttl(value: unknown): unknown {
  if (!value || typeof value!=='object' || !('routing' in value)) throw Error('reload config invalid');
  const routing=value.routing;
  if(!routing || typeof routing!=='object' || !('session-affinity-ttl' in routing)) throw Error('reload TTL missing');
  return routing['session-affinity-ttl'];
}
/** Toggle different parsed durations to rebuild the upstream selector; never emit config bytes, including on errors. */
export function toggleAffinityTtl(path: string, readBack: (path:string)=>string = p=>readFileSync(p,'utf8'), io: {rename?: typeof renameSync} = {}): void {
  const metadata=lstatSync(path);
  if(!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink!==1) throw Error('reload requires regular config file');
  const originalBytes=readFileSync(path);
  const before=originalBytes.toString('utf8');
  if(!Buffer.from(before).equals(originalBytes)) throw Error('reload config encoding invalid');
  let replacement: string;
  try {
    const value=ttl(parse(before));
    if(value!=='1h' && value!=='3599s') throw Error();
    const lines=before.split(/(?<=\n)/);
    let inRouting=false, matches=0;
    replacement=lines.map(line=>{
      if(/^routing:\s*(?:#.*)?\r?\n?$/.test(line)) {if(inRouting) throw Error();inRouting=true;return line;}
      if(inRouting && /^\S/.test(line) && !line.startsWith('#')) inRouting=false;
      if(!inRouting || !/^  session-affinity-ttl:/.test(line)) return line;
      matches++;
      const pattern=/^(  session-affinity-ttl:\s*)(["'])(1h|3599s)\2([ \t]*(?:#[^\r\n]*)?\r?\n?)$/;
      if(!pattern.test(line)) throw Error();
      return line.replace(pattern,(_,prefix,quote,old,suffix)=>prefix+quote+(old==='1h'?'3599s':'1h')+quote+suffix);
    }).join('');
    if(matches!==1 || ttl(parse(replacement))==value) throw Error();
  } catch {throw Error('reload config or TTL invalid');}
  const stamp=new Date().toISOString().replaceAll(':','-')+'-'+crypto.randomUUID();
  const backup=path+'.backup-'+stamp;
  function atomic(target:string, bytes:string, mode=metadata.mode&0o7777, check?:()=>void) {
    const temp=join(dirname(target),'.'+basename(target)+'.'+crypto.randomUUID());
    const fd=openSync(temp,'wx',mode);
    try {
      writeFileSync(fd,bytes);
      fchownSync(fd,metadata.uid,metadata.gid);
      fchmodSync(fd,mode);
      fsyncSync(fd);
    } catch {closeSync(fd);unlinkSync(temp);throw Error('reload write failed');}
    closeSync(fd);
    try {check?.();(io.rename ?? renameSync)(temp,target);} catch(error) {unlinkSync(temp);throw error;}
    const dir=openSync(dirname(target),'r');try {fsyncSync(dir)} finally {closeSync(dir)}
  }
  // Back up before modifying the watched file; backups live beside it, never in logs.
  atomic(backup,before,0o600);
  const backups=readdirSync(dirname(path)).filter(n=>n.startsWith(basename(path)+'.backup-') && n!==basename(backup))
    .sort((a,b)=>lstatSync(join(dirname(path),a)).mtimeMs-lstatSync(join(dirname(path),b)).mtimeMs || a.localeCompare(b));
  for(const old of backups.slice(0,-2)) unlinkSync(join(dirname(path),old));
  for(const kept of backups.slice(-2)) chmodSync(join(dirname(path),kept),0o600);
  const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
  const unchanged=()=>{
    const current=lstatSync(path);
    if(current.mtimeMs!==metadata.mtimeMs || current.ino!==metadata.ino || hash(readFileSync(path))!==hash(originalBytes))
      throw Error('reload config changed concurrently');
  };
  unchanged();
  atomic(path,replacement,metadata.mode&0o7777,unchanged);
  try {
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

/** Coordinate the entire edit/readback with hubupdate's existing kernel lock. */
export function reloadWithHubupdateLock(path:string, lockPath:string) {
 mkdirSync(dirname(lockPath),{recursive:true,mode:0o700});
 const release=flockLock(lockPath);
 if(!release) throw Error('hubupdate holds reload lock');
 try {toggleAffinityTtl(path);} finally {release();}
}
