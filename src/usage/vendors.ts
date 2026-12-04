// Codex, Grok Build (driver `cursor`) and Antigravity limits, read from the provider caches T3 Code refreshes about once a minute
// (~/.t3/caches/<instance>.json). Only numbers and timestamps are copied; auth stays behind.
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { iso } from './projection';
import { obj, poolWindows, VENDOR_IDS, WINDOW_IDS, windowKind, type WindowKind } from './vendor-transfer';
import type { Use } from './use';

export const VENDOR_STALE_MS = 600_000;
type Win = { id: string; kind?: WindowKind | null; window: string | null; pct: number; resets_at: string | null };
export type VendorReading = { pct: number | null; window: string | null; resets_at: string | null; observed_at: string | null;
  source: string; stale: boolean; windows: Win[]; last_error?: string; note?: string; use?: Use };

const at = (v: string | null) => Date.parse(v ?? '') || 0;
const span = (m: unknown, kind: unknown) => typeof m === 'number' && Number.isInteger(m) && m > 0 ? m % 1440 ? m % 60 ? `${m}m` : `${m / 60}h` : `${m / 1440}d`
  : typeof kind === 'string' && /^[a-z]{1,16}$/.test(kind) ? kind : null;
const empty = (source: string, last_error: string, observed_at: string | null): VendorReading =>
  ({ pct: null, window: null, resets_at: null, observed_at, source, stale: true, windows: [], last_error });

export function vendorReading(cache: unknown, now: number): VendorReading {
  const c = obj(cache), limits = obj(c.usageLimits), observed_at = iso(limits.checkedAt);
  const source = /^[a-z0-9-]{1,40}$/.test(String(c.instanceId ?? '')) ? `t3-cache:${c.instanceId}` : 't3-cache';
  const antigravity = c.driver === 'antigravity';
  // Codex and Grok Build: only their main allowances (a model-scoped limit is not the provider's limit).
  const allowed: readonly string[] | null = c.driver === 'codex' || c.driver === 'cursor' ? WINDOW_IDS[c.driver] : null;
  const windows: Win[] = (Array.isArray(limits.windows) ? limits.windows : []).flatMap((raw: unknown) => {
    const w = obj(raw), pct = w.usedPercent, resets_at = iso(w.resetsAt);
    if (typeof w.id !== 'string' || !/^[\w-]{1,40}$/.test(w.id) || typeof pct !== 'number' || !(pct >= 0 && pct <= 100)) return [];
    // A reset the cache supplies but that does not parse drops the window; a reset it leaves out is still a reading.
    if (w.resetsAt != null && !resets_at) return [];
    const pool = antigravity && /^(gemini|3p)-(5h|weekly)$/.exec(w.id)?.[1];
    if (antigravity ? !pool : allowed && !allowed.includes(w.id)) return [];
    const window = span(w.windowDurationMins, w.kind);
    return [pool ? {id:pool === '3p' ? 'other' : pool, window, pct, resets_at} : {id:w.id, kind:windowKind(w.kind), window, pct, resets_at}];
  });
  // The binding meter is the tightest window still before its own reset, so an expired window never hides a current one.
  const sorted = [...windows].sort((a, b) => {
    const first = at(a.resets_at), second = at(b.resets_at);
    return +(first && first <= now) - +(second && second <= now) || b.pct - a.pct || second - first;
  });
  const bind = sorted[0];
  // A cache with no usage at all: name what it does carry (key names only, never values).
  if (!bind) return { ...empty(source, 'usage unavailable', observed_at),
    note: c.usageLimits ? undefined : `no usageLimits, only ${Object.keys(c).sort()}` };
  const {pct, window, resets_at} = bind;
  const age = now - at(observed_at);
  // Stale: the reading's own age or time, or every window past its reset (the binding one is then expired too).
  const stale = !observed_at || age < -60_000 || age > VENDOR_STALE_MS || (at(resets_at) || Infinity) <= now;
  return {pct, window, resets_at, observed_at, source, stale, windows:antigravity ? poolWindows(sorted) : windows};
}

// Per driver: a reading with numbers first, then the default instance (codex.json), then the freshest.
export async function readVendors(dir: string, now = Date.now()) {
  const found: { driver: unknown; rank: number; r: VendorReading }[] = [];
  for (const file of (await readdir(dir).catch(() => [])).filter(f => f.endsWith('.json'))) {
    try {
      // The driver is inside the file, so it is read; a retired or unknown driver (Kiro) is never normalized.
      const c = obj(await Bun.file(join(dir, file)).json());
      if (!(VENDOR_IDS as readonly unknown[]).includes(c.driver)) continue;
      const r = vendorReading(c, now);
      if (c.enabled !== false) found.push({ driver: c.driver, rank: 2 * +(r.pct !== null) + +(file === `${c.driver}.json`), r });
    } catch {}
  }
  found.sort((a, b) => b.rank - a.rank || at(b.r.observed_at) - at(a.r.observed_at));
  return Object.fromEntries(VENDOR_IDS.map(d => [d, found.find(x => x.driver === d)?.r ?? empty('t3-cache', 'no T3 usage cache', null)])) as Record<string, VendorReading>;
}
