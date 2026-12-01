import { createHash } from 'node:crypto';
import type { ClickHouse } from '../lib/clickhouse';
import { ANTIGRAVITY_POOLS } from '../usage/vendor-transfer';
import { readVendorSnapshot } from './vendors';

export const VENDOR_RETENTION_DAYS = 30;
const ids = ['codex', 'cursor', 'antigravity', 'kiro'] as const;
const poolKey = (id: typeof ANTIGRAVITY_POOLS[number]) => `antigravity-${id}` as const;
const seriesIds = [...ids, ...ANTIGRAVITY_POOLS.map(poolKey)];
type Snapshot = Awaited<ReturnType<typeof readVendorSnapshot>>;
type Row = {vendor:string; observed_at:string; pct:number; window:string|null; reset_at:string|null};
type SeriesRow = {hour:string; read_at:string; pct:number; reset_at:string|null; window:string|null};
const date = (t:string) => t.replace('T',' ').replace('Z','');

/** Keep the observation's own clock, including old/stale observations; never date it at ingestion time. */
export function vendorRows(snapshot:Snapshot, now = Date.now()): Row[] {
  if ('error' in snapshot) return [];
  return ids.flatMap(vendor => {
    const r = snapshot.vendors[vendor], at = Date.parse(r.observed_at ?? '');
    if (!r.observed_at || !Number.isFinite(at) || at > now+60000 || at <= now-VENDOR_RETENTION_DAYS*86400000) return [];
    const observed_at = date(r.observed_at);
    const rows: Row[] = r.pct !== null && Number.isFinite(r.pct)
      ? [{vendor, observed_at, pct:r.pct, window:r.window, reset_at:r.resets_at ? date(r.resets_at) : null}] : [];
    if (vendor === 'antigravity') for (const w of r.windows ?? []) {
      if (!w.resets_at || Date.parse(w.resets_at) > at) rows.push({vendor:poolKey(w.id), observed_at,
        pct:w.pct, window:w.window, reset_at:w.resets_at ? date(w.resets_at) : null});
    }
    return rows;
  });
}

/** One in-flight sample per process. Durable key lookup survives restart; FINAL also collapses cross-process retries. */
export function vendorCollector(ch:Pick<ClickHouse,'queryJSON'|'insert'>,
  read:() => Promise<Snapshot> = readVendorSnapshot, clock = Date.now) {
  let active:Promise<void>|undefined;
  async function sample() {
    const rows = vendorRows(await read(),clock());
    if (!rows.length) return;
    // Only fixed vendor names and normalized UTC timestamps enter this bounded lookup.
    const keys = rows.map(r => `('${r.vendor}', toDateTime64('${r.observed_at}', 3, 'UTC'))`).join(',');
    const existing = await ch.queryJSON<{vendor:string; observed_at:string}>(
      `SELECT vendor, toString(observed_at, 'UTC') AS observed_at FROM tokenlayer.vendor_usage FINAL
       WHERE (vendor, observed_at) IN (${keys}) SETTINGS max_execution_time=5`);
    const seen = new Set(existing.map(r => `${r.vendor}/${r.observed_at}`));
    for (const row of rows) {
      if (seen.has(`${row.vendor}/${row.observed_at}`)) continue;
      // Token is stable across retries; replacement key supplies durable logical dedupe after token expiry.
      const token = createHash('sha256').update(`${row.vendor}/${row.observed_at}`).digest('hex');
      await ch.insert('vendor_usage',[row],token);
    }
  }
  return () => active ??= sample().finally(() => {active=undefined;});
}

export const vendorHistorySQL = `SELECT vendor, hour, read_at,
 tupleElement(reading, 1) AS pct, toUnixTimestamp64Milli(tupleElement(reading, 2)) AS reset_at,
 tupleElement(reading, 3) AS window
 FROM (SELECT vendor, toUnixTimestamp64Milli(toDateTime64(toStartOfHour(observed_at), 3, 'UTC')) AS hour,
 toUnixTimestamp64Milli(max(observed_at)) AS read_at, argMax(tuple(pct, reset_at, window), observed_at) AS reading
 FROM tokenlayer.vendor_usage FINAL
 WHERE vendor IN (${seriesIds.map(id => `'${id}'`).join(', ')})
 AND observed_at > now64(3) - INTERVAL 30 DAY AND observed_at <= now64(3) + INTERVAL 60 SECOND
 GROUP BY vendor, hour)
 ORDER BY vendor, hour LIMIT ${seriesIds.length * (VENDOR_RETENTION_DAYS * 24 + 2)} SETTINGS max_execution_time=5`;

/** Bounded hourly series with normalized timestamps matching the existing recorded() page model. */
export async function vendorHistory(ch:Pick<ClickHouse,'queryJSON'>) {
  const result = Object.fromEntries(seriesIds.map(id => [id, [] as SeriesRow[]])) as Record<typeof seriesIds[number],SeriesRow[]>;
  const rows = await ch.queryJSON<{vendor:string;hour:number;read_at:number;pct:number;reset_at:number|null;window:string|null}>(vendorHistorySQL);
  for (const r of rows) if (seriesIds.includes(r.vendor as typeof seriesIds[number])) {
    result[r.vendor as typeof seriesIds[number]].push({hour:new Date(Number(r.hour)).toISOString(),
      read_at:new Date(Number(r.read_at)).toISOString(),pct:r.pct,
      reset_at:r.reset_at === null ? null : new Date(Number(r.reset_at)).toISOString(),window:r.window});
  }
  return result;
}

/** GETs only read history; a failed history query must not hide the latest snapshot. */
export async function readVendorsWithHistory(ch:Pick<ClickHouse,'queryJSON'>, read:() => Promise<Snapshot> = readVendorSnapshot) {
  const snapshot = await read();
  if ('error' in snapshot) return {error:'Vendor snapshot unavailable'};
  const history = await vendorHistory(ch).catch(() => null);
  const unavailable = {error:'Vendor history unavailable'};
  return {...snapshot,vendors:Object.fromEntries(ids.map(id => [id,{...snapshot.vendors[id],
    history:history ? history[id] : unavailable,
    ...(id === 'antigravity' ? {pool_history:Object.fromEntries(ANTIGRAVITY_POOLS.map(pool =>
      [pool, history ? history[poolKey(pool)] : unavailable]))} : {})}]))};
}

/** The dashboard owns this timer; collection continues with no open browser. No separate launch job. */
export function startVendorCollection(ch:Pick<ClickHouse,'queryJSON'|'insert'>,
  read:() => Promise<Snapshot> = readVendorSnapshot, log:(s:string) => void = () => {}) {
  const collect = vendorCollector(ch,read);
  const tick = () => {void collect().catch(() => log('Vendor history collection unavailable'));};
  const timer = setInterval(tick,60000);
  timer.unref();
  tick();
  return () => clearInterval(timer);
}
