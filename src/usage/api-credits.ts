// The free monthly API credits (docs/usage-json.md, "API credits"). No vendor tells a balance, so this is our own count: what
// was granted, typed in by hand on the M4, minus the requests each Mac wrote down. The M4 makes one small block of it; the
// M1 adds its own requests and works out what is left. Names, dates and dollars only, never a key.
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeAtomic } from '../lib/atomic-write';

const DAY = 86_400_000;
export const API_SPEND = join(homedir(), '.local/state/golems/api-spend');
/** After this long without a new count from the M4 the numbers are marked as old, as its other readings are. */
export const OLD_MS = 600_000;

export type Credit = {id:string; service:string; account:string|null; files:string[]; usd:number; granted:string; expires:string;
  /** Known to be spent before our count of it began, at `at`. */ before?:{usd:number; at:string}};
/** What was spent with one key file from one boundary to the next. `loose`: the vendor sent no usage, so `usd` is the highest it can be. */
export type Spent = {from:string; file:string; purpose:string; usd:number; loose?:true};
/** Why a key cannot pay, whatever its date says: it ended, or nobody has made it yet. */
export type KeyState = 'ended'|'missing';
/** When a key ends; null: nobody knows. */
export type KeyEnd = {file:string; expires:string|null; state?:KeyState};
export type Count = {/** When the Mac's count began: its first line. */ first:string|null; spent:Spent[]};
export type ApiBlock = Count & {observed_at:string; credits:Credit[]; ends:KeyEnd[]};

const bad = (what: string): never => { throw Error('unusable API credits: ' + what); };
const list = (v: unknown, what: string): any[] => Array.isArray(v) ? v : bad(what);
const words = (v: unknown, what: string) => typeof v === 'string' && v.trim() && v.length <= 80 && !/[\u0000-\u001f]/.test(v) ? v.trim() : bad(what);
const dollars = (v: unknown, what: string) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : bad(what);
/** A UTC time as ms. One without a zone is UTC too, whatever this Mac's own zone is (a day alone is read so anyway). */
const utc = (v: unknown) => typeof v === 'string' ? Date.parse(!/\d:\d/.test(v) || /(?:Z|[+-]\d\d:?\d\d)$/.test(v) ? v : v + 'Z') : NaN;
const time = (v: unknown, what: string) => Number.isFinite(utc(v)) ? new Date(utc(v)).toISOString() : bad(what);
const ms = Date.parse;

function credit(c: any, files: unknown, before: any): Credit {
  const granted = time(c.granted, 'granted'), expires = time(c.expires, 'expires');
  if (ms(granted) >= ms(expires) || !/^[\w.-]{1,60}$/.test(c.id) || !(c.usd > 0)) bad('credit');
  return {id:c.id, service:words(c.service, 'service'), account:c.account == null ? null : words(c.account, 'account'),
    files:list(files, 'files').map(f => words(f, 'file')), usd:dollars(c.usd, 'usd'), granted, expires,
    ...(before ? {before:{usd:dollars(before.usd, 'before'), at:time(before.at, 'before')}} : {})};
}
const once = (credits: Credit[]) => new Set(credits.map(c => c.id)).size === credits.length ? credits : bad('two with one id');
/** The typed file. One unusable entry makes the whole file unusable: a credit never goes missing in silence. */
export const typedCredits = (text: string) => once(list(JSON.parse(text)?.credits, 'list').map(c => credit(c, c.key_files, c.spent_before)));
/** The two words of the keys' list that say a key cannot pay. Any other one says nothing, and no word of the list goes further than here. */
const STATES = new Map<unknown, KeyState>([['expired', 'ended'], ['not made yet', 'missing']]);
const stateOf = (v: unknown): {state?:KeyState} => v === 'ended' || v === 'missing' ? {state:v} : {};
/** The keys' end dates, for these files only, and which of them cannot pay. A key that never ends needs no word. */
export function keyEnds(text: string, files: Set<string>): KeyEnd[] {
  return list(JSON.parse(text)?.keys, 'keys').filter(k => files.has(k?.file) && (k.expires !== 'none' || STATES.has(k.state)))
    .map(k => ({file:k.file, expires:k.expires === 'unknown' || k.expires === 'none' ? null : time(k.expires, 'key date'), ...stateOf(STATES.get(k.state))}));
}
/** A block that crossed a file or the network, read anew. Null when it is not one. */
export function blockOf(v: any): ApiBlock | null {
  try {
    return {observed_at:time(v.observed_at, 'time'), first:v.first === null ? null : time(v.first, 'first'),
      credits:once(list(v.credits, 'list').map(c => credit(c, c.files, c.before))),
      ends:list(v.ends, 'ends').map(k => ({file:words(k.file, 'file'), expires:k.expires === null ? null : time(k.expires, 'key date'), ...stateOf(k.state)})),
      spent:list(v.spent, 'spent').map(s => ({from:time(s.from, 'from'), file:words(s.file, 'file'), purpose:s.purpose === '' ? '' : words(s.purpose, 'purpose'),
        usd:dollars(s.usd, 'usd'), ...(s.loose === true ? {loose:true as const} : {})}))};
  } catch { return null; }
}

