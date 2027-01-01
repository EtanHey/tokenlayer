import { currentReadings, pairedWeeklyReset, quotaKey } from '../fable/current-readings';
import { labelHash } from '../lib/hash';
import { headerReaders } from '../steer/quota';
import { sameWeek } from '../steer/weekly-order';
import { recoveryMeter } from './claude-meter';
/** Fixed fields only. Never transfer baseline identities, reset ledgers, emails or error text. `files` is the hub's own list,
 * before the readings a clear superseded are taken out of it. */
export function recoveryEnvelope(state: any, now = Date.now(), files: any[] = []) {
  const result: Record<string, Record<string, ReturnType<typeof recoveryMeter>>> = {};
  for (const [id, raw] of Object.entries(state?.recovery ?? {})) {
    const r = raw as any, b = state?.baseline?.[id];
    if (!b || typeof b.auth_index !== 'string' || r?.index !== b.auth_index) continue;
    const meters: Record<string, ReturnType<typeof recoveryMeter>> = {};
    const current = currentReadings(r, files.find(c => c.id === id) ?? b, now);
    for (const key of ['weekly','fable'] as const) {
      const m = recoveryMeter(current[key], now);
      // Pair the original sample with the header at read time, even if the transfer crossed the reset.
      if (m) meters[key] = {utilization:m.utilization, reset:current.shown.measured[key]?.reset ?? m.reset,
        observedAt:m.observedAt, source:m.source};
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
export function claude(c: {provider?: string; account_type?: string | null; id: string}) {
  return c.provider?.toLowerCase() === 'claude' && c.account_type === 'oauth' && typeof c.id === 'string';
}
/** Rank the same current credential read as the snapshot. No raw IDs enter the routing transfer. */
export function routingEnvelope(state: any, files: any[]) {
  const mode = ['off','manual','auto','drain','partition'].includes(state?.mode) ? state.mode : null;
  const applied = ['OFF','APPLYING','ON','ON_WAIT_AT_CAP','DEGRADED','UNKNOWN'].includes(state?.applied) ? state.applied : null;
  const ranked = files.filter(claude).sort(compareRoutes);
  return {mode,applied,ranks:Object.fromEntries(ranked.map((c,i)=>[labelHash(c.auth_index || c.id),i]).filter(([hash])=>hash))};
}
// Self-contained remote program. Reduce each effective catalog to a boolean on the hub.
// read-failure: Unreadable switch state omits recovery meters and reports unknown routing without writing state.
const program = `const {createHash}=require('node:crypto');
const sha256Hex=v=>createHash('sha256').update(v).digest('hex');
const labelHash=v=>{v=(v??'').trim();return v?sha256Hex('tokenlayer:v1:'+v).slice(0,16):'';};
${headerReaders()}
${quotaKey.toString()}
${currentReadings.toString()}
${recoveryMeter.toString()}
${sameWeek.toString()}
${pairedWeeklyReset.toString()}
${recoveryEnvelope.toString()}
${compareRoutes.toString()}
${claude.toString()}
${routingEnvelope.toString()}
let state={};
try { state=JSON.parse(require('node:fs').readFileSync(require('node:os').homedir()+'/.config/tokenlayer/fable-switch.json','utf8')); } catch {}
let output={};
try { output=recoveryEnvelope(state); } catch {}
if(process.env.TOKENLAYER_USAGE_TRANSFER==='1') {
  const headers={Authorization:'Bearer '+await Bun.stdin.text()};
  async function get(path='',ms=10000) {
    const r=await fetch('http://127.0.0.1:8317/v8/management/credentials'+path,
      {headers,redirect:'error',signal:AbortSignal.timeout(ms)});
    if(!r.ok) throw 0;
    return r.json();
  }
  let {files}=await get().catch(()=>process.exit(1));
  output={files,recovery_meters:output};
  try {
    const now=Date.now();
    output.recovery_meters=recoveryEnvelope(state,now,files);
    files=output.files=files.map(c=>currentReadings(state.recovery?.[c.id],c,now).shown);
  } catch {}
  try { output.routing=routingEnvelope(state,files); } catch {}
  await Promise.all(files.filter(claude).map(async c=>{
    c.ordinary=null;
    try {
      const {models}=await get('/models?name='+encodeURIComponent(c.id),3000);
      if(models.length && models.every(m=>typeof m.id==='string' && m.id.trim()))
        c.ordinary=models.some(m=>/^claude-(?!fable-)/i.test(m.id));
    } catch {}
  }));
}
await Bun.write(Bun.stdout,JSON.stringify(output));`;
export const recoveryRemote = '/opt/homebrew/bin/bun -e ' + "'" + program.replaceAll("'", "'\\''") + "'";
// printf is a shell builtin. The management key stays off argv and the SSH response.
export const usageRemote = '. ~/.config/tokenlayer/hub.env; printf %s "$CLIPROXY_MGMT_KEY" | TOKENLAYER_USAGE_TRANSFER=1 ' + recoveryRemote;
