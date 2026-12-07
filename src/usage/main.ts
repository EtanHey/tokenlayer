import { recoveryRemote } from './recovery-transfer';
import { installErrorHandlers } from '../lib/egress';
installErrorHandlers();
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { enrich, parseHistory } from './projection';
import { emptySnapshot, serialize, staleSnapshot } from './snapshot';
import { readVendors } from './vendors';
import { readUse } from './use';
import { publish, hubSSH } from './vendor-transfer';

const remote = '. ~/.config/tokenlayer/hub.env; printf \'Authorization: Bearer %s\\n\' "$CLIPROXY_MGMT_KEY" | curl -fsS -m 10 -H @- http://127.0.0.1:8317/v8/management/credentials';
const dir = join(homedir(), '.config/tokenlayer');
const target = join(dir, 'usage.json');
async function writeAtomic(path: string, text: string, mode: number) {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, text, {mode, flag: 'wx'});
    await chmod(tmp, mode);
    await rename(tmp, path);
  } finally { await rm(tmp, {force:true}); }
}
await mkdir(dir, { recursive: true });
let value = emptySnapshot as Omit<ReturnType<typeof enrich>, 'history'> | ReturnType<typeof staleSnapshot>;
try {
  const proc = Bun.spawn(hubSSH(remote), {stdout:'pipe', stderr:'ignore', timeout:25000});
  const body = await new Response(proc.stdout).text();
  if (await proc.exited !== 0) throw 0; // The outage fallback handles both transport and parse errors.
  const historyPath = join(dir, 'usage-history.jsonl');
  const history = parseHistory(await Bun.file(historyPath).text().catch(() => ''));
  // The optional state transfer carries only credential hashes and validated meter numbers, never identities.
  let recovery_meters = {};
  try {
    const recovery = Bun.spawn(hubSSH(recoveryRemote), {stdout:'pipe', stderr:'ignore', timeout:10000});
    const text = await new Response(recovery.stdout).text();
    if (await recovery.exited === 0) recovery_meters = JSON.parse(text);
  } catch { /* Cached header readings and explicit reset inference remain available. */ }
  const {history:nextHistory, ...published} = enrich({...JSON.parse(body), recovery_meters}, history);
  // History is best-effort; fresh hub telemetry must still publish.
  await writeAtomic(historyPath, nextHistory.map(s => JSON.stringify(s)).join('\n') + '\n', 0o600).catch(() => {});
  value = published;
} catch {
  try {
    value = staleSnapshot(await Bun.file(target).json());
  } catch {}
}
// Read fresh every run, hub or no hub; readVendors and readUse never throw.
const [vendors, use] = await Promise.all([readVendors(join(homedir(), '.t3/caches'), Date.now(), dir), readUse()]);
// Counted use joins only the providers that still have a quota slot (Kiro's session history stays in the store).
for (const v in vendors) vendors[v]!.use = use[v];
const snapshot = {...value, vendors};
await publish(snapshot, () => writeAtomic(target, serialize(snapshot), 0o644));
// The installer places the optional publisher beside this bundle.
try { await import(new URL('./threads-m4.js', import.meta.url).href); } catch {}
