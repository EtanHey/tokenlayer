import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import type { ClickHouse } from './clickhouse';

/** Starts the `source` of every backfilled row. The collector replaces such a row with a real reading of the same time. */
export const BACKFILL_SOURCE = 'triage-v1:';
type Vendor = 'codex'|'cursor'|'antigravity';
export type BackfillReading = {vendor:Vendor; pct:number; window:string|null; observed_at:string; source:string; rule:string};
export type SkippedReading = {vendor:Vendor; source:string; reason:string};
type Manifest = {accepted:BackfillReading[]; skipped:SkippedReading[]};
const bucket = (r:{vendor:string;observed_at:string}) => `${r.vendor}/${Math.floor(Date.parse(r.observed_at.replace(' ','T').replace(/Z?$/,'Z'))/300000)}`;
const israel = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Jerusalem',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});

/** Strict Israel wall clock: reject malformed clocks, invalid dates and DST's ambiguous/nonexistent times. */
export function triageTimestamp(file:string,line:string):string|null {
  const day = basename(file).match(/^(\d{4}-\d{2}-\d{2})-TRIAGE-LOG\.md$/)?.[1];
  const time = line.match(/^(?:-\s*)?(\d{2}:\d{2}(?::\d{2})?)\s+IS[TD]\b/)?.[1];
  if (!day || !time) return null;
  const wall = `${day} ${time.length===5 ? time+':00' : time}`;
  const nominal = Date.parse(wall.replace(' ','T')+'Z');
  if (!Number.isFinite(nominal)) return null;
  const matches = [2,3].map(offset=>nominal-offset*3600000).filter(t=>israel.format(t)===wall);
  return matches.length===1 ? new Date(matches[0]!).toISOString() : null;
}

/** Numeric clauses only; manifests retain file:line references, never private free-text log bodies. */
export function parseVendorLogs(files:readonly {file:string;text:string}[]):Manifest {
  const out:Manifest = {accepted:[],skipped:[]};
  for (const {file,text} of files) for (const [i,line] of text.split(/\r?\n/).entries()) {
    const observed_at = triageTimestamp(file,line), source = `${basename(file)}:${i+1}`;
    const mentions = [...line.matchAll(/\b(codex|cursor|antigravity|gemini)\b/gi)];
    const accepted:BackfillReading[] = [];
    for (const [index,m] of mentions.entries()) {
      const alias = m[1]!.toLowerCase(), vendor:Vendor = alias==='gemini' ? 'antigravity' : alias as Vendor;
      const skip = (reason:string) => out.skipped.push({vendor,source,reason});
      // Never borrow a number from a later vendor or an unrelated clause.
      const clause = line.slice(m.index!+m[0].length,mentions[index+1]?.index).split(/[;|]/)[0]!;
      if (!observed_at) {skip('invalid-timestamp');continue;}
      const match = clause.match(/^\s*(?:\((agy(?:\s+-p)?\s*(?:\/usage)?)\)\s*:\s*)?[:=]?\s*((?:(?:weekly|monthly|7d|30d|5h|3p-weekly|gemini-weekly|models|remaining|used|left)\s*)*)(\d+(?:\.\d+)?)(?![\d.])(\s*(?:%|pct\b|percent\b))?/i);
      if (!match) {skip('not-a-reading');continue;}
      const rest = clause.slice(match[0].length), context = (match[2]+' '+rest.split(/[,.]/)[0]).toLowerCase();
      if (/^[:\d]/.test(rest)) {skip('malformed-number');continue;}
      if (/^\s*(?:requests?|posts?|threads?|GiB|lines?|tokens?)\b/i.test(rest)) {skip('not-a-percentage');continue;}
      const n = Number(match[3]);
      if (n>100) {skip('out-of-range');continue;}
      if (/\bstale\b|\bobserved\s+\d|\bnot (?:re-?run|read)\b/i.test(context)) {skip('stale-reading');continue;}
      const left = /\b(?:left|remaining)\b/.test(context), used = /\bused\b/.test(context);
      const agy = alias==='gemini' && /\bagy\b/i.test(line);
      if (left && used || alias==='gemini' && !left && !used && !agy) {skip('ambiguous-direction');continue;}
      const rule = left ? 'explicit-left' : used ? 'explicit-used' : agy ? 'agy-remaining' : 'cache-usedPercent';
      const window = /\b(?:weekly|7d|3p-weekly|gemini-weekly)\b/.test(context) ? '7d'
        : /\b(?:monthly|30d)\b/.test(context) ? '30d' : /\b5h\b/.test(context) ? '5h'
        : vendor==='codex'||vendor==='cursor' ? '7d' : null;
      accepted.push({vendor,pct:left || rule==='agy-remaining' ? 100-n : n,window,observed_at,source,rule});
    }
    // Multiple different windows/values for a vendor in one run cannot be collapsed into the table's key.
    for (const r of accepted) {
      if (accepted.some(other=>other.vendor===r.vendor && (other.pct!==r.pct || other.window!==r.window)))
        out.skipped.push({vendor:r.vendor,source,reason:'conflicting-reading'});
      else out.accepted.push(r);
    }
  }
  return out;
}

