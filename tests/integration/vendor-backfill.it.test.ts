import { afterAll, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { beforeAll, test } from '../support/clickhouse-gate';
import { startLocalClickHouse, type LocalClickHouse } from '../../src/lib/local-clickhouse';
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
