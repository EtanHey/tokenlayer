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
type Route = { id: string; priority?: number | null };
export function compareRoutes(a: Route, b: Route) {
  return (b.priority ?? 0) - (a.priority ?? 0) || Buffer.compare(Buffer.from(a.id), Buffer.from(b.id));
}
/** Rank the same current credential read as the snapshot. No raw IDs enter the routing transfer. */
export function routingEnvelope(state: any, files: any[]) {
  const mode = ['off','manual','auto','drain','partition'].includes(state?.mode) ? state.mode : null;
  const applied = ['OFF','APPLYING','ON','ON_WAIT_AT_CAP','DEGRADED','UNKNOWN'].includes(state?.applied) ? state.applied : null;
  const ranked = files.filter(c=>c.provider?.toLowerCase() === 'claude' && c.account_type === 'oauth' && typeof c.id === 'string')
    .sort(compareRoutes);
  return {mode,applied,ranks:Object.fromEntries(ranked.map((c,i)=>[labelHash(c.auth_index || c.id),i]).filter(([hash])=>hash))};
}
// Self-contained remote program: optional local state, no deployed companion module or extra hub request.
const program = `const {createHash}=require('node:crypto');
const labelHash=v=>{v=(v??'').trim();return v?createHash('sha256').update('tokenlayer:v1:'+v).digest('hex').slice(0,16):'';};
${recoveryMeter.toString()}
${recoveryEnvelope.toString()}
${compareRoutes.toString()}
${routingEnvelope.toString()}
let state={};
try { state=JSON.parse(require('node:fs').readFileSync(require('node:os').homedir()+'/.config/tokenlayer/fable-switch.json','utf8')); } catch {}
let meters={};
try { meters=recoveryEnvelope(state); } catch {}
const input=process.env.TOKENLAYER_USAGE_TRANSFER === '1' ? JSON.parse(await Bun.stdin.text()) : null;
let output=input ? {...input,recovery_meters:meters} : meters;
if(input) {
  try { output={...output,routing:routingEnvelope(state,input.files)}; } catch { /* Routing is optional; keep fresh credentials and recovery meters. */ }
}
await Bun.write(Bun.stdout,JSON.stringify(output));`;
export const recoveryRemote = '/opt/homebrew/bin/bun -e ' + "'" + program.replaceAll("'", "'\\''") + "'";
// printf is a shell builtin: neither the key nor an auth header enters curl argv or the transfer.
export const usageRemote = '. ~/.config/tokenlayer/hub.env; printf \'Authorization: Bearer %s\\n\' "$CLIPROXY_MGMT_KEY" | curl -fsS -m 10 -H @- http://127.0.0.1:8317/v8/management/credentials | TOKENLAYER_USAGE_TRANSFER=1 ' + recoveryRemote;
