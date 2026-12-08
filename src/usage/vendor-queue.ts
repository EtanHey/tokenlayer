import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { envelope, sendVendorBatch } from './vendor-transfer';

export const VENDOR_RETENTION_DAYS = 30;
export const VENDOR_SNAPSHOT_BYTES = 64 * 1024;
const BATCH = 120;
const queuedName = /^\d{13}-[\da-f-]{36}\.json$/;
const inboxName = /^batch-[a-zA-Z0-9]{6}$/;

export async function writeAtomic(path: string, text: string, mode: number) {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, text, {mode, flag:'wx'});
    await chmod(tmp, mode);
    await rename(tmp, path);
  } finally { await rm(tmp, {force:true}); }
}

async function readBounded(path: string, limit: number) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) return null;
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

/** Save observations before attempting SSH. Empty reports still update the latest snapshot and drain the backlog. */
export async function queueVendorTransfer(config: string, vendors: unknown, now: number, send = sendVendorBatch) {
  const dir = join(config, 'vendor-outbox');
  const snapshot = envelope(vendors, now);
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
  const saved = await Promise.all(pending.map(name => Bun.file(join(dir, name)).text().catch(() => null)));
  await send([latest, ...saved.filter(s => s !== null)].join('\n') + '\n');
  const delivered = pending.filter((_, i) => saved[i] !== null);
  if (file) delivered.push(file);
  await Promise.all(delivered.map(name => rm(join(dir, name), {force:true})));
}

/** Read a bounded set of delivered files. A collector acknowledges only after ClickHouse confirms the insert. */
export async function readVendorInbox(config: string) {
  const dir = join(config, 'vendor-inbox');
  const files = (await readdir(dir).catch(() => [])).filter(name => inboxName.test(name)).sort().slice(0, 2);
  const entries = await Promise.all(files.map(async name => ({
    name, text: await readBounded(join(dir, name), (BATCH + 1) * VENDOR_SNAPSHOT_BYTES).catch(() => null),
  })));
  const readable = entries.filter(e => e.text !== null);
  return {
    snapshots: readable.flatMap(e => e.text!.split('\n').filter(Boolean)),
    ack: async () => { await Promise.all(readable.map(e => rm(join(dir, e.name), {force:true}))); },
  };
}
