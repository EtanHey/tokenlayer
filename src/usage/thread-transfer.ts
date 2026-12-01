import { readT3Threads, T3_STATE } from '../dashboard/threads';
import { sendSnapshot } from './vendor-transfer';

export function threadSnapshot(path: string, now: number) {
  const since = new Date(now - 7 * 86400_000).toISOString();
  const observed_at = new Date(now).toISOString();
  const sessions = Object.fromEntries(readT3Threads(path, { since, until: observed_at }));
  return JSON.stringify({ observed_at, sessions });
}

/** Best effort after local usage publication. Only a successful send advances the cooldown. */
export async function publishM4Threads(stamp: string, path = T3_STATE, now = Date.now(), send = sendSnapshot) {
  try {
    const marker = Bun.file(stamp);
    const age = now - marker.lastModified;
    if (age >= 0 && age < 600_000) return;
    await send('threads', threadSnapshot(path, now));
    await Bun.write(marker, '');
  } catch { /* The dashboard reports unavailable or stale titles. */ }
}
