import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { vendorRows, vendorCollector, startVendorCollection, VENDOR_RETENTION_DAYS } from '../../src/dashboard/vendor-history';
import { readVendorSnapshot } from '../../src/dashboard/vendors';
import { envelope } from '../../src/usage/vendor-transfer';

const H = 3600000, now = Math.floor(Date.now()/H)*H;
const iso = (at: number) => new Date(at).toISOString();
const snapshot = (at = now, pct: number|null = 25) => readVendorSnapshot(async () => ({
  text:JSON.stringify(envelope({codex:{pct, window:'7d', observed_at:iso(at), resets_at:iso(now+24*H), stale:false}},now)),
  mtimeMs:now}),now);

test('retain only valid observed numbers inside the 30 day retention bound', async () => {
  expect(VENDOR_RETENTION_DAYS).toBe(30);
  expect(vendorRows(await snapshot(), now)).toMatchObject([{vendor:'codex', pct:25}]);
  for (const s of [await snapshot(now-31*24*H), await snapshot(now+60001), await snapshot(now,null), {error:'unavailable'}])
    expect(vendorRows(s,now)).toEqual([]);
  expect(readFileSync('schema/013_vendor_usage.sql','utf8')).toMatch(/TTL.*INTERVAL 30 DAY/);
});

test('collector serializes overlapping ticks, retries failures, and never inserts a known vendor/time again', async () => {
  let inserts = 0, reads = 0, fail = true;
  const stored: unknown[] = [];
  const ch = { queryJSON:async <T>() => stored as T[], insert:async (_:string, rows:readonly unknown[]) => {
    inserts++; if (fail) {fail=false; throw Error('unavailable');} stored.push(...rows);
  }};
  const tick = vendorCollector(ch, async () => {reads++; return snapshot();}, () => now);
  await expect(tick()).rejects.toThrow('unavailable');
  await Promise.all([tick(),tick(),tick()]);
  expect(inserts).toBe(2);
  expect(reads).toBe(2);
  await tick();
  expect(inserts).toBe(2);
  // A new process has no in-memory seen set.
  await vendorCollector(ch, () => snapshot(), () => now)();
  expect(inserts).toBe(2);
});

test('all three vendors retain independent observation keys', async () => {
  const text = JSON.stringify(envelope(Object.fromEntries(['codex','cursor','antigravity','kiro'].map((id,i) => [id,
    {pct:i*10,window:'7d',observed_at:iso(now),stale:false}])),now));
  const s = await readVendorSnapshot(async () => ({text,mtimeMs:now}),now);
  expect(vendorRows(s,now).map(r => [r.vendor,r.pct])).toEqual([['codex',0],['cursor',10],['antigravity',20]]);
});


test('dashboard sampler starts without a page request, sanitizes errors and can be stopped', async () => {
  let finish!:() => void;
  const logged = new Promise<void>(resolve => {finish=resolve;});
  const messages:string[] = [];
  const stop = startVendorCollection({queryJSON:async () => {throw Error('private path');},insert:async () => {}},
    () => snapshot(), message => {messages.push(message); finish();});
  try {await logged;} finally {stop();}
  expect(messages).toEqual(['Vendor history collection unavailable']);
});

// Dashboard v3 A2: an off five-hour meter (the pool's weekly limit is used up) records no five-hour point; the weekly does.
test('agy rows: an off five-hour meter records nothing for that window, the 0% weekly meter still records 100 used', async () => {
  const {agyRows} = await import('../../src/dashboard/vendor-history');
  const file = {read_at:iso(now-5*60000), attempted_at:iso(now-5*60000), last_error:null, pools:[
    {id:'gemini' as const, label:'Gemini models', models:[], weekly:{left_pct:48.43, refreshes_at:iso(now+147*H)}, five_hour:{left_pct:0, refreshes_at:iso(now+2*H)}},
    {id:'other' as const, label:'Claude and GPT models', models:[], weekly:{left_pct:0, refreshes_at:iso(now+64*H)},
      five_hour:{left_pct:null, refreshes_at:null, off:'weekly' as const}}]};
  expect(agyRows(file, now).map(r => [r.vendor, r.pct, r.window])).toEqual([
    ['antigravity-gemini-weekly', 51.57, '7d'], ['antigravity-gemini-5h', 100, '5h'], ['antigravity-other-weekly', 100, '7d']]);
});
