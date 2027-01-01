// One private key per installation. A competing first writer can win the exclusive create.
// An incomplete or unreadable key disables identity without interrupting quota publication.
import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';

export function accountKey(dir: string): Buffer | null {
  const path = `${dir}/account-mask.key`;
  try {
    let stat = lstatSync(path, {throwIfNoEntry:false});
    if (!stat) {
      try { writeFileSync(path, randomBytes(32), {mode:0o600, flag:'wx'}); }
      catch { /* Another writer may have created the key. Validate it below. */ }
      stat = lstatSync(path);
    }
    if (!stat.isFile() || (stat.mode & 0o077) || stat.size !== 32) return null;
    const key = readFileSync(path);
    return key.length === 32 ? key : null;
  } catch { return null; } // read-failure: Disable identity when the key cannot be validated.
}

// Self-contained: the dashboard sends this same derivation to the quota source over SSH.
export function accountHandle(key: Buffer | string | null, scope: unknown[], email: unknown): string | null {
  if (!key || typeof email !== 'string' || email.length > 254 || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email)) return null;
  return new Bun.CryptoHasher('sha256', key).update(JSON.stringify([...scope, email])).digest('hex').slice(0, 32);
}

export function vendorScope(cache: any, provider: unknown): unknown[] | null {
  const auth = cache?.auth;
  if (cache?.driver !== provider || cache.instanceId !== provider || cache.enabled !== true ||
      (cache.status !== 'ready' && !(provider === 'codex' && cache.status === 'warning')) || auth?.status !== 'authenticated') return null;
  return ['t3-default', provider, auth.profileId, auth.workspaceId, auth.endpoint];
}
