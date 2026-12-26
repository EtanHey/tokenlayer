import { createHash } from 'node:crypto';
import type { ClickHouse } from '../lib/clickhouse';
import { BACKFILL_SOURCE } from '../lib/vendor-backfill';
import { ANTIGRAVITY_POOLS, VENDOR_IDS, envelope, poolWindows } from '../usage/vendor-transfer';
import { VENDOR_RETENTION_DAYS, type readVendorInbox } from '../usage/vendor-queue';
import { readVendorSnapshot } from './vendors';
import type { VendorReading } from '../usage/vendors';
import { AGY_POOLS, type AgyFile } from '../usage/agy-quota';
import { AGY_FRESH_MINUTES, FRESH_MINUTES, historyFrom, seasonalPath, type Observation } from '../forecast/seasonal';
import { RESET_TOLERANCE_MS, roughPath } from '../forecast/rough';
import { groupObservations, vendorLiveSQL, vendorObservation, type VendorRow } from '../forecast/history';
import { measuredFor, readScores } from '../forecast/scores';

export { VENDOR_RETENTION_DAYS };
// The providers with a quota reading. Kiro never had one, so it never had a recorded line either.
const ids = VENDOR_IDS;
const poolKey = (id: typeof ANTIGRAVITY_POOLS[number]) => `antigravity-${id}` as const;
/** agy usage --json (docs/agy-quota.md): one series per pool and window, so both meters keep their own line. */
export const AGY_WINDOWS = [['weekly', '7d'], ['five_hour', '5h']] as const;
const agyKey = (pool: string, window: string) => `antigravity-${pool}-${window === '7d' ? 'weekly' : '5h'}`;
const agyIds = AGY_POOLS.flatMap(([pool]) => AGY_WINDOWS.map(([, window]) => agyKey(pool, window)));
const cacheIds = [...ids, ...ANTIGRAVITY_POOLS.map(poolKey)];
const seriesIds = [...cacheIds, ...cacheIds.map(id => `${id}-m1`), ...agyIds];
type AgyRead = () => Promise<AgyFile | null>;
const noAgy: AgyRead = async () => null;
/** A window shared by allowances that reset at different times: whose meter a line would be cannot be known. */
const AMBIGUOUS: unique symbol = Symbol('ambiguous-allowance');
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
type SeriesRow = {hour:string; read_at:string; pct:number; reset_at:string|null; window:string|null};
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

type CoverageRow = {
  vendor: string; window: string | null; from: number; to: number;
  from_pct: number; to_pct: number; from_reset: string | null; to_reset: string | null;
};

/** Keep only the two observations bracketing each outage, plus the last observation
 * per window so the browser can account for a fresh snapshot before it is collected. */
async function vendorCoverage(ch: Pick<ClickHouse,'queryJSON'>, snapshot: VisibleSnapshot, file: AgyFile | null) {
  const cutoffs = new Map<string, number>();
  const cutoff = (id: string, t: string | null | undefined) => {
    const at = Date.parse(t ?? '');
    if (Number.isFinite(at)) cutoffs.set(id, at);
  };
  if (!('error' in snapshot)) {
    for (const id of ids) cutoff(snapshot.series?.[id] ?? id, snapshot.vendors[id].observed_at);
    for (const pool of ANTIGRAVITY_POOLS) {
      const key = poolKey(pool);
      cutoff(snapshot.series?.[key] ?? key, snapshot.vendors.antigravity.observed_at);
    }
  }
  for (const id of agyIds) cutoff(id, file?.read_at);
  if (!cutoffs.size) return {};
  // Series names are fixed above. Cutoffs are numeric UTC milliseconds from the current snapshots.
  const eligible = [...cutoffs].map(([id, at]) =>
    `(vendor = '${id}' AND observed_at <= fromUnixTimestamp64Milli(${at}, 'UTC'))`).join(' OR ');
  const limit = seriesIds.length * (VENDOR_RETENTION_DAYS * 24 + 2);
  const rows = await ch.queryJSON<CoverageRow>(`
    SELECT vendor, window, t AS from, next_t AS to, pct AS from_pct, next_pct AS to_pct,
      toUnixTimestamp64Milli(reset_at) AS from_reset, toUnixTimestamp64Milli(next_reset) AS to_reset
    FROM (
      SELECT vendor, window, toUnixTimestamp64Milli(observed_at) AS t, pct, reset_at,
        leadInFrame(t, 1, toInt64(0)) OVER series AS next_t,
        leadInFrame(pct, 1) OVER series AS next_pct,
        leadInFrame(reset_at, 1) OVER series AS next_reset
      FROM tokenlayer.vendor_usage FINAL
      WHERE observed_at > now64(3) - INTERVAL 30 DAY AND observed_at <= now64(3) + INTERVAL 60 SECOND
        AND pct BETWEEN 0 AND 100 AND (${eligible})
      WINDOW series AS (PARTITION BY vendor, window ORDER BY observed_at
        ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING)
    )
    WHERE next_t = 0 OR next_t - t > 7200000
    ORDER BY vendor, t LIMIT ${limit + 1} SETTINGS max_execution_time=5`);
  if (rows.length > limit) throw Error('Vendor coverage exceeded history bound');
  const result: Record<string, Omit<CoverageRow, 'vendor'>[]> = {};
  for (const id of cutoffs.keys()) result[id] = [];
  for (const {vendor, from, to, from_reset, to_reset, ...row} of rows) {
    if (!cutoffs.has(vendor) || !Number.isFinite(Number(from)) || !Number.isFinite(Number(to))) continue;
    const iso = (t: string | null) => t === null ? null : new Date(Number(t)).toISOString();
    result[vendor]!.push({...row, from:Number(from), to:Number(to), from_reset:iso(from_reset), to_reset:iso(to_reset)});
  }
  return result;
}

