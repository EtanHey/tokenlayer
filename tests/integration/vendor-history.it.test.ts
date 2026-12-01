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
      {id:'gemini',pct:10,window:'5h',resets_at:reset(3)},
      {id:'other',pct:75,window:'7d',resets_at:reset(80)},
    ]}
  },now))}),now);
  await vendorCollector(ch,read,() => now)();
  await vendorCollector(ch,read,() => now)();
  const api = await readVendorsWithHistory(ch,read);
  expect(api).toMatchObject({vendors:{antigravity:{pool_history:{
    gemini:[{pct:10,reset_at:reset(3),window:'5h'}],
    other:[{pct:75,reset_at:reset(80),window:'7d'}],
  }}}});
});