/** A credit takes a request from its first moment until just before its end. */
const takes = (c: Credit, file: string, at: number) => c.files.includes(file) && ms(c.granted) <= at && at < ms(c.expires);
export const live = (c: Credit, now: number) => ms(c.granted) <= now && now < ms(c.expires);
/** The credits that have not ended, and every ended one that shared a key file and some time with one of them, and so on: what
 * an ended credit paid for does not count on the next one. */
export function needed(credits: Credit[], now: number) {
  const kept = new Set(credits.filter(c => ms(c.expires) > now));
  for (const k of kept) for (const c of credits)
    if (c.files.some(f => k.files.includes(f)) && ms(c.granted) < ms(k.expires) && ms(k.granted) < ms(c.expires)) kept.add(c);
  return credits.filter(c => kept.has(c));
}

export type SpendCache = {key:string; files:Record<string, {stamp:string} & Count>};
export const emptyCache = (): SpendCache => ({key:'', files:{}});
const PURPOSES = 8; // a month's largest; the readout has no room for more, and the block stays small

/** One month's file, added up between the credits' boundaries: within one of them the same credits take every request of a
 * key file, so the sums of two Macs can be put together later. A line that cannot be read is left out. */
function addUp(text: string, credits: Credit[], now: number): Count {
  const marks = [...new Set(credits.flatMap(c => [c.granted, c.expires, ...(c.before ? [c.before.at] : [])].map(ms)))].sort((a, b) => a - b);
  const sums = new Map<string, Spent>(), purposes = new Map<string, number>();
  let first = Infinity;
  for (const line of text.split('\n')) {
    let r: any;
    try { r = JSON.parse(line); } catch { continue; }
    const at = utc(r?.time);
    if (!Number.isFinite(at)) continue;
    first = Math.min(first, at);
    if (r.rejected === true || typeof r.usd !== 'number' || !(r.usd >= 0) || !Number.isFinite(r.usd)) continue;
    const payers = credits.filter(c => takes(c, r.key_file, at));
    if (!payers.length) continue;
    // What it was for is only said of a credit that still runs.
    const said = typeof r.purpose === 'string' ? r.purpose.replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 40).trim() : '';
    const purpose = payers.some(c => ms(c.expires) > now) ? said || 'Other' : '';
    const from = new Date(marks.filter(m => m <= at).at(-1)!).toISOString(), loose = r.unmeasured === true;
    const key = JSON.stringify([from, r.key_file, purpose, loose]), sum = sums.get(key);
    if (sum) sum.usd += r.usd; else sums.set(key, {from, file:r.key_file, purpose, usd:r.usd, ...(loose ? {loose} : {})});
    purposes.set(purpose, (purposes.get(purpose) ?? 0) + r.usd);
  }
  const named = new Set(['', ...[...purposes].sort((a, b) => b[1] - a[1]).slice(0, PURPOSES).map(([p]) => p)]);
  const spent: Spent[] = [];
  for (const s of sums.values()) {
    if (!named.has(s.purpose)) s.purpose = 'Other';
    const same = s.purpose === 'Other' && spent.find(x => x.purpose === 'Other' && x.from === s.from && x.file === s.file && x.loose === s.loose);
    if (same) same.usd += s.usd; else spent.push(s);
  }
  return {first:first === Infinity ? null : new Date(first).toISOString(), spent};
}
const earliest = (...times: (string|null)[]) => times.filter(t => t !== null).sort()[0] ?? null;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

/** This Mac's own requests. No folder or no file is nothing spent; anything else that cannot be read is an error. A month is
 * read again only when its file, or the credits, changed: `cache` holds the sums. */
export async function readSpend(dir: string, credits: Credit[], now: number, cache: SpendCache): Promise<Count> {
  if (!credits.length) return {first:null, spent:[]};
  const key = JSON.stringify(credits.map(c => [c.files, c.granted, c.expires, c.before?.at, ms(c.expires) > now]));
  if (cache.key !== key) Object.assign(cache, {key, files:{}});
  const names = (await readdir(dir).catch(error => missing(error) ? [] : Promise.reject(error))) // read-failure: Only a missing folder is nothing spent; any other error is passed on.
    .filter(name => /^api-\d{4}-\d\d\.jsonl$/.test(name)).sort();
  // A day early: nobody promises that a month's file turns at midnight UTC.
  const from = `api-${new Date(Math.min(...credits.map(c => ms(c.granted))) - DAY).toISOString().slice(0, 7)}.jsonl`;
  const older = names.find(name => name < from), files: SpendCache['files'] = {};
  for (const name of names.filter(name => name >= from)) try {
    const path = join(dir, name), s = await stat(path), stamp = [s.ino, s.size, s.mtimeMs].join();
    files[name] = cache.files[name]?.stamp === stamp ? cache.files[name] : {stamp, ...addUp(await readFile(path, 'utf8'), credits, now)};
  } catch (error) { if (!missing(error)) throw error; }
  cache.files = files;
  return {first:earliest(older ? older.slice(4, 11) + '-01T00:00:00.000Z' : null, ...Object.values(files).map(f => f.first)),
    spent:Object.values(files).flatMap(f => f.spent)};
}
/** The same for a job that starts anew each time: the sums wait for it in a file of its own. */
export async function readSpendKept(path: string, dir: string, credits: Credit[], now: number) {
  const text = await readFile(path, 'utf8').catch(() => ''); // read-failure: The sums are only a cache; the requests are then added up from the start.
  let cache = emptyCache();
  try {
    const kept = JSON.parse(text);
    if (typeof kept.key === 'string' && Object.values<any>(kept.files).every(f => typeof f.stamp === 'string' && Array.isArray(f.spent))) cache = kept;
  } catch { /* It is read from the start. */ }
  const count = await readSpend(dir, credits, now, cache), next = JSON.stringify(cache);
  if (next !== text) await writeAtomic(path, next, 0o600).catch(() => {});
  return count;
}

