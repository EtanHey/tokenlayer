import { afterAll, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { beforeAll, test } from '../support/clickhouse-gate';
import { startLocalClickHouse, type LocalClickHouse } from '../../src/lib/local-clickhouse';
import { vendorLiveSQL, type VendorRow } from '../../src/forecast/history';
import { vendorCollector } from '../../src/dashboard/vendor-history';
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

test('real local ClickHouse: restart/replay dedupe, Limits readings, null resets and physical TTL expiry', async () => {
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
  const live = () => ch.queryJSON<VendorRow>(vendorLiveSQL(now-H, now+1));
  const history = await live();
  expect(await ch.queryJSON("SELECT DISTINCT source FROM tokenlayer.vendor_usage WHERE vendor IN ('codex','cursor') AND observed_at >= now()-INTERVAL 2 HOUR")).toEqual([{source:'m4'}]);
  expect(history.filter(r => r.vendor === 'codex').map(r => [r.at, r.pct])).toEqual([[now-H,10],[now-H/2,15],[now,20]]);
  expect(history.find(r => r.vendor === 'cursor')!.reset).toBeNull();
  const existing = (await ch.queryJSON<{n:number}>('SELECT count() AS n FROM tokenlayer.vendor_usage'))[0]!.n;
  // Repeat the complete batch without a token, as if the insert acknowledgement were lost.
  await ch.exec('INSERT INTO tokenlayer.vendor_usage SELECT * FROM tokenlayer.vendor_usage');
  expect((await ch.queryJSON<{n:number}>('SELECT count() AS n FROM tokenlayer.vendor_usage FINAL'))[0]!.n).toBe(existing);
  expect(await live()).toEqual(history);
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
  const rows = await ch.queryJSON<VendorRow>(vendorLiveSQL(now, now+1));
  expect(rows.filter(r => r.vendor.startsWith('antigravity-'))).toEqual([
    {vendor:'antigravity-gemini',at:now,pct:0,reset:null,window:'5h'},
    {vendor:'antigravity-other',at:now,pct:75,reset:now+80*3600000,window:'7d'},
  ]);
});

test('real local ClickHouse records agy\'s four meters once per read without the M4 snapshot', async () => {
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
  const latest = await ch.queryJSON<VendorRow>(vendorLiveSQL(read, read+1));
  expect(latest.filter(r => r.vendor.startsWith('antigravity-'))).toMatchObject([
    {vendor:'antigravity-gemini-5h',pct:3.9,at:read}, {vendor:'antigravity-gemini-weekly',pct:27.38,at:read},
    {vendor:'antigravity-other-5h',pct:0,reset:null,at:read}, {vendor:'antigravity-other-weekly',pct:50,at:read},
  ]);
  await vendorCollector(ch, missing, () => now)(); // Missing both sources adds nothing.
  expect((await ch.queryJSON<{n:number}>("SELECT count() AS n FROM tokenlayer.vendor_usage FINAL WHERE vendor LIKE 'antigravity-%-%'"))[0]!.n).toBe(8);
});