/** Each recorded series' readings (src/forecast/history.ts), keyed `<series>/<window>` as the weekly check keys them. */
export async function vendorReadings(ch:Pick<ClickHouse,'queryJSON'>, now = Date.now()) {
  const rows = await ch.queryJSON<VendorRow>(vendorLiveSQL(historyFrom(now), now + 1));
  return groupObservations(rows, r => `${r.vendor}/${r.window ?? 'other'}`, vendorObservation);
}
/** The hour-of-week line for one series and window, from that window's own readings only, with its own measured
 * error. The same basis the weekly check replays (`seasonalPath` over `forecastBasis`). */
export function vendorForecast(readings: Map<string, Observation[]> | null, key: string, window: string | null,
  scores: ReturnType<typeof readScores>, now = Date.now(), currentReset?: number | null | typeof AMBIGUOUS) {
  const id = `${key}/${window ?? 'other'}`;
  const rows = readings?.get(id) ?? [];
  const opts = { claude: false, horizonHours: 240, freshMinutes: key.startsWith('antigravity') ? AGY_FRESH_MINUTES : FRESH_MINUTES };
  // Vendors are read on a timer, so a missing recent reading is never proof of idle: no held anchor here.
  const measured = measuredFor(scores, id);
  // Several allowances of this length reset at different times, and the stored readings (the binding allowance's, by
  // length only) do not say whose they were: no line is said to be this meter's.
  if (currentReset === AMBIGUOUS) {
    const reason = 'several allowances of this length reset at different times, and the recorded readings do not say which one they came from';
    return { method: 'hour-of-week' as const, points: null, cause: 'ambiguous-allowance' as const, reason, last_at: null, history_days: 0, hour_weeks: 0,
      next: 'this allowance to be the binding one', current_reset: null,
      rough: { method: 'recent-pace' as const, points: null, cause: 'ambiguous-allowance' as const, reason }, measured };
  }
  // The rough line must be in, and stop by, the reset the current snapshot shows for this same window. `current_reset`
  // names that reset, so the page can tell whether the meter it shows (after its own rebind) is the one forecast.
  return { ...seasonalPath(rows, now, opts), rough: roughPath(rows, now, { ...opts, ...(currentReset === undefined ? {} : { current: { reset: currentReset } }) }),
    ...(currentReset === undefined ? {} : { current_reset: currentReset === null ? null : new Date(currentReset).toISOString() }), measured };
}
/** Codex and Grok Build: a line per window the feed reports, so the browser draws the one it binds at its own clock. */
const windowForecasts = (readings: Map<string, Observation[]> | null, id: string, r: {window: string|null; resets_at?: unknown; windows?: unknown},
  scores: ReturnType<typeof readScores>, now: number) => {
  const listed = Array.isArray(r.windows) ? r.windows as {window?: string|null; resets_at?: unknown}[] : [];
  const windows = new Set<string|null>([r.window, ...listed.map(w => w?.window ?? null)]);
  return Object.fromEntries([...windows].map(w => [w ?? 'other', vendorForecast(readings, id, w, scores, now, currentFor(r, listed, w))]));
};
/** The reset of the meter a window's line is for. The binding window's is the binding allowance's own (whose readings
 * history stores). Another window is one allowance only when every allowance of that length resets together. */
