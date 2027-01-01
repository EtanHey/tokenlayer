import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rm } from 'node:fs/promises';
import { writeAtomic } from '../lib/atomic-write';
import { writeErr } from '../lib/egress';
import { join } from 'node:path';
import { sendVendorBatch, type VendorEnvelope } from './vendor-transfer';

export const VENDOR_RETENTION_DAYS = 30;
export const VENDOR_SNAPSHOT_BYTES = 64 * 1024;
const BATCH = 120;
const queuedName = /^\d{13}-[\da-f-]{36}\.json$/;
const inboxName = /^batch-[a-zA-Z0-9]{6}$/;

async function readBounded(path: string, limit: number) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) return null;
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

/** Save observations before attempting SSH. Empty reports still update the latest snapshot and drain the backlog.
 * `api`, the count of the API credits, goes with the latest snapshot only: an old count is of no use later. */
export async function queueVendorTransfer(config: string, snapshot: VendorEnvelope, now: number, send = sendVendorBatch, api?: unknown,
  log: (message: string) => void = writeErr) {
  const dir = join(config, 'vendor-outbox');
  const latest = JSON.stringify(snapshot);
  const hasObservation = Object.values(snapshot.vendors).some(row =>
    row.observed_at !== null && (row.pct !== null || row.windows?.length));
  const file = hasObservation ? `${now}-${randomUUID()}.json` : null;
  if (file) {
    await mkdir(dir, {recursive:true, mode:0o700});
    await writeAtomic(join(dir, file), latest, 0o600);
  }

  const oldest = now - VENDOR_RETENTION_DAYS * 86_400_000;
  const entries = await readdir(dir).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const names = entries.filter(name => queuedName.test(name)).sort();
  const expired = names.filter(name => Number(name.slice(0, 13)) <= oldest);
  await Promise.all(expired.map(name => rm(join(dir, name), {force:true})));
  const pending = names.filter(name => name !== file && Number(name.slice(0, 13)) > oldest).slice(0, BATCH);
  const saved = await Promise.all(pending.map(name => Bun.file(join(dir, name)).text().catch(() => null))); // read-failure: Unread files remain queued for retry.
  let first = api === undefined ? latest : JSON.stringify({...snapshot, api});
  // The M1 takes no larger file, and the provider cards stand on the same one. `null` is not "no credits": it keeps its last count.
  if (api && Buffer.byteLength(first) >= VENDOR_SNAPSHOT_BYTES) {
    log('The API credits are too large to send');
    first = JSON.stringify({...snapshot, api:null});
  }
  await send([first, ...saved.filter(s => s !== null)].join('\n') + '\n');
  const delivered = pending.filter((_, i) => saved[i] !== null);
  if (file) delivered.push(file);
  await Promise.all(delivered.map(name => rm(join(dir, name), {force:true})));
}

// Acknowledgement removes a whole file. Wait for transfers up to an hour ahead.
// Let the collector reject larger skews now so older readings in the file don't expire.
function pendingTransfer(line: string, now: number) {
  try {
    const at = Date.parse(JSON.parse(line)?.observed_at ?? '');
    return at > now && at <= now + 3_600_000;
  } catch { return false; } // Malformed lines cannot yield a row.
}

/** Read a bounded set of delivered files. A collector acknowledges only after ClickHouse confirms the insert. */
export async function readVendorInbox(config: string, log: (message: string) => void = writeErr, now = Date.now()) {
  const dir = join(config, 'vendor-inbox');
  const files = (await readdir(dir).catch(() => [])).filter(name => inboxName.test(name)).sort(); // read-failure: No files are acknowledged until a later successful scan.
  const readable: string[] = [], snapshots: string[] = [];
  let unreadable = 0;
  for (const name of files) {
    const text = await readBounded(join(dir, name), (BATCH + 1) * VENDOR_SNAPSHOT_BYTES).catch(() => null);
    if (text === null) { unreadable++; continue; }
    const lines = text.split('\n').filter(Boolean);
    if (lines.some(line => pendingTransfer(line, now))) continue;
    readable.push(name);
    for (const line of lines) snapshots.push(line);
    if (readable.length === 2) break;
  }
  if (unreadable) log(`Unreadable vendor inbox files: ${unreadable}`);
  return {
    snapshots,
    ack: async () => { await Promise.all(readable.map(name => rm(join(dir, name), {force:true}))); },
  };
}
