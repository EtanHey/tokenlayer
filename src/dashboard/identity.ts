import { accountHandle, vendorScope } from '../lib/account-handle';
import { writeIdentityWireReply } from '../lib/egress';
import { sshM4Async } from './tools';

export type IdentityProvider = 'codex' | 'cursor';
export const isHandle = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);

/** Check the selected source and its current authenticated account twice. A benign cache replacement
 * keeps its handle. A sign-out, changed selection or expired provider status withholds the address. */
export async function readVendorIdentity(provider: IdentityProvider, handle: string, probe = sshM4Async): Promise<string | null> {
  if (!isHandle(handle) || !['codex','cursor'].includes(provider)) return null;
  const code = `const scope=${vendorScope.toString()}, derive=${accountHandle.toString()}, reply=${writeIdentityWireReply.toString()};
const provider=${JSON.stringify(provider)}, handle=${JSON.stringify(handle)};
try {
 const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
 const dir=path.join(os.homedir(),'.config/tokenlayer');
 const keyFile=path.join(dir,'account-mask.key');
 const keyStat=fs.lstatSync(keyFile);
 if(!keyStat.isFile()||(keyStat.mode & 0o077)||keyStat.size!==32)throw 0;
 const key=fs.readFileSync(keyFile);
 if(key.length!==32)throw 0;
 const read=p=>{const fd=fs.openSync(p,'r');try{const s=fs.fstatSync(fd);if(!s.isFile()||s.size>1048576)throw 0;return JSON.parse(fs.readFileSync(fd,'utf8'));}finally{fs.closeSync(fd);}};
 const selected=()=>{const row=read(path.join(dir,'usage.json')).vendors?.[provider];return row?.source==='t3-cache:'+provider && row.account_handle===handle;};
 const current=()=>{
   const c=read(path.join(os.homedir(),'.t3/caches',provider+'.json')), parts=scope(c,provider);
   const age=Date.now()-Date.parse(c.checkedAt);
   return parts && age>=-60000 && age<=600000 && derive(key,parts,c.auth.email)===handle ? c.auth.email : null;
 };
 const email=selected() && current();
 reply(email && selected() && current()===email ? email : null);
} catch {reply(null);}`;
  const remote = `~/.bun/bin/bun -e '${code.replaceAll("'", "'\\''")}'`;
  try {
    const result = await probe(remote);
    if (result.exitCode !== 0 || result.stdout.length > 1024) return null;
    const email = JSON.parse(result.stdout).email;
    return typeof email === 'string' && email.length <= 254 && /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email) ? email : null;
  } catch { return null; }
}
