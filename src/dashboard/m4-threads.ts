import { constants, closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { THREAD_CAP, THREAD_ID, TITLE_CAP, TITLE_CONTROLS } from '../lib/thread-titles';
import type { T3Thread } from './threads';

export type M4ThreadTitles = { threads: Map<string, T3Thread> | null; reason?: string };
const unavailable: M4ThreadTitles = { threads: null, reason: 'M4 titles unavailable' };
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function readSnapshot(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 4 * 1024 * 1024)
      throw Error('Invalid M4 title file');
    const snapshot: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    if (!record(snapshot) || typeof snapshot.observed_at !== 'string' || !record(snapshot.sessions))
      throw Error('Invalid M4 title snapshot');
    const at = Date.parse(snapshot.observed_at);
    if (!Number.isFinite(at) || new Date(at).toISOString() !== snapshot.observed_at)
      throw Error('Invalid M4 title timestamp');
    const entries = Object.entries(snapshot.sessions);
    if (entries.length > THREAD_CAP) throw Error('Too many M4 titles');
    const threads = new Map<string, T3Thread>();
    for (const [id, row] of entries) {
      if (!THREAD_ID.test(id) || !record(row) || typeof row.threadId !== 'string' || !THREAD_ID.test(row.threadId)
        || (row.deleted !== undefined && typeof row.deleted !== 'boolean')
        || (row.title !== null && (typeof row.title !== 'string' || row.title.length > TITLE_CAP)))
        throw Error('Invalid M4 title binding');
      const title = row.title?.replace(TITLE_CONTROLS, '').trim() || null;
      threads.set(id, { threadId: row.threadId, title, ...(row.deleted ? { deleted: true } : {}) });
    }
    return { at, when: snapshot.observed_at, threads };
  } finally { closeSync(fd); }
}

export function m4ThreadSource(path = join(homedir(), '.config/tokenlayer/threads-m4.json'), clock = Date.now) {
  let readAt = -Infinity;
  let cached: ReturnType<typeof readSnapshot> | null = null;
  return (): M4ThreadTitles => {
    const now = clock();
    if (now - readAt >= 60_000 || now < readAt) {
      readAt = now;
      try { cached = readSnapshot(path); } catch { cached = null; }
    }
    if (!cached || cached.at - now > 60_000) return unavailable;
    if (now - cached.at > 86400_000) return { threads: null, reason: `M4 titles last sent ${cached.when}` };
    return { threads: cached.threads };
  };
}
