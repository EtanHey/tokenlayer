import { createHash } from 'node:crypto';
import type { ClickHouse } from '../lib/clickhouse';
import { BACKFILL_SOURCE } from '../lib/vendor-backfill';
import { ANTIGRAVITY_POOLS, VENDOR_IDS, envelope, poolWindows } from '../usage/vendor-transfer';
import { VENDOR_RETENTION_DAYS, type readVendorInbox } from '../usage/vendor-queue';
import { readVendorSnapshot } from './vendors';
import type { VendorReading } from '../usage/vendors';
import type { AgyFile } from '../usage/agy-quota';

export { VENDOR_RETENTION_DAYS };
// The providers with a quota reading. Kiro never had one, so it never had a recorded line either.
const ids = VENDOR_IDS;
const poolKey = (id: typeof ANTIGRAVITY_POOLS[number]) => `antigravity-${id}` as const;
/** agy usage --json (docs/agy-quota.md): one series per pool and window, so both meters keep their own line. */
export const AGY_WINDOWS = [['weekly', '7d'], ['five_hour', '5h']] as const;
const agyKey = (pool: string, window: string) => `antigravity-${pool}-${window === '7d' ? 'weekly' : '5h'}`;
const cacheIds = [...ids, ...ANTIGRAVITY_POOLS.map(poolKey)];
type AgyRead = () => Promise<AgyFile | null>;
const noAgy: AgyRead = async () => null;
type Snapshot = Awaited<ReturnType<typeof readVendorSnapshot>>;
type Pool = ReturnType<typeof poolWindows>[number];
type Row = {vendor:string; observed_at:string; pct:number; window:string|null; reset_at:string|null; source?:'m1'|'m4'};
type LocalRead = (now: number) => Promise<Record<string, VendorReading>>;
export type AccountMatch = (vendor: 'codex'|'cursor', local: string, remote: string) => Promise<boolean | null>;
type InboxRead = () => ReturnType<typeof readVendorInbox>;
type CacheSeries = typeof cacheIds[number];
type VisibleSnapshot = Snapshot & {series?: Partial<Record<CacheSeries, string>>};
type Sources = {
  local?: LocalRead;
  match?: AccountMatch;
  inbox?: InboxRead;
  publish?: (snapshot: VisibleSnapshot) => void;
};
const date = (t:string) => t.replace('T',' ').replace('Z','');

/** Keep M4's recorded series names. An unverified M1 reading has its own series. */
async function localHistoryRows(local: Snapshot, remote: Snapshot, now: number, match?: AccountMatch): Promise<Row[]> {
  if ('error' in local) return [];
  const rows = vendorRows(local, now);
  const pairs = new Map<string, boolean | null>();
  if (!('error' in remote) && match) {
    await Promise.all((['codex','cursor'] as const).map(async id => {
      const m1 = local.vendors[id].account_handle, m4 = remote.vendors[id].account_handle;
      if (m1 && m4) pairs.set(id, await match(id, m1, m4));
    }));
  }
  return rows.map(row => {
    const provider = row.vendor.startsWith('antigravity') ? 'antigravity' : row.vendor as 'codex'|'cursor';
    const r = 'error' in remote ? undefined : remote.vendors[provider];
    const pool = row.vendor === provider ? null : row.vendor.slice(provider.length + 1);
    // Fallback is per allowance. A different reset, a missing reset, or a failed identity check stays separate.
    const meters = pool ? r?.windows?.filter(w => w.id === pool) : [r, ...(r?.windows ?? [])];
    const equalReset = row.window !== null && row.reset_at !== null && meters?.some(w =>
      w?.window === row.window && w.resets_at && date(w.resets_at) === row.reset_at);
    const m1 = local.vendors[provider].account_handle;
    const pair = m1 && r?.account_handle ? pairs.get(provider) ?? null : undefined;
    const bound = (reading: NonNullable<typeof r>) => reading.windows?.find(w =>
      w.window === reading.window && w.resets_at === reading.resets_at && w.pct === reading.pct)?.id;
    const a = bound(local.vendors[provider]), b = r && bound(r);
    const distinctBindings = a && b && a !== b && r?.window === row.window;
    const shared = !distinctBindings && (pair === true || (pair === undefined && equalReset));
    return {...row, vendor:shared ? row.vendor : `${row.vendor}-m1`, source:'m1'};
  });
}

