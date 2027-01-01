import { usageRemote } from './recovery-transfer';
import { installErrorHandlers, writeErr } from '../lib/egress';
installErrorHandlers();
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { enrich, parseHistory } from './projection';
import { emptySnapshot, serialize, staleSnapshot } from './snapshot';
import { readVendors } from './vendors';
import { codexLimits } from './codex-limits';
import { publishedUse } from './use';
import { envelope, hubSSH, publish, sendSnapshot } from './vendor-transfer';
import { writeAtomic } from '../lib/atomic-write';

const dir = join(homedir(), '.config/tokenlayer');
const target = join(dir, 'usage.json');
let preserve = false;
await mkdir(dir, { recursive: true });
let value: typeof emptySnapshot | Omit<ReturnType<typeof enrich>, 'history'> | ReturnType<typeof staleSnapshot> = emptySnapshot;
try {
  const proc = Bun.spawn(hubSSH(usageRemote), {stdout:'pipe', stderr:'ignore', timeout:25000});
  const body = await new Response(proc.stdout).text();
  if (await proc.exited !== 0) throw 0; // The outage fallback handles both transport and parse errors.
  const historyPath = join(dir, 'usage-history.jsonl');
  const history = await Bun.file(historyPath).text().catch(error => error?.code === 'ENOENT' ? '' : null);
  const {history:nextHistory, ...published} = enrich(JSON.parse(body), parseHistory(history ?? ''));
  // Publish fresh telemetry even when we cannot safely replace unread history.
  if (history !== null) {
    await writeAtomic(historyPath, nextHistory.map(s => JSON.stringify(s)).join('\n') + '\n', 0o600).catch(() => {});
  }
  value = published;
} catch {
  try {
    const previous = await Bun.file(target).json();
    try { value = staleSnapshot(previous); }
    catch { /* Replace rejected data with the empty snapshot to drop private fields. */ }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      preserve = true;
      writeErr('Cannot read usage.json during outage, leaving it unchanged');
    }
  }
}
// Read quotas every run, hub or no hub. Counted use has its own observation time.
async function writerVendors() {
  const vendors = await readVendors(join(homedir(), '.t3/caches'), Date.now(), dir);
  if (vendors.codex!.stale) vendors.codex = await codexLimits(homedir(), dir) ?? vendors.codex!;
  return vendors;
}
const [vendors, use] = await Promise.all([writerVendors(), publishedUse(target)]);
// Counted use joins only the providers that still have a quota slot (Kiro's session history stays in the store).
for (const v in vendors) vendors[v]!.use = use[v];
// The installer places the M4 companion beside this standalone writer.
const companion: Partial<typeof import('./m4-main')> | null =
  await import(new URL('./threads-m4.js', import.meta.url).href).catch(() => null);
const api = await companion?.apiCredits?.();
const snapshot = {...value, vendors, ...(api && {api})};
await publish(snapshot, async () => {
  if (!preserve) await writeAtomic(target, serialize(snapshot), 0o644);
}, async (vendors, at) => {
  try {
    const transfer = envelope(vendors, at);
    if (companion?.transferVendors) await companion.transferVendors(transfer, at, api);
    else await sendSnapshot('vendors', JSON.stringify(transfer) + '\n');
  } finally {
    await companion?.publishThreads?.();
  }
});
companion?.endHung?.();
