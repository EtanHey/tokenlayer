import { writeErr } from '../lib/egress';
import { ANTIGRAVITY_POOLS } from './vendors';

const ids = ['codex', 'cursor', 'antigravity', 'kiro'] as const;
const obj = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const iso = (v: unknown) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(v) && !isNaN(Date.parse(v)) ? new Date(v).toISOString() : null;
const win = (v: unknown) => typeof v === 'string' && /^(?:\d{1,5}[mhd]|weekly|monthly|daily|session|primary|secondary)$/.test(v) ? v : null;
const pct = (v: unknown) => typeof v === 'number' && v >= 0 && v <= 100 ? v : null;
type Pool = {id:typeof ANTIGRAVITY_POOLS[number]; pct:number; resets_at:string; window:string|null};
export function antigravityWindows(raw: unknown): Pool[] {
  if (!Array.isArray(raw)) return [];
  const pools = new Map<Pool['id'],Pool>();
  for (const value of raw) {
    const w = obj(value), id = w.id;
    if ((id !== 'gemini' && id !== 'other') || pools.has(id)) continue;
    const used = pct(w.pct), reset = iso(w.resets_at);
    if (used !== null && reset !== null) pools.set(id,{id,pct:used,resets_at:reset,window:win(w.window)});
  }
  return ANTIGRAVITY_POOLS.flatMap(id => pools.get(id) ?? []);
}
function row(v: unknown) {
  const r = obj(v);
  return {pct:pct(r.pct),
    window:win(r.window), resets_at:iso(r.resets_at), observed_at:iso(r.observed_at), stale:r.stale !== false};
}
type TransferRow = ReturnType<typeof row> & {windows?:Pool[]};
/** No arbitrary strings, cache identifiers, usage events or extra keys cross this boundary. */
export function envelope(raw: unknown, at = Date.now()) {
  const v = obj(raw);
  return {observed_at:new Date(at).toISOString(), vendors:Object.fromEntries(
    ids.map(id => {
      const windows = id === 'antigravity' ? antigravityWindows(obj(v[id]).windows) : [];
      return [id,{...row(v[id]), ...(windows.length ? {windows} : {})}];
    })) as Record<typeof ids[number], TransferRow>};
}

// All shell text is constant. Snapshot bytes go only over stdin. mktemp and mv share a directory.
const receiver = (name: string) => `set -eu;umask 077;d="$HOME/.config/tokenlayer";mkdir -p "$d";t=$(mktemp "$d/.${name}-m4.XXXXXX");trap 'rm -f "$t"' EXIT HUP INT TERM;cat >"$t";chmod 600 "$t";mv -f "$t" "$d/${name}-m4.json"`;
export const hubSSH = (command: string) => [...'/usr/bin/ssh -o BatchMode=yes -o ConnectTimeout=10 m1'.split(' '), command];
type SSH = (argv: string[], stdin: string) => Promise<void>;
const ssh: SSH = async (argv, stdin) => {
  const p = Bun.spawn(argv, {stdin:new Blob([stdin]), stdout:'ignore', stderr:'ignore'});
  const t = setTimeout(() => p.kill(), 25000);
  try { if (await p.exited !== 0) throw Error('transfer failed'); }
  finally { clearTimeout(t); }
};
export async function sendSnapshot(name: 'vendors' | 'threads', bytes: string, run: SSH = ssh) {
  await run(hubSSH(receiver(name === 'threads' ? 'threads' : 'vendors')), bytes);
}
/** BatchMode transfer; injected executor keeps tests entirely offline. */
export async function send(v: unknown, at = Date.now(), run: SSH = ssh) {
  await sendSnapshot('vendors', JSON.stringify(envelope(v, at)) + '\n', run);
}
/** A transfer failure cannot undo or fail the completed local usage publication. */
export async function publish(v: {vendors:unknown}, save: () => Promise<void>,
  emit: typeof send = send, log: (message:string) => void = writeErr, at = Date.now()) {
  await save();
  try { await emit(v.vendors, at); } catch { log('Vendor transfer unavailable'); }
}
