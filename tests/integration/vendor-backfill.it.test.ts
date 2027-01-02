import { afterAll, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { beforeAll, test } from '../support/clickhouse-gate';
import { startLocalClickHouse, type LocalClickHouse } from '../../src/lib/local-clickhouse';
import { vendorLiveSQL } from '../../src/forecast/history';
import { vendorCollector } from '../../src/dashboard/vendor-history';
import { readVendorSnapshot } from '../../src/dashboard/vendors';
import { envelope } from '../../src/usage/vendor-transfer';
import { parseVendorLogs, planVendorBackfill, insertVendorBackfill } from '../../src/lib/vendor-backfill';
let local:LocalClickHouse;
beforeAll(async()=>{
  local=await startLocalClickHouse();
  await local.client.exec('CREATE DATABASE tokenlayer');
  for (const f of ['013_vendor_usage.sql','014_vendor_history_source.sql'])
    await local.client.exec(readFileSync(`schema/${f}`,'utf8').split('\n').filter(l=>!l.startsWith('--')).join('\n').replace(/;\s*$/,''));
},40000);
afterAll(async()=>{await local?.stop();});
test('real throwaway ClickHouse: five-minute overlap, source marker and idempotent replay',async()=>{
  const day=new Date(Date.now()-86400000).toISOString().slice(0,10);
  const rows=parseVendorLogs([{file:`${day}-TRIAGE-LOG.md`,text:'10:01 IST Codex 20%; Cursor 30%\n10:06 IST Codex 22%'}]).accepted;
  await local.client.insert('vendor_usage',[{vendor:'codex',observed_at:rows[0]!.observed_at.replace('T',' ').replace('Z',''),pct:19,window:'7d',reset_at:null}]);
  expect((await planVendorBackfill(local.client,rows)).accepted).toHaveLength(2);
  const sizes:number[]=[];
  const batched={queryJSON:local.client.queryJSON.bind(local.client),
    insert:async (table:string,batch:readonly unknown[],token?:string)=>{sizes.push(batch.length);await local.client.insert(table,batch,token);}};
  expect(await insertVendorBackfill(batched,rows)).toBe(2);
  expect(sizes).toEqual([2]);
  expect(await insertVendorBackfill(local.client,rows)).toBe(0);
  const saved=await local.client.queryJSON<{source:string}>("SELECT source FROM tokenlayer.vendor_usage FINAL ORDER BY vendor, observed_at");
  expect(saved).toHaveLength(3);
  expect(saved.filter(r=>r.source.startsWith('triage-v1:'))).toHaveLength(2);
  expect(saved.some(r=>r.source==='snapshot')).toBe(true);
});
test('a real reading replaces a backfilled one of the same time, once, and is not replaced by a rerun',async()=>{
  const ch=local.client, now=Date.now(), at=now-60000, observed_at=new Date(at).toISOString(), reset=now+48*3600000;
  const logged={vendor:'codex' as const,pct:10,window:'7d',observed_at,source:'fixture:1',rule:'test'};
  expect(await insertVendorBackfill(ch,[logged])).toBe(1);
  const delivery=JSON.stringify(envelope({codex:{pct:75,window:'7d',observed_at,resets_at:new Date(reset).toISOString(),stale:false}},now));
  let inserts=0, acks=0;
  const counted={queryJSON:ch.queryJSON.bind(ch),insert:(...args:Parameters<typeof ch.insert>)=>{inserts++;return ch.insert(...args);}};
  // A new collector each time, as after a restart.
  const poll=()=>vendorCollector(counted,()=>readVendorSnapshot(async()=>({mtimeMs:now,text:delivery}),now),()=>now,undefined,
    {inbox:async()=>({snapshots:[delivery],ack:async()=>{acks++;}})})();
  const state=async()=>({
    stored:await ch.queryJSON(`SELECT pct, source, toUnixTimestamp64Milli(reset_at) AS reset FROM tokenlayer.vendor_usage FINAL
      WHERE vendor='codex' AND observed_at=fromUnixTimestamp64Milli(${at})`),
    live:await ch.queryJSON(vendorLiveSQL(at,at+1)),inserts,acks});
  const real={stored:[{pct:75,source:'m4',reset}],live:[{vendor:'codex',window:'7d',at,pct:75,reset}],inserts:1};
  await poll();
  expect(await state()).toEqual({...real,acks:1});
  await poll();
  expect(await insertVendorBackfill(ch,[logged])).toBe(0);
  expect(await state()).toEqual({...real,acks:2});
});