/** Which Mac a card's reading came from, said only when it is not the usual M4 transfer. */
export const macNote = (separate: boolean) => separate
  ? "Read on the M1. Its account is not matched to the M4's, so the chart shows the M1's own readings."
  : 'Read on the M1 while the M4 is not reporting.';

function visibleVendorSnapshot(remote: Snapshot, local: Snapshot | null, rows: Row[]): VisibleSnapshot {
  if (!local || 'error' in local || rows.length === 0) return remote;
  const out = 'error' in remote ? local : remote;
  const vendors = {...out.vendors};
  const series: NonNullable<VisibleSnapshot['series']> = {};
  for (const id of ids) {
    const m4 = 'error' in remote ? undefined : remote.vendors[id], m1 = local.vendors[id];
    const separate = rows.some(r => r.vendor === `${id}-m1`);
    if (m4 && (m1.stale || (!m4.stale && (separate || (m4.observed_at ?? '') >= (m1.observed_at ?? ''))))) continue;
    if (!m1.observed_at) continue;
    const {account_handle: _localHandle, ...visible} = m1;
    // A same-account M1 reading beside a fresh M4 one is the same meter: no label, so it does not flicker each minute.
    const label = separate || !m4 || m4.stale ? {read_on:'m1' as const, mac_note:macNote(separate)} : {};
    vendors[id] = {...visible, ...(!separate && m4?.account_handle ? {account_handle:m4.account_handle} : {}), ...label};
    const relevant = id === 'antigravity' ? [id, ...ANTIGRAVITY_POOLS.map(poolKey)] as const : [id] as const;
    for (const key of relevant) series[key] = rows.some(r => r.vendor === key) ? key : `${key}-m1`;
  }
  return {...out, vendors, series};
}

async function deliveredSnapshot(text: string, now: number) {
  try {
    const transfer = Date.parse(JSON.parse(text)?.observed_at ?? '');
    if (!Number.isFinite(transfer) || transfer > now+60_000) return {error:'Vendor snapshot unavailable'} as const;
    return readVendorSnapshot(async () => ({text, mtimeMs:transfer}), transfer);
  } catch { return {error:'Vendor snapshot unavailable'} as const; }
}

/** Keep the observation's own clock, including old/stale observations; never date it at ingestion time. */
export function vendorRows(snapshot:Snapshot, now = Date.now()): Row[] {
  if ('error' in snapshot) return [];
  return ids.flatMap(vendor => {
    const r = snapshot.vendors[vendor], at = Date.parse(r.observed_at ?? '');
    if (!r.observed_at || !Number.isFinite(at) || at > now+60000 || at <= now-VENDOR_RETENTION_DAYS*86400000) return [];
    const observed_at = date(r.observed_at);
    const rows: Row[] = r.pct !== null && Number.isFinite(r.pct)
      ? [{vendor, observed_at, pct:r.pct, window:r.window, reset_at:r.resets_at ? date(r.resets_at) : null}] : [];
    // Only Antigravity's pools have recorded lines of their own; Codex and Grok Build windows are shown, not stored.
    // One series per pool keeps its binding meter only (the first per pool); agy's own lines record each window.
    if (vendor === 'antigravity') for (const w of poolWindows((r.windows ?? []) as Pool[])) {
      if (!w.resets_at || Date.parse(w.resets_at) > at) rows.push({vendor:poolKey(w.id), observed_at,
        pct:w.pct, window:w.window, reset_at:w.resets_at ? date(w.resets_at) : null});
    }
    return rows;
  });
}

/** agy's four meters as USED percentages (100 − left), dated at the CLI's read time; an off meter has none. */
export function agyRows(file: AgyFile | null, now = Date.now()): Row[] {
  const at = Date.parse(file?.read_at ?? '');
  if (!file?.read_at || !Number.isFinite(at) || at > now+60000 || at <= now-VENDOR_RETENTION_DAYS*86400000) return [];
  const observed_at = date(file.read_at);
  // A five-hour meter agy shows as off (the weekly limit is used up) does not apply: no point, not a guessed 100.
  return file.pools.flatMap(p => AGY_WINDOWS.flatMap(([meter, window]) => {
    const m = p[meter];
    return m.left_pct === null ? [] : [{vendor:agyKey(p.id, window), observed_at,
      pct:Math.round((100 - m.left_pct) * 1000) / 1000, window, reset_at:m.refreshes_at ? date(m.refreshes_at) : null}];
  }));
}