function currentFor(r: {window: string|null; resets_at?: unknown}, listed: {window?: string|null; resets_at?: unknown}[], w: string|null) {
  if (w === r.window) return resetOf(r.resets_at);
  const resets = [...new Set(listed.filter(x => (x?.window ?? null) === w).map(x => resetOf(x.resets_at)))];
  if (resets.length === 1) return resets[0]!;
  return resets.every(t => t !== null) && Math.max(...resets as number[]) - Math.min(...resets as number[]) <= RESET_TOLERANCE_MS
    ? Math.min(...resets as number[]) : AMBIGUOUS;
}
/** A snapshot's reset time in ms, or null when it shows none. */
const resetOf = (v: unknown) => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };
const FORECAST_UNAVAILABLE = 'Forecast history unavailable';

/** GETs only read history; a failed history query must not hide the latest snapshot. */
export async function readVendorsWithHistory(ch:Pick<ClickHouse,'queryJSON'>, read:() => Promise<VisibleSnapshot> = readVendorSnapshot,
  agy:AgyRead = noAgy, scores:() => ReturnType<typeof readScores> = () => readScores(), clock:() => number = Date.now) {
  const [snapshot, file] = await Promise.all([read(), agy().catch(() => null)]);
  const unavailable = {error:'Vendor history unavailable'};
  // agy's reading is the M1's own file: it is served (with its four recorded lines) even when the M4 snapshot is missing.
  const now = clock();
  const [history, coverage, readings] = await Promise.all([
    'error' in snapshot && !file ? null : vendorHistory(ch).catch(() => null),
    vendorCoverage(ch, snapshot, file).catch(() => null),
    'error' in snapshot && !file ? null : vendorReadings(ch, now).catch(() => null),
  ]);
  const agyHistory = (series: typeof history | typeof coverage, fallback: unknown) =>
    Object.fromEntries(AGY_POOLS.map(([pool]) => [pool, Object.fromEntries(
      AGY_WINDOWS.map(([meter, window]) => [meter, series?.[agyKey(pool, window)] ?? fallback]))]));
  const scored = scores();
  // The default prediction for each agy meter, from its own recorded series.
  const agyForecast = () => file && readings ? Object.fromEntries(file.pools.map(p => [p.id, Object.fromEntries(AGY_WINDOWS.map(([meter, window]) =>
    [meter, vendorForecast(readings, agyKey(p.id, window), window, scored, now, resetOf(p[meter]?.refreshes_at))]))])) : undefined;
  // The readings were asked for and the read failed: say so (and when), not "no line" or "an older server".
  const failed = readings === null && !('error' in snapshot && !file) ? {error:FORECAST_UNAVAILABLE, failed_at:new Date(now).toISOString()} : null;
  const agy_quota = file ? {...file, history:agyHistory(history, unavailable),
    ...(coverage ? {history_coverage:agyHistory(coverage, undefined)} : {}),
    ...(readings ? {forecast:agyForecast()} : failed ? {forecast_error:failed} : {})} : null;
  const agyPart = agy_quota ? {agy_quota} : {};
  if ('error' in snapshot) return {error:'Vendor snapshot unavailable', ...agyPart};
  const series = (id: CacheSeries) => snapshot.series?.[id] ?? id;
  return {...snapshot,vendors:Object.fromEntries(ids.map(id => [id,{...snapshot.vendors[id],
    history:history ? history[series(id)] : unavailable,
    history_coverage:coverage?.[series(id)],
    ...(readings ? {forecasts:windowForecasts(readings, series(id), snapshot.vendors[id], scored, now)} : failed ? {forecasts_error:failed} : {}),
    ...(id === 'antigravity' ? {pool_history:Object.fromEntries(ANTIGRAVITY_POOLS.map(pool =>
      [pool, history ? history[series(poolKey(pool))] : unavailable])),
      pool_history_coverage:coverage && Object.fromEntries(ANTIGRAVITY_POOLS.map(pool => [pool, coverage[series(poolKey(pool))]]))
    } : {})}])), ...agyPart};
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
