import { afterAll, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { beforeAll, test } from '../support/clickhouse-gate';
import { startLocalClickHouse, type LocalClickHouse } from '../../src/lib/local-clickhouse';
import { vendorCollector, vendorHistory, readVendorsWithHistory } from '../../src/dashboard/vendor-history';
import { readVendorSnapshot } from '../../src/dashboard/vendors';
import { envelope } from '../../src/usage/vendor-transfer';

let local:LocalClickHouse;
beforeAll(async () => {
  local = await startLocalClickHouse();
  await local.client.exec('CREATE DATABASE tokenlayer');
  await local.client.exec(readFileSync('schema/013_vendor_usage.sql','utf8'));
  await local.client.exec(readFileSync('schema/014_vendor_history_source.sql','utf8'));
},40000);
afterAll(async () => {await local?.stop();});

test('real local ClickHouse: restart/replay dedupe, hourly series, null resets and physical TTL expiry', async () => {
  const ch = local.client, H = 3600000, now = Math.floor(Date.now()/H)*H;
  const iso = (t:number) => new Date(t).toISOString();
  let at = now-H, pct = 10;
  const read = () => readVendorSnapshot(async () => ({mtimeMs:now,text:JSON.stringify(envelope({
    codex:{pct,window:'7d',observed_at:iso(at),resets_at:iso(now+H),stale:false},
    cursor:{pct:30,window:'monthly',observed_at:iso(at),resets_at:null,stale:false}
  },now))}),now);
  const tick = vendorCollector(ch,read,() => now);
  await Promise.all([tick(),tick()]);
  await vendorCollector(ch,read,() => now)();
  expect((await ch.queryJSON<{n:number}>('SELECT count() AS n FROM tokenlayer.vendor_usage'))[0]!.n).toBe(2);
  pct = 15; at = now-H/2;
  await tick();
  pct = 20; at = now;
  await tick();
  // Simulate replay after dedup-token expiry/concurrent processes; logical key remains unique before merge.
  await ch.exec(`INSERT INTO tokenlayer.vendor_usage (vendor,observed_at,pct,window)
    VALUES ('kiro',now64(3),1,NULL),('codex',now64(3)-INTERVAL 31 DAY,99,'7d')`);
  const history = await vendorHistory(ch);
  expect(await ch.queryJSON("SELECT DISTINCT source FROM tokenlayer.vendor_usage WHERE vendor IN ('codex','cursor') AND observed_at >= now()-INTERVAL 2 HOUR")).toEqual([{source:'m4'}]);
  expect(history.codex.map(r => r.pct)).toEqual([15,20]);
  expect(history.codex[0]!.read_at).toBe(iso(now-H/2));
  expect(history.codex[0]!.hour).toBe(iso(now-H));
  expect(history.cursor[0]!.reset_at).toBeNull();
  const api = await readVendorsWithHistory(ch,read);
  if ('error' in api) throw Error('fixture');
  expect(api.vendors.codex.history).toEqual(history.codex);
  const existing = (await ch.queryJSON<{n:number}>('SELECT count() AS n FROM tokenlayer.vendor_usage'))[0]!.n;
  // Repeat the complete batch without a token, as if the insert acknowledgement were lost.
  await ch.exec('INSERT INTO tokenlayer.vendor_usage SELECT * FROM tokenlayer.vendor_usage');
  expect((await ch.queryJSON<{n:number}>('SELECT count() AS n FROM tokenlayer.vendor_usage FINAL'))[0]!.n).toBe(existing);
  expect(await vendorHistory(ch)).toEqual(history);
  await ch.exec('OPTIMIZE TABLE tokenlayer.vendor_usage FINAL');
  expect((await ch.queryJSON<{n:number}>("SELECT count() AS n FROM tokenlayer.vendor_usage WHERE observed_at < now()-INTERVAL 30 DAY"))[0]!.n).toBe(0);
});

test('real local ClickHouse keeps the two Antigravity pool histories distinct across replay', async () => {
  const ch = local.client, now = Date.now();
  const reset = (hours: number) => new Date(now + hours * 3600000).toISOString();
  const read = () => readVendorSnapshot(async () => ({mtimeMs:now,text:JSON.stringify(envelope({
    antigravity:{pct:75,window:'7d',observed_at:reset(0),resets_at:reset(80),stale:false,windows:[
      {id:'gemini',pct:0,window:'5h',resets_at:null},
      {id:'other',pct:75,window:'7d',resets_at:reset(80)},
    ]}
  },now))}),now);
  await vendorCollector(ch,read,() => now)();
  await vendorCollector(ch,read,() => now)();
  const api = await readVendorsWithHistory(ch,read);
  expect(api).toMatchObject({vendors:{antigravity:{pool_history:{
    gemini:[{pct:0,reset_at:null,window:'5h'}],
    other:[{pct:75,reset_at:reset(80),window:'7d'}],
  }}}});
});

// Dashboard v3 A: agy usage --json (docs/agy-quota.md) records four lines, one per pool and window, and is served even
// when the M4 snapshot is missing.
test('real local ClickHouse records agy\'s four meters once per read and serves them without the M4 snapshot', async () => {
  const ch = local.client, H = 3600000, now = Math.floor(Date.now()/H)*H;
  const iso = (t:number) => new Date(t).toISOString();
  const ch_ = (t:number) => iso(t).slice(0,23).replace('T',' '); // DateTime64(3) as ClickHouse prints it
  let read = now - H;
  const file = () => ({read_at:iso(read), attempted_at:iso(read), last_error:null, pools:[
    {id:'gemini' as const,label:'Gemini models',models:['Gemini 4 Neon'],
      weekly:{left_pct:72.62,refreshes_at:iso(now+150*H)},five_hour:{left_pct:96.1,refreshes_at:iso(now+4*H)}},
    {id:'other' as const,label:'Claude and GPT models',models:['Claude Opus 5.5'],
      weekly:{left_pct:50,refreshes_at:iso(now+67*H)},five_hour:{left_pct:100,refreshes_at:null}}]});
  const missing = async () => ({error:'Vendor snapshot unavailable'} as const);
  const tick = vendorCollector(ch,missing,() => now,async () => file());
  await tick(); await tick(); // the dashboard samples every minute; one agy read is recorded once
  const rows = () => ch.queryJSON<{vendor:string;pct:number;window:string;reset_at:string|null}>(
    `SELECT vendor, pct, window, toString(reset_at) AS reset_at FROM tokenlayer.vendor_usage FINAL WHERE vendor LIKE 'antigravity-%-%' ORDER BY vendor`);
  expect(await rows()).toEqual([
    {vendor:'antigravity-gemini-5h',pct:3.9,window:'5h',reset_at:ch_(now+4*H)},
    {vendor:'antigravity-gemini-weekly',pct:27.38,window:'7d',reset_at:ch_(now+150*H)},
    {vendor:'antigravity-other-5h',pct:0,window:'5h',reset_at:null},
    {vendor:'antigravity-other-weekly',pct:50,window:'7d',reset_at:ch_(now+67*H)}]);
  read = now - H/2;
  await tick();
  const api = await readVendorsWithHistory(ch,missing,async () => file());
  expect(api).toMatchObject({error:'Vendor snapshot unavailable', agy_quota:{read_at:iso(now-H/2), history:{
    gemini:{weekly:[{pct:27.38,window:'7d',read_at:iso(now-H/2)}], five_hour:[{pct:3.9,window:'5h'}]},
    other:{weekly:[{pct:50}], five_hour:[{pct:0,reset_at:null}]}}}});
  expect((await ch.queryJSON<{n:number}>("SELECT count() AS n FROM tokenlayer.vendor_usage FINAL WHERE vendor LIKE 'antigravity-%-%'"))[0]!.n).toBe(8);
  // No agy file: nothing new, and the reply carries no agy_quota.
  expect(await readVendorsWithHistory(ch,missing)).toEqual({error:'Vendor snapshot unavailable'});
});

test('retained observations give exact per-window gap edges before hourly reduction', async () => {
  const H = 3600000, minute = H / 60;
  const origin = Math.floor(Date.now() / H) * H - 48 * H;
  const at = (h: number, m: number) => origin + h * H + m * minute;
  const iso = (t: number) => new Date(t).toISOString();
  const obs = at(16, 50);
  const read = () => readVendorSnapshot(async () => ({mtimeMs:obs,text:JSON.stringify(envelope({
    cursor:{pct:50,window:'7d',observed_at:iso(obs),resets_at:iso(obs+H),stale:false}
  },obs))}),obs);
  const stored = (t: number, window: string, pct = 40) => ({vendor:'cursor',window,pct,
    observed_at:iso(t).replace('T',' ').replace('Z','')});
  const late = at(3,48) + 35000;
  await local.client.insert('vendor_usage', [
    stored(at(1,48), '7d'), stored(late, '7d'),
    ...[4, 6, 8, 10].map(h => stored(at(h,30), '7d')),
    stored(at(11,31), '7d'), stored(at(13,0), '5h'), stored(at(13,10), '7d', 101),
    stored(at(14,2), '7d'), stored(at(16,32), '7d'), stored(at(16,49), '7d'), stored(at(16,55), '7d'),
  ]);
  const before = await readVendorsWithHistory(local.client,read);
  if ('error' in before) throw Error('fixture');
  expect(before.vendors.cursor.history_coverage).toContainEqual(expect.objectContaining({from:at(1,48),to:late,window:'7d'}));
  await local.client.insert('vendor_usage', [stored(at(3,18), '7d')]);
  const api = await readVendorsWithHistory(local.client,read);
  if ('error' in api) throw Error('fixture');
  const {history, ...cursor} = api.vendors.cursor;
  expect(history).toEqual(before.vendors.cursor.history);
  expect(Array.isArray(history) && history.map(r => r.read_at)).toContain(iso(late));
  expect(cursor).toMatchObject({history_coverage:[
    {window:'7d', from:at(11,31), to:at(14,2)},
    {window:'5h', from:at(13,0), to:0},
    {window:'7d', from:at(14,2), to:at(16,32)},
    {window:'7d', from:at(16,49), to:0},
  ]});
});