/** Existing rows win; within each source batch keep its first reading per vendor/five-minute bucket. */
export function dedupeVendorReadings(rows:readonly BackfillReading[],existing:readonly {vendor:string;observed_at:string}[]):Manifest {
  const seen = new Set(existing.map(bucket)), out:Manifest = {accepted:[],skipped:[]};
  for (const row of rows) {
    const key = bucket(row);
    if (seen.has(key)) out.skipped.push({vendor:row.vendor,source:row.source,reason:'duplicate-bucket'});
    else {seen.add(key);out.accepted.push(row);}
  }
  return out;
}

/** Read the bounded source time range; default dry-run and apply share this durable dedupe. */
export async function planVendorBackfill(ch:Pick<ClickHouse,'queryJSON'>,rows:readonly BackfillReading[]):Promise<Manifest> {
  if (!rows.length) return {accepted:[],skipped:[]};
  const times = rows.map(r=>Date.parse(r.observed_at));
  const from = Math.floor(Math.min(...times)/300000)*300000, to = Math.floor(Math.max(...times)/300000)*300000+300000;
  const existing = await ch.queryJSON<{vendor:string;observed_at:string}>(
    `SELECT vendor, toString(vu.observed_at, 'UTC') AS observed_at FROM tokenlayer.vendor_usage AS vu FINAL
     WHERE vu.observed_at >= fromUnixTimestamp64Milli(${from}) AND vu.observed_at < fromUnixTimestamp64Milli(${to})
     SETTINGS max_execution_time=10`);
  return dedupeVendorReadings(rows,existing);
}

/** Lead-only apply. Requires schema 014; marker holds the source reference without publishing log text. */
export async function insertVendorBackfill(ch:Pick<ClickHouse,'queryJSON'|'insert'>,rows:readonly BackfillReading[]):Promise<number> {
  const columns = await ch.queryJSON<{name:string}>("SELECT name FROM system.columns WHERE database='tokenlayer' AND table='vendor_usage' AND name='source'");
  if (!columns.length) throw Error('Apply schema 014 before backfilling');
  const plan = await planVendorBackfill(ch,rows);
  // One batch per UTC partition. A rerun stores what the plan above did not find; the token only names the batch
  // (RETRIES_STORE_AGAIN in ./clickhouse.ts).
  const days = new Map<string,BackfillReading[]>();
  for (const r of plan.accepted) {
    const day = r.observed_at.slice(0,10);
    const batch = days.get(day) ?? [];
    batch.push(r); days.set(day,batch);
  }
  for (const [day,rows] of [...days].sort(([a],[b])=>a.localeCompare(b))) {
    const batch = rows.sort((a,b)=>a.observed_at.localeCompare(b.observed_at)||a.vendor.localeCompare(b.vendor)).map(r=>({
      vendor:r.vendor,pct:r.pct,window:r.window,observed_at:r.observed_at.replace('T',' ').replace('Z',''),
      reset_at:null,source:`${BACKFILL_SOURCE}${r.source}`,
    }));
    const token = createHash('sha256').update(`triage-v2/${day}/${JSON.stringify(batch)}`).digest('hex');
    await ch.insert('vendor_usage',batch,token);
  }
  return plan.accepted.length;
}
