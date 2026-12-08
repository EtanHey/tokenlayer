import { writeErr } from '../lib/egress';
import { iso as normalizeTime } from './projection';

export const ANTIGRAVITY_POOLS = ['gemini', 'other'] as const;

/** The providers with a quota reading. Kiro is retired as a quota provider (it never had a reading); its session history stays. */
export const VENDOR_IDS = ['codex', 'cursor', 'antigravity'] as const;
/** The windows each provider's T3 cache reports (T3 Code codexUsageLimits.ts, provider-cursor usageLimits.ts), in
 * display order. Any other id, such as a model-scoped Codex limit, never crosses the transfer. */
export const WINDOW_IDS = {codex:['primary', 'secondary', 'individual'],
  cursor:['totalPercentUsed', 'autoPercentUsed', 'apiPercentUsed']} as const;
export type WindowKind = 'session' | 'weekly' | 'monthly' | 'other';
export const windowKind = (v: unknown) => typeof v === 'string' && /^(?:session|weekly|monthly|other)$/.test(v) ? v as WindowKind : null;
/** The sender's stale bit, unless its binding window's reset has passed. Readers re-choose the binding window, so that
 * expiry is theirs to judge per window (an older sender set the bit for it, hiding a current sibling); they check the
 * reading's age and time themselves. */
export const staleBeyondReset = (r: {stale?: unknown; resets_at?: unknown}, now: number) =>
  r.stale === true && !(typeof r.resets_at === 'string' && Date.parse(r.resets_at) <= now);
export const obj = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const iso = (v: unknown) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(v) ? normalizeTime(v) : null;
const win = (v: unknown) => typeof v === 'string' && /^(?:\d{1,5}[mhd]|weekly|monthly|daily|session|primary|secondary)$/.test(v) ? v : null;
/** A meter's fixed fields. A reset that was supplied but does not parse leaves no percentage: never an undated reading. */
export function meter(r: Record<string, unknown>) {
  const resets_at = iso(r.resets_at);
  return {pct:typeof r.pct === 'number' && r.pct >= 0 && r.pct <= 100 && (r.resets_at == null || resets_at) ? r.pct : null,
    window:win(r.window), resets_at};
}
type Pool = {id:typeof ANTIGRAVITY_POOLS[number]; pct:number; resets_at:string|null; window:string|null};
/** The first window of each id, in the order of `ids` (by default Antigravity's pools); any other id is left out.
 * Callers pass only windows with a percentage. */
export function poolWindows<W extends {id:unknown}>(windows: W[], ids: readonly string[] = ANTIGRAVITY_POOLS): Pool[] {
  return ids.flatMap(id => windows.find(w => w.id === id) ?? []) as unknown as Pool[];
}
/** Antigravity: each pool's first (binding) window, then its other named window (5h/7d) when it has one. A reader
 * that keeps only the first window per pool (older dashboards) still sees exactly the binding meters. */
export function poolMeters<W extends {id:unknown; window?:unknown}>(windows: W[]): Pool[] {
  return poolWindows(windows).flatMap(f => [f, ...windows.filter(w => w.id === f.id && w.window !== f.window
    && /^(5h|7d)$/.test(String(w.window))).slice(0, 1) as unknown as Pool[]]);
}
type Meter = {id:string; kind:WindowKind|null; pct:number; window:string|null; resets_at:string|null};
/** One meter per allowlisted id, in allowlist order (Antigravity: its pools), first readable occurrence wins; a meter
 * without a readable percentage (see meter) is dropped, never guessed. */
