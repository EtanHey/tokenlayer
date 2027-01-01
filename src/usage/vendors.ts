// Codex, Grok Build (driver `cursor`) and Antigravity limits, read from T3 Code's provider caches
// (~/.t3/caches/<instance>.json). Only meters and scoped account handles cross the transfer.
import { accountHandle, accountKey, vendorScope } from '../lib/account-handle';
import type { Stats } from 'node:fs';
import { readdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { iso } from './projection';
import { meter, obj, poolMeters, providerWindows, VENDOR_IDS, type WindowKind } from './vendor-transfer';
import type { Use } from './use';

export const VENDOR_STALE_MS = 600_000;
type Win = { id: string; kind?: WindowKind | null; window: string | null; pct: number; resets_at: string | null };
export type VendorReading = { pct: number | null; window: string | null; resets_at: string | null; observed_at: string | null;
  source: string; stale: boolean; windows: Win[]; account_handle?: string; account_proof?: string; last_error?: string; note?: string; use?: Use };

const at = (v: string | null) => Date.parse(v ?? '') || 0;
// A duration in minutes as a window name ("5h", "7d", "43199m"), else the kind; the transfer's window rule then applies.
const span = (m: unknown, kind: unknown) => typeof m === 'number' && Number.isInteger(m) && m > 0 ? m % 1440 ? m % 60 ? `${m}m` : `${m / 60}h` : `${m / 1440}d` : kind;
const empty = (source: string, last_error: string, observed_at: string | null): VendorReading =>
  ({ pct: null, window: null, resets_at: null, observed_at, source, stale: true, windows: [], last_error });

export function vendorReading(cache: unknown, now: number): VendorReading {
  const c = obj(cache), limits = obj(c.usageLimits), observed_at = iso(limits.checkedAt);
  const source = /^[a-z0-9-]{1,40}$/.test(String(c.instanceId ?? '')) ? `t3-cache:${c.instanceId}` : 't3-cache';
  const antigravity = c.driver === 'antigravity';
  // The cache's windows in the transfer's shape, judged by the transfer's own rules, so usage.json and the snapshot
  // bind the same window. A reset the cache supplies but that does not parse drops the window; none at all is fine.
  const list = (Array.isArray(limits.windows) ? limits.windows : []).map(obj).map(w => ({ id: w.id, kind: w.kind,
    pct: w.usedPercent, window: span(w.windowDurationMins, w.kind), resets_at: iso(w.resetsAt) ?? w.resetsAt }));
  // Codex and Grok Build: only their main allowances, first of each id (a model-scoped limit is not the provider's limit).
  const windows: Win[] = !antigravity ? providerWindows(list, c.driver as 'codex' | 'cursor') : list.flatMap(w => {
    const pool = /^(gemini|3p)-(5h|weekly)$/.exec(String(w.id))?.[1], m = meter(w);
    return pool && m.pct !== null ? [{ id: pool === '3p' ? 'other' : pool, ...m } as Win] : [];
  });
  // The binding meter is the tightest window still before its own reset, so an expired window never hides a current one.
  // A reset at the Unix epoch is a time like any other; only a missing reset is "no reset".
  const past = (v: string | null) => v !== null && Date.parse(v) <= now;
  const sorted = [...windows].sort((a, b) => +past(a.resets_at) - +past(b.resets_at) || b.pct - a.pct || at(b.resets_at) - at(a.resets_at));
  const bind = sorted[0];
  // A cache with no usage at all: name what it does carry (key names only, never values).
  if (!bind) return { ...empty(source, 'usage unavailable', observed_at),
    note: c.usageLimits ? undefined : `no usageLimits, only ${Object.keys(c).sort()}` };
  const {pct, window, resets_at} = bind;
  const age = now - at(observed_at);
  // Stale: the reading's own age or time, or every window past its reset (the binding one is then expired too).
  const stale = !observed_at || age < -60_000 || age > VENDOR_STALE_MS || past(resets_at);
  return {pct, window, resets_at, observed_at, source, stale, windows:antigravity ? poolMeters(sorted) : windows};
}

// Per driver: a reading with numbers first, then the default instance (codex.json), then the freshest.
export async function readVendors(dir: string, now = Date.now(), keyDir?: string, proofKey?: string) {
  const found: { driver: unknown; rank: number; r: VendorReading }[] = [];
  for (const file of (await readdir(dir).catch(() => [])).filter(f => f.endsWith('.json'))) { // read-failure: Missing readings are marked stale and the cache is scanned again.
    try {
      // The driver is inside the file, so it is read; a retired or unknown driver (Kiro) is never normalized.
      const handle = await open(join(dir, file), 'r');
      let c: Record<string, unknown>;
      try {
        const st = await handle.stat();
        if (!st.isFile() || st.size > 1048576) throw 0;
        c = obj(JSON.parse(await handle.readFile('utf8')));
        const after = await handle.stat();
        if (['mtimeMs','ctimeMs','size'].some(k => after[k as keyof Stats] !== st[k as keyof Stats])) throw 0;
      } finally {await handle.close();}
      if (c.enabled === false || !(VENDOR_IDS as readonly unknown[]).includes(c.driver)) continue;
      const r = vendorReading(c, now);
      const isDefault = file === `${c.driver}.json`;
      if (keyDir && c.driver !== 'antigravity' && isDefault) {
        const scope = vendorScope(c, c.driver);
        const email = obj(c.auth).email;
        const handle = scope && accountHandle(accountKey(keyDir), scope, email);
        if (handle) r.account_handle = handle;
        const proof = scope && proofKey && accountHandle(proofKey, scope, email);
        if (proof) r.account_proof = proof;
      }
      found.push({ driver: c.driver, rank: 2 * +(r.pct !== null) + +isDefault, r });
    } catch {} // read-failure: Skip unverified readings without modifying the cache.
  }
  found.sort((a, b) => b.rank - a.rank || at(b.r.observed_at) - at(a.r.observed_at));
  return Object.fromEntries(VENDOR_IDS.map(d => [d, found.find(x => x.driver === d)?.r ?? empty('t3-cache', 'no T3 usage cache', null)])) as Record<string, VendorReading>;
}
