import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { VENDOR_STALE_MS } from '../usage/vendors';
import { envelope, staleBeyondReset } from '../usage/vendor-transfer';
/** The names a person sees. `cursor` stays the key (cache files, stored history, styles, older snapshots); the product
 * it reads is Grok Build, as T3 Code names it. */
export const VENDOR_NAMES = {codex:'Codex', cursor:'Grok Build', antigravity:'Antigravity'} as const;

type Meter = {pct:number; resets_at:string|null; window:string|null; kind?:string|null};
/** Re-evaluate the binding meter when one window (or Antigravity pool) resets between transfers: the tightest one still
 * current, ties to the later reset. */
export function bindingWindow<W extends Meter>(windows: W[], now: number): W | undefined {
  const reset = (w: W) => Date.parse(w.resets_at ?? "") || 0;
  return [...windows].sort((a,b) => Number(a.resets_at !== null && reset(a) <= now) - Number(b.resets_at !== null && reset(b) <= now)
    || b.pct - a.pct || reset(b) - reset(a))[0];
}

export const VENDOR_LIMITS = {reading_stale_s:VENDOR_STALE_MS/1000, file_stale_s:600, future_tolerance_s:60};
type Loader = () => Promise<{text:string; mtimeMs:number}>;
// Read metadata and bytes through one descriptor, even if the sender renames a new file mid-read.
const load: Loader = async () => {
  const file = await open(join(homedir(), '.config/tokenlayer/vendors-m4.json'), 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 65536) throw Error('invalid snapshot');
    return {text:await file.readFile('utf8'), mtimeMs:stat.mtimeMs};
  } finally { await file.close(); }
};
const ageWords = (seconds:number) => seconds >= 3600 ? `${Math.floor(seconds/3600)} h` : `${Math.floor(seconds/60)} min`;
/** Read-only snapshot API. Errors never echo filesystem paths or dependency messages. */
export async function readVendorSnapshot(read:Loader = load, now = Date.now()) {
  try {
    const file = await read();
    const raw = JSON.parse(file.text);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !raw.vendors || typeof raw.vendors !== 'object'
      || Array.isArray(raw.vendors) || typeof raw.observed_at !== 'string'
      || !Number.isFinite(Date.parse(raw.observed_at)) || !Number.isFinite(file.mtimeMs)) throw Error('invalid snapshot');
    const observed = Date.parse(raw.observed_at);
    const {vendors} = envelope(raw.vendors, now);
    const transferAge = Math.max(0,(now-observed)/1000), fileAge = Math.max(0,(now-file.mtimeMs)/1000);
    const rows = Object.fromEntries(Object.entries(vendors).map(([id, row]) => {
      const binding = row.windows && bindingWindow<Meter>(row.windows, now);
      const r = binding ? {...row,pct:binding.pct,window:binding.window,resets_at:binding.resets_at,
        ...(binding.kind !== undefined ? {kind:binding.kind} : {})} : row;
      const age = r.observed_at ? (now-Date.parse(r.observed_at))/1000 : null;
      const reason = observed-now > 60000 || file.mtimeMs-now > 60000 ? 'Snapshot time is in the future'
        : transferAge > VENDOR_LIMITS.file_stale_s ? `No transfer for ${ageWords(transferAge)} (limit 10 min)`
        : fileAge > VENDOR_LIMITS.file_stale_s ? `File unchanged for ${ageWords(fileAge)} (limit 10 min)`
        : r.pct === null || age === null ? 'No usage reading available'
        : age < -VENDOR_LIMITS.future_tolerance_s ? 'Reading time is in the future'
        : age > VENDOR_LIMITS.reading_stale_s ? `No reading for ${ageWords(age)} (limit 10 min)`
        : r.resets_at && Date.parse(r.resets_at) <= now ? 'No reading since reset'
        : staleBeyondReset(row, now) ? 'Source marked this reading stale' : null;
      return [id, {...r, name:VENDOR_NAMES[id as keyof typeof VENDOR_NAMES], stale:reason !== null, stale_reason:reason}];
    })) as Record<keyof typeof VENDOR_NAMES, typeof vendors.codex & {name:string; kind?:string|null; stale_reason:string|null}>;
    return {observed_at:new Date(observed).toISOString(), file_age_s:fileAge, limits:VENDOR_LIMITS, vendors:rows};
  } catch { return {error:'Vendor snapshot unavailable'}; }
}
