import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { vendorRows, vendorCollector, vendorHistory, startVendorCollection, VENDOR_RETENTION_DAYS } from '../../src/dashboard/vendor-history';
import { readVendorSnapshot } from '../../src/dashboard/vendors';
import { createHandler } from '../../src/dashboard/server';
import { fakeHub } from '../fable/fixtures';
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

test('history exposes UTC hour/read timestamps in the page series shape', async () => {
  const rows = [{vendor:'codex',hour:now-H,read_at:now-H/2,pct:20,reset_at:now+24*H,window:'7d'}];
  const result = await vendorHistory({queryJSON:async <T>() => rows as T[]});
  expect(result.codex).toEqual([{hour:iso(now-H),read_at:iso(now-H/2),pct:20,reset_at:iso(now+24*H),window:'7d'}]);
  expect(result.kiro).toEqual([]);
});

test('vendor cards grow a recorded chart and project only with enough recent observations', async () => {
  const ctx = createContext({Intl,Date,Math,Number,String,Object,Array,Set,Map,JSON,isFinite});
  runInContext(readFileSync('src/dashboard/overview.js','utf8'),ctx);
  const s = await snapshot();
  if ('error' in s) throw Error('fixture');
  const r = s.vendors.codex;
  const row = (hours:number,pct:number) => ({hour:iso(now-hours*H),read_at:iso(now-hours*H+1),pct,reset_at:r.resets_at,window:'7d'});
  const lab = (history:unknown) => ctx.TL.vendorLab('codex','Codex',{...s,vendors:{...s.vendors,codex:{...r,history}}},
    {now,T0:now-8*24*H,T1:now+7*24*H});
  expect(lab([row(1,15)]).compact).toContain('needs 2 h');
  expect(lab([row(1,15),row(1,17)]).compact).not.toBeNull();
  const full = lab([row(2,10),row(1,15)]);
  expect(full.compact).toBeNull();
  expect(full.chart.remaining.rec.at(-1)).toEqual({t:now,v:75});
  expect(full.chart.remaining.proj.length).toBeGreaterThan(1);
  expect(full.st.burn.value).not.toBe('Unknown');
  expect(lab({error:'History unavailable'}).compact).toContain('did not load');
});


test('GET vendors serves history without inserting; a failed history read preserves the latest number', async () => {
  let fail = false;
  const h = createHandler({logins:['owner'], origin:'https://dash.test', secret:'test', hub:fakeHub() as never,
    path:'/nonexistent-vendor-test/state.json', vendorSnapshot:() => snapshot(),
    ch:{queryJSON:async <T>() => {if (fail) throw Error('private detail'); return [] as T[];}}});
  const get = () => h(new Request('https://dash.test/api/vendors',{headers:{'Tailscale-User-Login':'owner'}}));
  const ok = await get();
  expect(ok.headers.get('Cache-Control')).toBe('no-store');
  expect((await ok.json()).vendors.codex).toMatchObject({pct:25,history:[]});
  fail = true;
  const body = await (await get()).json();
  expect(body.vendors.codex).toMatchObject({pct:25,history:{error:'Vendor history unavailable'}});
  expect(JSON.stringify(body)).not.toContain('private detail');
});

test('all four vendors retain independent observation keys, and a window change keeps the card compact', async () => {
  const text = JSON.stringify(envelope(Object.fromEntries(['codex','cursor','antigravity','kiro'].map((id,i) => [id,
    {pct:i*10,window:'7d',observed_at:iso(now),stale:false}])),now));
  const s = await readVendorSnapshot(async () => ({text,mtimeMs:now}),now);
  expect(vendorRows(s,now).map(r => [r.vendor,r.pct])).toEqual([['codex',0],['cursor',10],['antigravity',20],['kiro',30]]);
  const ctx = createContext({Intl,Date,Math,Number,String,Object,Array,Set,Map,JSON,isFinite});
  runInContext(readFileSync('src/dashboard/overview.js','utf8'),ctx);
  if ('error' in s) throw Error('fixture');
  s.vendors.codex.window = 'monthly';
  const history = [1,2].map(h => ({hour:iso(now-h*H),read_at:iso(now-h*H),pct:5,window:'7d',reset_at:null}));
  const lab = ctx.TL.vendorLab('codex','Codex',{...s,vendors:{codex:{...s.vendors.codex,history}}},
    {now,T0:now-8*24*H,T1:now+7*24*H});
  expect(lab.compact).toContain('0 h of history');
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

test('two weeks of backfilled-shape history supplies vendor pace, projection, observed resets and run-out', () => {
  const ctx = createContext({Intl,Date,Math,Number,String,Object,Array,Set,Map,JSON,isFinite});
  runInContext(readFileSync('src/dashboard/overview.js','utf8'),ctx);
  for (const id of ['codex','cursor']) {
    const history = Array.from({length:14*24},(_,i)=>({hour:iso(now-(14*24-i)*H),read_at:iso(now-(14*24-i)*H),
      pct:i%100,window:'7d',reset_at:null}));
    const v = {vendors:{[id]:{pct:36,observed_at:iso(now),resets_at:iso(now+48*H),window:'7d',stale:false,history}}};
    const lab = ctx.TL.vendorLab(id,id,v,{now,T0:now-14*24*H,T1:now+7*24*H},3);
    expect(lab.compact).toBeNull();
    expect(lab.chart.remaining.rec.length).toBeGreaterThan(300);
    expect(lab.chart.remaining.proj.length).toBeGreaterThan(1);
    expect(lab.chart.remaining.proj24.length).toBeGreaterThan(1);
    expect(lab.steps.length).toBeGreaterThan(3);
    expect(lab.st.burn.value).toBe('1%/h');
    expect(lab.st.poolEmpty.value).not.toBe('Unknown');
    expect(lab.st.nextReset.value).not.toBe('Unknown');
    v.vendors[id]!.stale = true;
    expect(ctx.TL.vendorLab(id,id,v,{now,T0:now-14*24*H,T1:now+7*24*H},3).chart.remaining.proj).toEqual([]);
  }
});

test('vendor projections handle empty-now, gaps, resets and selected pace windows conservatively', () => {
  const ctx = createContext({Intl,Date,Math,Number,String,Object,Array,Set,Map,JSON,isFinite});
  runInContext(readFileSync('src/dashboard/overview.js','utf8'),ctx);
  const row = (h:number,pct:number,reset_at:string|null=null)=>({hour:iso(now-h*H),read_at:iso(now-h*H),pct,window:'7d',reset_at});
  const r = {pct:50,observed_at:iso(now),resets_at:null,window:'7d',stale:false,history:[row(3,10),row(2,20),row(1,40)]};
  const lab = (hours=3)=>ctx.TL.vendorLab('codex','Codex',{vendors:{codex:r}},{now,T0:now-14*24*H,T1:now+7*24*H},hours);
  expect(lab(1).st.burn.value).toBe('10%/h');
  expect(lab(3).st.burn.value).toBe('13.3%/h');
  r.pct=100;r.observed_at=iso(now-60000);
  expect(lab().st.poolEmpty.value).toBe('Empty now');
  r.pct=50;r.observed_at=iso(now);r.history=[row(4,10)];
  expect(lab(6).st.burn.value).toBe('Unknown');
  r.history=[row(2,99,iso(now-H)),row(1,40)];
  expect(lab().st.burn.value).toBe('10%/h');
  expect(lab().steps.filter((s:{observed?:boolean})=>s.observed)).toHaveLength(0); // logged reset has its own step
});
