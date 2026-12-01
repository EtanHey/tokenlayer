import { installErrorHandlers } from '../lib/egress';
installErrorHandlers();
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { enrich, parseHistory } from './projection';
import { serialize, staleSnapshot } from './snapshot';
import { readVendors } from './vendors';
import { readUse } from './use';
import { publish, hubSSH } from './vendor-transfer';

const remote = '. ~/.config/tokenlayer/hub.env; printf \'Authorization: Bearer %s\\n\' "$CLIPROXY_MGMT_KEY" | curl -fsS -m 10 -H @- http://127.0.0.1:8317/v8/management/credentials';
const dir = join(homedir(), '.config/tokenlayer');
const target = join(dir, 'usage.json');
await mkdir(dir, { recursive: true });
let value;
try {
  const proc = Bun.spawn(hubSSH(remote), { stdout: 'pipe', stderr: 'ignore' });
  const timer = setTimeout(() => proc.kill(), 25000);
  try {
    const body = await new Response(proc.stdout).text();
    if (await proc.exited !== 0) throw new Error('hub unavailable');
    let history: ReturnType<typeof parseHistory> = [];
    const historyPath = join(dir, 'usage-history.jsonl');
    try { history = parseHistory(await readFile(historyPath, 'utf8')); } catch {}
    const enriched = enrich(JSON.parse(body), history);
    const { history: nextHistory, ...published } = enriched;
    const historyTmp = `${historyPath}.${process.pid}.tmp`;
    try {
      await writeFile(historyTmp, nextHistory.map(s => JSON.stringify(s)).join('\n') + '\n', {mode:0o600});
      await rename(historyTmp, historyPath);
    } catch { /* History is best-effort; fresh hub telemetry must still publish. */
    } finally { try { await rm(historyTmp, {force:true}); } catch {} }
    value = published;
  } finally { clearTimeout(timer); }
} catch {
  try {
    const previous = JSON.parse(await readFile(target, 'utf8'));
    value = staleSnapshot(previous);
  } catch {
    value = { generated_at: null, source: 'cliproxy-hub', stale: true, accounts: [], last_error: 'hub unavailable' };
  }
}
// Read fresh every run, hub or no hub; readVendors and readUse never throw.
const [vendors, use] = await Promise.all([readVendors(join(homedir(), '.t3/caches')), readUse()]);
for (const v in use) vendors[v] = { ...vendors[v], use: use[v] };
value = { ...value, vendors };
await publish(value, async () => {
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, serialize(value), { mode: 0o644, flag: 'wx' });
    await chmod(tmp, 0o644);
    await rename(tmp, target);
  } finally { await rm(tmp, { force: true }); }
});
// The installer places the optional publisher beside this bundle.
try { await import(new URL('./threads-m4.js', import.meta.url).href); } catch {}