export type CreditState = Credit & {left:number; /** The left may be more: a request in it was not measured. */ loose:boolean;
  spent:{purpose:string; usd:number}[]; /** Since when its requests are counted. */ since:string};
/** What is left of each credit. Of two that could pay, the one that ends first does, and what goes beyond it is the next one's. */
export function split(credits: Credit[], {first, spent}: Count): CreditState[] {
  const all = [...credits].sort((a, b) => ms(a.expires) - ms(b.expires) || ms(a.granted) - ms(b.granted) || (a.id < b.id ? -1 : 1))
    .map(credit => ({credit, used:credit.before?.usd ?? 0, loose:false, by:new Map<string, number>()}));
  // In the order of time, as far as it is kept: within one stretch nobody knows which request came first. There the key with
  // the fewest credits goes first, so a credit it shares is not taken by a key that has another one; then what was measured.
  const choice = new Map(spent.map(s => [s, credits.filter(c => takes(c, s.file, ms(s.from))).length]));
  const order = [...spent].sort((a, b) => ms(a.from) - ms(b.from) || choice.get(a)! - choice.get(b)! || Number(!!a.loose) - Number(!!b.loose) || (a.file + '\n' + a.purpose < b.file + '\n' + b.purpose ? -1 : 1));
  for (const s of order) {
    let rest = s.usd, loose = !!s.loose;
    for (const c of all) {
      if (!takes(c.credit, s.file, ms(s.from))) continue;
      if (c.credit.before && ms(s.from) < ms(c.credit.before.at)) break; // it is in `before` already
      const take = Math.min(rest, Math.max(0, c.credit.usd - c.used));
      if (take > 0 || rest === 0) {
        c.used += take;
        c.loose ||= loose;
        if (take > 0) c.by.set(s.purpose, (c.by.get(s.purpose) ?? 0) + take);
        rest -= take;
      }
      if (rest <= 1e-9) break;
      loose ||= c.loose; // how much went beyond it is not sure either
    }
  }
  return all.map(({credit, used, loose, by}) => ({...credit, left:Math.max(0, credit.usd - used), loose,
    spent:[...by].map(([purpose, usd]) => ({purpose, usd})).sort((a, b) => b.usd - a.usd || (a.purpose < b.purpose ? -1 : 1)),
    since:credit.before?.at ?? (first !== null && first > credit.granted ? first : credit.granted)}));
}
/** Both Macs' requests together. */
export const together = (a: Count, b: Count): Count => ({first:earliest(a.first, b.first), spent:[...a.spent, ...b.spent]});

/** The key of a credit that pays longest, where its end is worth a word. Null: one of them never ends. One with an unknown end is
 * the answer unless another is known to last as long as the credit. Only when none can pay: the last one that ended, its date
 * null unless it is known of each that ended, or else one that is not made yet.
 * An end counts when it comes before the credit's, or within 14 days; with `within` only inside that time, and by its date alone. */
export function keyOf(c: Credit, ends: KeyEnd[], now: number, within?: number): KeyEnd | null {
  const counts = (end: number) => end - now < (within ?? 14 * DAY) || (within === undefined && end < ms(c.expires));
  let own = ends.filter(k => c.files.includes(k.file));
  if (!own.length || !c.files.every(file => own.some(k => k.file === file))) return null;
  if (within === undefined) {
    const past = (k: KeyEnd) => k.expires !== null && ms(k.expires) <= now, pays = own.filter(k => !k.state && !past(k));
    if (!pays.length) {
      // When the last one ended is only known when it is known of each; a date still to come is not when one ended.
      const ended = own.filter(k => k.state !== 'missing'), undated = ended.find(k => !past(k));
      return undated || !ended.length ? {...(undated ?? own[0]!), expires:null} : ended.sort((a, b) => ms(b.expires!) - ms(a.expires!))[0]!;
    }
    own = pays;
  }
  const last = own.filter(k => k.expires !== null).sort((a, b) => ms(a.expires!) - ms(b.expires!)).at(-1), unknown = own.find(k => k.expires === null);
  if (unknown && !(last && ms(last.expires!) >= ms(c.expires))) return unknown;
  return last && counts(ms(last.expires!)) ? last : null;
}
