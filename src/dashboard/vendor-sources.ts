import { randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readVendors } from '../usage/vendors';
import { writeAtomic } from '../lib/atomic-write';
import { isHandle, readVendorProof, type IdentityProvider } from './identity';

type Pair = {local: string; remote: string; same: boolean};
type Pairs = Partial<Record<IdentityProvider, Pair>>;

async function readPairs(path: string): Promise<Pairs> {
  try {
    const file = await open(path, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 1024 || (stat.mode & 0o077)) return {};
      const data = JSON.parse(await file.readFile('utf8'));
      return Object.fromEntries((['codex','cursor'] as const).flatMap(id => {
        const pair = data?.[id];
        return isHandle(pair?.local) && isHandle(pair?.remote) && typeof pair?.same === 'boolean' ? [[id,pair]] : [];
      }));
    } finally { await file.close(); }
  } catch { return {}; }
}

/** Collect into the existing dashboard job. A recorded pair survives M4 sleep and a dashboard restart. */
export function localVendorSource(cache = join(homedir(), '.t3/caches'),
  config = join(homedir(), '.config/tokenlayer'), probe = readVendorProof) {
  const path = join(config, 'vendor-account-pairs.json');
  const pairs = readPairs(path);
  let writes = Promise.resolve(), unsaved = false;
  /** Every write holds all pairs, so the last one says whether they are on disk. */
  const save = (state: Pairs) => writes = writes.then(() => writeAtomic(path, JSON.stringify(state) + '\n', 0o600))
    .then(() => { unsaved = false; }, () => { unsaved = true; });
  return {
    read: (now: number) => readVendors(cache, now, config),
    async match(id: IdentityProvider, local: string, remote: string) {
      const state = await pairs, known = state[id];
      if (known?.local === local && known.remote === remote) {
        if (unsaved) await save(state); // else a restart without network would not know it
        return known.same;
      }
      const challenge = randomBytes(32).toString('hex');
      const [proof, remoteProof] = await Promise.all([
        readVendors(cache, Date.now(), config, challenge), probe(id, remote, challenge),
      ]);
      if (!proof[id]?.account_proof || proof[id]?.account_handle !== local || !remoteProof) return null;
      const same = proof[id].account_proof === remoteProof;
      state[id] = {local, remote, same};
      await save(state);
      return same;
    },
  };
}
