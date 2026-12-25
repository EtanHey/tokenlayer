import { join } from 'node:path';
import { writeAtomic } from '../lib/atomic-write';
import { obj } from './vendor-transfer';
import { vendorReading } from './vendors';

// Keep only the main allowance's numeric fields. Never persist a protocol message.
function windows(result: unknown) {
  const limits = obj(obj(result).rateLimits);
  if (limits.limitId && limits.limitId !== 'codex') return [];
  return ['primary', 'secondary'].flatMap(id => {
    const {usedPercent, windowDurationMins: mins, resetsAt} = obj(limits[id]);
    if (typeof usedPercent !== 'number' || typeof mins !== 'number' || !Number.isSafeInteger(mins) || mins <= 0) return [];
    if (resetsAt != null && (typeof resetsAt !== 'number' || !Number.isSafeInteger(resetsAt))) return [];
    return [{id, usedPercent, windowDurationMins:mins,
      kind:mins >= 43200 ? 'monthly' : mins >= 10080 ? 'weekly' : 'session',
      resetsAt:resetsAt == null ? null : new Date(resetsAt * 1000).toISOString()}];
  });
}

async function ask(binary: string) {
  const child = Bun.spawn([binary, 'app-server'], {stdin:'pipe', stdout:'pipe', stderr:'ignore'});
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + '\n');
    send({id:1, method:'initialize', params:{clientInfo:{name:'limits-reader', title:null, version:'1'}}});
    let ready = false, pending = '', bytes = 0;
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      bytes += chunk.length;
      if (bytes > 65536) return;
      const lines = (pending + decoder.decode(chunk, {stream:true})).split('\n');
      pending = lines.pop()!;
      for (const line of lines) {
        const message = obj(JSON.parse(line));
        if (message.id !== (ready ? 2 : 1)) continue;
        if ('error' in message || !message.result) return;
        if (ready) return windows(message.result);
        ready = true;
        send({method:'initialized'});
        send({id:2, method:'account/rateLimits/read', params:null});
      }
    }
  } finally {
    clearTimeout(timer);
    child.kill('SIGKILL');
    await child.exited;
  }
}

// The launchd writer runs serially. Record the attempt before spawning, even if it never answers.
export async function codexLimits(home: string, dir: string) {
  const path = join(dir, 'codex-limits.json');
  try {
    const prior = obj(await Bun.file(path).json().catch(() => null));
    const now = Date.now();
    let limits = prior.usageLimits;
    if (typeof prior.asked !== 'number' || prior.asked > now || now - prior.asked >= 300000) {
      await writeAtomic(path, JSON.stringify({asked:now}), 0o600);
      const answer = await ask(join(home, '.local/bin/codex'));
      if (!answer?.length) return;
      limits = {checkedAt:new Date().toISOString(), windows:answer};
      await writeAtomic(path, JSON.stringify({asked:now, usageLimits:limits}), 0o600);
    }
    const reading = vendorReading({driver:'codex', usageLimits:limits}, Date.now());
    // A shared default home does not prove the sign-in survived since T3's observation.
    if (!reading.stale) return {...reading, source:'codex-cli'};
  } catch { /* Keep the stale T3 reading on any file or CLI failure. */ }
}
