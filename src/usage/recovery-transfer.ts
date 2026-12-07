import { labelHash } from '../lib/hash';
import { recoveryMeter } from './claude-meter';
/** Fixed fields only. Never transfer baseline identities, reset ledgers, emails or error text. */
export function recoveryEnvelope(state: any, now = Date.now()) {
  const result: Record<string, Record<string, ReturnType<typeof recoveryMeter>>> = {};
  for (const [id, raw] of Object.entries(state?.recovery ?? {})) {
    const r = raw as any, b = state?.baseline?.[id];
    if (!b || typeof b.auth_index !== 'string' || r?.index !== b.auth_index) continue;
    const meters: Record<string, ReturnType<typeof recoveryMeter>> = {};
    for (const key of ['weekly','fable']) {
      const m = recoveryMeter(r.meters?.[key], now);
      if (m) meters[key] = {utilization:m.utilization, reset:m.reset, observedAt:m.observedAt, source:m.source};
    }
    const hash = labelHash(b.auth_index);
    if (hash && Object.keys(meters).length) result[hash] = meters;
  }
  return result;
}
// Self-contained remote program: no deployed companion module or new network request. State read failure is optional.
const program = `const {createHash}=require('node:crypto');
const labelHash=v=>{v=(v??'').trim();return v?createHash('sha256').update('tokenlayer:v1:'+v).digest('hex').slice(0,16):'';};
${recoveryMeter.toString()}
${recoveryEnvelope.toString()}
try { await Bun.write(Bun.stdout, JSON.stringify(recoveryEnvelope(JSON.parse(require('node:fs').readFileSync(require('node:os').homedir()+'/.config/tokenlayer/fable-switch.json','utf8'))))); }
catch { await Bun.write(Bun.stdout, '{}'); }`;
export const recoveryRemote = '/opt/homebrew/bin/bun -e ' + "'" + program.replaceAll("'", "'\\''") + "'";
