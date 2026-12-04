import { obj, type SourceGeneration } from '../usage/vendor-transfer';
import { sshM4Async } from './tools';
import { writeIdentityWireReply } from '../lib/egress';

export type IdentityProvider = 'codex' | 'cursor';
export type IdentityReading = {observed_at:string; windows:unknown[]; source_generation:SourceGeneration};
export const validEmail = (v: unknown): v is string => typeof v === 'string' && v.length <= 254 && /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(v);
export const sameReading = (a: unknown, b: unknown) => {
  const x = obj(a), y = obj(b);
  return x.observed_at === y.observed_at && Array.isArray(x.windows) && x.windows.length > 0 &&
    JSON.stringify(x.windows) === JSON.stringify(y.windows) && JSON.stringify(x.source_generation) === JSON.stringify(y.source_generation);
};

/** Self-contained so the exact same validator runs on the quota's source Mac, over SSH. Nothing here reads auth files.
 * T3's managed provider clears usage on account/workspace switches. Read auth.email only from that provider snapshot,
 * and require every transferred window and its original checkedAt, not just a coincidentally equal percentage.
 * Older scalar-only transfers cannot prove identity. */
export function cacheIdentity(cache: any, provider: IdentityProvider, reading: IdentityReading, now: number): string | null {
  const c = cache, at = Date.parse(reading.observed_at);
  if (!c || c.driver !== provider || c.enabled !== true || c.status !== 'ready' || c.auth?.status !== 'authenticated' ||
    !Number.isFinite(at) || now - at > 600_000 || at - now > 60_000 || c.usageLimits?.unavailable ||
    c.usageLimits?.checkedAt !== reading.observed_at || !Array.isArray(c.usageLimits?.windows) ||
    !Array.isArray(reading.windows) || !reading.windows.length) return null;
  const ids = provider === 'codex' ? ['primary','secondary','individual'] : ['totalPercentUsed','autoPercentUsed','apiPercentUsed'];
  const date = (v: any) => v == null ? null : typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : undefined;
  const normalized = ids.flatMap(id => {
    for (const w of c.usageLimits.windows) {
      if (w.id !== id || typeof w.usedPercent !== 'number' || !(w.usedPercent >= 0 && w.usedPercent <= 100)) continue;
      const resets_at = date(w.resetsAt);
      if (resets_at === undefined) continue;
      const m = w.windowDurationMins;
      const span = typeof m === 'number' && Number.isInteger(m) && m > 0 ? m % 1440 ? m % 60 ? `${m}m` : `${m/60}h` : `${m/1440}d` : w.kind;
      return [{id,kind:/^(session|weekly|monthly|other)$/.test(w.kind) ? w.kind : null,pct:w.usedPercent,
        window:typeof span === 'string' && /^(?:\d{1,5}[mhd]|weekly|monthly|daily|session|primary|secondary)$/.test(span) ? span : null,resets_at}];
    }
    return [];
  });
  if (JSON.stringify(normalized) !== JSON.stringify(reading.windows)) return null;
  const email = c.auth?.email;
  return typeof email === 'string' && email.length <= 254 && /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email) ? email : null;
}

/** No shell interpolation of identity or client input. Only the server's numeric quota cut goes into the fixed remote program.
 * stdout is consumed in memory; stderr and dependency errors are never returned or logged. There is no cache. */
export async function readVendorIdentity(provider: IdentityProvider, reading: IdentityReading,
  probe = sshM4Async): Promise<string | null> {
  const code = `const pick=${cacheIdentity.toString()}, reply=${writeIdentityWireReply.toString()};
const provider=${JSON.stringify(provider)}, expected=${JSON.stringify(reading)};
try {
 const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
 const read=p=>{const fd=fs.openSync(p,'r');try{const s=fs.fstatSync(fd);if(!s.isFile()||s.size>1048576)throw 0;return JSON.parse(fs.readFileSync(fd,'utf8'));}finally{fs.closeSync(fd);}};
 const selected=read(path.join(os.homedir(),'.config/tokenlayer/usage.json')).vendors?.[provider];
 const source=selected?.source==='t3-cache:'+provider ? [null,provider] : null;
 if(!source||selected.stale!==false||selected.observed_at!==expected.observed_at||JSON.stringify(selected.windows)!==JSON.stringify(expected.windows))throw 0;
 const file=path.join(os.homedir(),'.t3/caches',source[1]+'.json');
 const generation=p=>{const s=fs.statSync(p);return {mtime_ms:s.mtimeMs,ctime_ms:s.ctimeMs,ino:s.ino};};
 const before=generation(file);
 if(!expected.source_generation||JSON.stringify(before)!==JSON.stringify(expected.source_generation)||JSON.stringify(selected.source_generation)!==JSON.stringify(expected.source_generation))throw 0;
 const c=read(file);if(c.instanceId!==source[1])throw 0;
 const email=pick(c,provider,expected,Date.now());
 // A concurrent atomic cache replacement must not pair a prior auth field with a new selected source.
 const after=read(file), selectedAfter=read(path.join(os.homedir(),'.config/tokenlayer/usage.json')).vendors?.[provider];
 if(JSON.stringify(generation(file))!==JSON.stringify(before)||JSON.stringify(after)!==JSON.stringify(c)||JSON.stringify(selectedAfter)!==JSON.stringify(selected))throw 0;
 reply(email);
} catch {reply(null);}`;
  // Quote a constant program plus server-produced numeric data; single quotes cannot escape this argument.
  const remote = `~/.bun/bin/bun -e '${code.replaceAll("'", "'\\''")}'`;
  try {
    const result = await probe(remote);
    if (result.exitCode !== 0 || result.stdout.length > 1024) return null;
    const email = JSON.parse(result.stdout).email;
    return validEmail(email) ? email : null;
  } catch { return null; }
}