export function providerWindows(raw: unknown, id: 'antigravity'): Pool[];
export function providerWindows(raw: unknown, id: keyof typeof WINDOW_IDS): Meter[];
export function providerWindows(raw: unknown, id: typeof VENDOR_IDS[number]): Pool[] | Meter[] {
  const pools = id === 'antigravity', out = (Array.isArray(raw) ? raw : []).map(obj).flatMap(v => {
    const m = meter(v);
    return m.pct === null ? [] : [{id:v.id, ...(pools ? {} : {kind:windowKind(v.kind)}), ...m}];
  });
  return (pools ? poolMeters(out) : poolWindows(out, WINDOW_IDS[id])) as Pool[] | Meter[];
}
export const antigravityWindows = (raw: unknown) => providerWindows(raw, 'antigravity');
function row(v: unknown, id: typeof VENDOR_IDS[number]) {
  const r = obj(v), windows = providerWindows(r.windows, id as 'codex');
  return {...meter(r), observed_at:iso(r.observed_at), stale:r.stale !== false,
    ...(windows.length ? {windows} : {}),
    ...(id !== 'antigravity' && (r.source === undefined || r.source === `t3-cache:${id}`) &&
      typeof r.account_handle === 'string' && /^[0-9a-f]{32}$/.test(r.account_handle)
      ? {account_handle:r.account_handle} : {})};
}
/** No arbitrary strings, instance names, usage events or extra keys cross this boundary. */
export function envelope(raw: unknown, at = Date.now()) {
  const v = obj(raw);
  return {observed_at:new Date(at).toISOString(), vendors:Object.fromEntries(
    VENDOR_IDS.map(id => [id, row(v[id], id)])) as Record<typeof VENDOR_IDS[number], ReturnType<typeof row>>};
}

export type VendorEnvelope = ReturnType<typeof envelope>;

// All shell text is constant. Snapshot bytes go only over stdin. mktemp and mv share a directory.
const receiver = (name: string) => `set -eu;umask 077;d="$HOME/.config/tokenlayer";mkdir -p "$d";t=$(mktemp "$d/.${name}-m4.XXXXXX");trap 'rm -f "$t"' EXIT HUP INT TERM;cat >"$t";chmod 600 "$t";mv -f "$t" "$d/${name}-m4.json"`;
export const hubSSH = (command: string) => [...'/usr/bin/ssh -o BatchMode=yes -o ConnectTimeout=10 m1'.split(' '), command];
type SSH = (argv: string[], stdin: string) => Promise<void>;
const ssh: SSH = async (argv, stdin) => {
  const p = Bun.spawn(argv, {stdin:new Blob([stdin]), stdout:'ignore', stderr:'ignore', timeout:25000});
  if (await p.exited !== 0) throw Error('transfer failed');
};
export async function sendSnapshot(name: 'vendors' | 'threads', bytes: string, run: SSH = ssh) {
  await run(hubSSH(receiver(name === 'threads' ? 'threads' : 'vendors')), bytes);
}
/** BatchMode transfer; injected executor keeps tests entirely offline. */
export async function send(v: unknown, at = Date.now(), run: SSH = ssh) {
  await sendSnapshot('vendors', JSON.stringify(envelope(v, at)) + '\n', run);
}

// First line stays the existing latest snapshot. Commit the inbox file before publishing latest or acknowledging SSH.
const receiveVendorBatch = `set -eu;umask 077;d="$HOME/.config/tokenlayer";i="$d/vendor-inbox";mkdir -p "$i";t=$(mktemp "$i/.batch-XXXXXX");l=$(mktemp "$d/.vendors-m4.XXXXXX");trap 'rm -f "$t" "$l"' EXIT HUP INT TERM;cat >"$t";head -n 1 "$t" >"$l";chmod 600 "$t" "$l";mv -f "$t" "$i/$(basename "$t" | cut -c2-)";mv -f "$l" "$d/vendors-m4.json"`;
export async function sendVendorBatch(bytes: string, run: SSH = ssh) {
  await run(hubSSH(receiveVendorBatch), bytes);
}
/** A transfer failure cannot undo or fail the completed local usage publication. */
export async function publish(v: {vendors:unknown}, save: () => Promise<void>,
  emit: (vendors: unknown, at: number) => Promise<void>, log: (message:string) => void = writeErr, at = Date.now()) {
  await save();
  try { await emit(v.vendors, at); } catch { log('Vendor transfer unavailable'); }
}
