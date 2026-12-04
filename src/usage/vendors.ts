// Codex, Grok Build (driver `cursor`) and Antigravity limits, read from the provider caches T3 Code refreshes about once a minute
// (~/.t3/caches/<instance>.json). Only numbers and timestamps are copied; auth stays behind.
import { readdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { iso } from './projection';
import { meter, obj, poolWindows, providerWindows, VENDOR_IDS, type WindowKind } from './vendor-transfer';
import type { Use } from './use';

export const VENDOR_STALE_MS = 600_000;
type Win = { id: string; kind?: WindowKind | null; window: string | null; pct: number; resets_at: string | null };
export type VendorReading = { pct: number | null; window: string | null; resets_at: string | null; observed_at: string | null;
  source: string; stale: boolean; windows: Win[]; source_generation?: {mtime_ms:number;ctime_ms:number;ino:number}; last_error?: string; note?: string; use?: Use };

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
  return {pct, window, resets_at, observed_at, source, stale, windows:antigravity ? poolWindows(sorted) : windows};
}

// Per driver: a reading with numbers first, then the default instance (codex.json), then the freshest.
export async function readVendors(dir: string, now = Date.now()) {
  const found: { driver: unknown; rank: number; r: VendorReading }[] = [];
  for (const file of (await readdir(dir).catch(() => [])).filter(f => f.endsWith('.json'))) {
    try {
      // The driver is inside the file, so it is read; a retired or unknown driver (Kiro) is never normalized.
      const handle = await open(join(dir, file), 'r');
      const {c,st} = await (async () => {
        try {
          const st = await handle.stat();
          if (!st.isFile() || st.size > 1048576) throw 0;
          const c = obj(JSON.parse(await handle.readFile('utf8'))), after = await handle.stat();
          if (after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs || after.size !== st.size) throw 0;
          return {c,st};
        } finally {await handle.close();}
      })();
      if (!(VENDOR_IDS as readonly unknown[]).includes(c.driver)) continue;
      const r = vendorReading(c, now);
      // Numeric filesystem generation of the exact default cache read: an auth-only rewrite invalidates reveal too.
      // No identity is read, hashed or stored here. Custom/legacy sources have no reveal association.
      if ((c.driver === 'codex' || c.driver === 'cursor') && file === `${c.driver}.json` && c.instanceId === c.driver)
        r.source_generation = {mtime_ms:st.mtimeMs,ctime_ms:st.ctimeMs,ino:st.ino};
      if (c.enabled !== false) found.push({ driver: c.driver, rank: 2 * +(r.pct !== null) + +(file === `${c.driver}.json`), r });
    } catch {}
  }
  found.sort((a, b) => b.rank - a.rank || at(b.r.observed_at) - at(a.r.observed_at));
  return Object.fromEntries(VENDOR_IDS.map(d => [d, found.find(x => x.driver === d)?.r ?? empty('t3-cache', 'no T3 usage cache', null)])) as Record<string, VendorReading>;
}
