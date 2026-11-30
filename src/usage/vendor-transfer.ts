import { writeErr } from '../lib/egress';

export const VENDOR_NAMES = {codex:'Codex', cursor:'Cursor', antigravity:'Gemini (Antigravity)', kiro:'Kiro'} as const;
const object = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const timestamp = (v: unknown) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(v) && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
const windowName = (v: unknown) => typeof v === 'string' && /^(?:\d{1,5}[mhd]|weekly|monthly|daily|session|primary|secondary)$/.test(v) ? v : null;
function reading(raw: unknown) {
  const r = object(raw);
  return {pct:typeof r.pct === 'number' && Number.isFinite(r.pct) && r.pct >= 0 && r.pct <= 100 ? r.pct : null,
    window:windowName(r.window), resets_at:timestamp(r.resets_at), observed_at:timestamp(r.observed_at), stale:r.stale !== false};
}
/** No arbitrary strings, cache identifiers, usage events or extra keys cross this boundary. */
export function vendorEnvelope(raw: unknown, now = Date.now()) {
  const vendors = object(raw);
  return {observed_at:new Date(now).toISOString(), vendors:Object.fromEntries(
    Object.keys(VENDOR_NAMES).map(id => [id, reading(vendors[id])])) as Record<keyof typeof VENDOR_NAMES, ReturnType<typeof reading>>};
}

// All shell text is constant. Snapshot bytes go only over stdin. mktemp and mv share a directory.
export const VENDOR_RECEIVER = 'set -eu; umask 077; d="$HOME/.config/tokenlayer"; mkdir -p "$d"; t=$(mktemp "$d/.vendors-m4.XXXXXX"); trap \'rm -f "$t"\' EXIT HUP INT TERM; cat > "$t"; chmod 600 "$t"; mv -f "$t" "$d/vendors-m4.json"';
type SSH = (argv: string[], stdin: string) => Promise<void>;
const ssh: SSH = async (argv, stdin) => {
  const proc = Bun.spawn(argv, {stdin:new Blob([stdin]), stdout:'ignore', stderr:'ignore'});
  const timer = setTimeout(() => proc.kill(), 25000);
  try { if (await proc.exited !== 0) throw Error('transfer failed'); }
  finally { clearTimeout(timer); }
};
/** BatchMode transfer; injected executor keeps tests entirely offline. */
export async function sendVendors(raw: unknown, now = Date.now(), run: SSH = ssh) {
  await run(['/usr/bin/ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'm1', VENDOR_RECEIVER],
    JSON.stringify(vendorEnvelope(raw, now)) + '\n');
}
/** A transfer failure cannot undo or fail the completed local usage publication. */
export async function publishUsage(value: {vendors:unknown}, save: () => Promise<void>,
  send: typeof sendVendors = sendVendors, log: (message:string) => void = writeErr, now = Date.now()) {
  await save();
  try { await send(value.vendors, now); } catch { log('Vendor transfer unavailable'); }
}