/** What one sample left in the store: the `read_at` of agy's reading, stored now or found there; null without one. */
export type Collected = { agy: string | null };

/** One in-flight sample per process. The key lookup stops repeats, also after a restart; FINAL hides the copy two
 * processes store when both look before either has stored. */
export function vendorCollector(ch:Pick<ClickHouse,'queryJSON'|'insert'>,
  read:() => Promise<Snapshot> = readVendorSnapshot, clock = Date.now, agy:AgyRead = noAgy,
  {local, match, inbox, publish}: Sources = {}) {
  let active:Promise<Collected>|undefined;
  async function sample(): Promise<Collected> {
    const now = clock();
    const [snapshot, file, localSnapshot, batch] = await Promise.all([read(), agy().catch(() => null),
      local ? readVendorSnapshot(async () => ({text:JSON.stringify(envelope(await local(now), now)), mtimeMs:now}), now) : null,
      inbox?.()]);
    const m1 = localSnapshot ? await localHistoryRows(localSnapshot, snapshot, now, match) : [];
    if (publish) publish(visibleVendorSnapshot(snapshot, localSnapshot, m1));
    const delivered = await Promise.all((batch?.snapshots ?? []).map(text => deliveredSnapshot(text, now)));
    const own = agyRows(file,now), collected = {agy:own.length ? file!.read_at : null};
    const rows = [...[...delivered, snapshot].flatMap(s => vendorRows(s,now).map(r => ({...r, source:'m4' as const}))),
      ...m1, ...own.map(r => ({...r, source:'m1' as const}))];
    if (!rows.length) { await batch?.ack(); return collected; }
    const rowKey = (row: Pick<Row,'vendor'|'observed_at'>) => `${row.vendor}/${row.observed_at}`;
    const unique = new Map<string, Row>();
    for (const row of rows) if (!unique.has(rowKey(row))) unique.set(rowKey(row), row);
    // Only fixed vendor names and normalized UTC timestamps enter this bounded lookup. Name the table in the WHERE:
    // a bare observed_at there is the formatted alias, which equals no key. A backfilled row does not count as stored:
    // the real reading goes in after it, so FINAL picks the real one.
    const keys = [...unique.values()].map(r => `('${r.vendor}', toDateTime64('${r.observed_at}', 3, 'UTC'))`).join(',');
    const existing = await ch.queryJSON<{vendor:string; observed_at:string}>(
      `SELECT vendor, toString(vu.observed_at, 'UTC') AS observed_at FROM tokenlayer.vendor_usage AS vu FINAL
       WHERE (vu.vendor, vu.observed_at) IN (${keys}) AND NOT startsWith(vu.source, '${BACKFILL_SOURCE}')
       SETTINGS max_execution_time=5`);
    for (const row of existing) unique.delete(rowKey(row));
    if (unique.size) {
      // The token only names the batch: ClickHouse stores a retry again (RETRIES_STORE_AGAIN in src/lib/clickhouse.ts).
      const token = createHash('sha256').update([...unique.keys()].sort().join('\n')).digest('hex');
      await ch.insert('vendor_usage',[...unique.values()],token);
    }
    await batch?.ack();
    return collected;
  }
  let next:Promise<Collected>|undefined;
  const collect = () => active ??= sample().finally(() => {active=undefined;});
  /** A sample that starts after this call. One already running may have read agy's file before it was written: the next
   * one follows it, and callers that come meanwhile share that one. */
  const fresh = () => !active ? collect() : next ??= active.catch(() => {}).then(() => {next=undefined; return collect();});
  return Object.assign(collect, {fresh});
}

/** The dashboard owns this timer; collection continues with no open browser. No separate launch job. */
export function startVendorCollection(ch:Pick<ClickHouse,'queryJSON'|'insert'>,
  read:() => Promise<Snapshot> = readVendorSnapshot, log:(s:string) => void = () => {}, agy:AgyRead = noAgy,
  sources?: Sources) {
  const collect = vendorCollector(ch,read,Date.now,agy,sources);
  const tick = () => {void collect().catch(() => log('Vendor history collection unavailable'));};
  const timer = setInterval(tick,60000);
  timer.unref();
  tick();
  return Object.assign(() => clearInterval(timer), {fresh:collect.fresh});
}
