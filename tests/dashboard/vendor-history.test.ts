import { overviewSource } from "../../src/dashboard/overview-source";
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
  expect(result).not.toHaveProperty('kiro'); // Kiro never had a reading, so it has no recorded line to ask for
});

test('vendor cards grow a recorded chart and project only with enough recent observations', async () => {
  const ctx = createContext({Intl,Date,Math,Number,String,Object,Array,Set,Map,JSON,isFinite});
  runInContext(overviewSource(readFileSync('src/dashboard/overview.js','utf8')),ctx);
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
  let fail = false, pct = 25;
  const handler = () => createHandler({logins:['owner'], origin:'https://dash.test', secret:'test', hub:fakeHub() as never,
    path:'/nonexistent-vendor-test/state.json', vendorSnapshot:() => snapshot(now, pct),
    ch:{queryJSON:async <T>() => {if (fail) throw Error('private detail'); return [] as T[];}}});
  const h = handler();
  const get = (read = h, refresh = false) => read(new Request('https://dash.test/api/vendors', {
    headers: {'Tailscale-User-Login':'owner', ...(refresh ? {'X-Tokenlayer-Refresh':'1'} : {})},
  }));
  const ok = await get();
  expect(ok.headers.get('Cache-Control')).toBe('no-store');
  expect((await ok.json()).vendors.codex).toMatchObject({pct:25,history:[]});
  fail = true;
  pct = 41;
  const latest = await get(h, true);
  const body = await latest.json();
  expect(body.vendors.codex).toMatchObject({pct:41,history:{error:'Vendor history unavailable'}});
  expect(latest.headers.get('X-Tokenlayer-Data-Stale')).toBeNull();
  expect(await (await get()).json()).toEqual(body);
  expect(JSON.stringify(body)).not.toContain('private detail');
});

test('all three vendors retain independent observation keys, and a window change keeps the card compact', async () => {
  const text = JSON.stringify(envelope(Object.fromEntries(['codex','cursor','antigravity','kiro'].map((id,i) => [id,
    {pct:i*10,window:'7d',observed_at:iso(now),stale:false}])),now));
  const s = await readVendorSnapshot(async () => ({text,mtimeMs:now}),now);
  expect(vendorRows(s,now).map(r => [r.vendor,r.pct])).toEqual([['codex',0],['cursor',10],['antigravity',20]]);
  const ctx = createContext({Intl,Date,Math,Number,String,Object,Array,Set,Map,JSON,isFinite});
  runInContext(overviewSource(readFileSync('src/dashboard/overview.js','utf8')),ctx);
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
  runInContext(overviewSource(readFileSync('src/dashboard/overview.js','utf8')),ctx);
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
  runInContext(overviewSource(readFileSync('src/dashboard/overview.js','utf8')),ctx);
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

const vendorModel = (history:unknown[], extra:Record<string,unknown>={}) => {
  const ctx=createContext({Intl,Date,Math,Number,String,Object,Array,Set,Map,JSON,isFinite});
  runInContext(overviewSource(readFileSync('src/dashboard/overview.js','utf8')),ctx);
  return ctx.TL.vendorLab('cursor','Cursor',{vendors:{cursor:{pct:39,window:'7d',observed_at:iso(now),
    resets_at:iso(now+48*H),stale:false,history,...extra}}},{now,T0:now-14*24*H,T1:now+7*24*H},24);
};
const hm = (t:number) => new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Jerusalem',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(t);
const historyPoint = (h:number,pct:number) => ({hour:iso(now-h*H),read_at:iso(now-h*H),pct,window:'7d',reset_at:null});

test('rounding drops up to half a point and their rebounds add neither resets nor burn', () => {
  // Cursor-shaped series: six rounding drops and two real resets.
  const values=[39,38.9,39,31,30.7,31,58.4,58,58.4,22.2,22,22.2,39,38.5,39,39,38.9,39];
  const lab=vendorModel(values.map((v,i)=>historyPoint(values.length-i,v)));
  expect(lab.steps.filter((s:{observed?:boolean})=>s.observed)).toHaveLength(2);
  expect(lab.st.burn.value).toBe('2.8%/h'); // (27.4 + 16.8) / 16 usable hours
  const flat=vendorModel([historyPoint(2,39),historyPoint(1,38.9)]);
  expect(flat.st.burn.value).toBe('0%/h');
});

test('unknown vendor stats explain absent, short, sparse, failed and stale readings', () => {
  const cases:[unknown[],Record<string,unknown>,string][]=[
    [[],{},'no readings in the last 24 h'],
    [[historyPoint(0.1,38)],{},'only 6 min of readings (needs 15)'],
    // Four hours with no reading, then only the current one: the gap and what the pace still needs (dashboard v3 B).
    [[historyPoint(4,38)],{},`back at ${hm(now+15*60_000)}`], // just after a gap: when the pace returns (the chart's band names the gap)
    [[],{history:{error:'unavailable'}},'pace readings did not load'],
    [[],{stale:true,stale_reason:'Reading is stale'},'Reading is stale'],
    [[],{pct:null},'no current percentage reading'],
  ];
  for(const [rows,extra,reason] of cases) {
    const lab=vendorModel(rows,extra);
    expect(lab.st.burn).toEqual({value:'Unknown',sub:reason});
    // After a gap Pool empty says only "Unknown": the pace cell beside it says when it is back (T-265: said once).
    expect(lab.st.poolEmpty).toEqual({value:'Unknown',sub:reason.startsWith('back at') ? null : reason});
  }
});

test('run-out beyond the next reset says None before reset', () => {
  const rows=[historyPoint(2,37),historyPoint(1,38)];
  const after=vendorModel(rows);
  expect(after.st.poolEmpty.value).toBe('None before reset');
  expect(after.st.poolEmpty.sub).toContain('after the next reset');
  expect(vendorModel(rows,{resets_at:iso(now+100*H)}).st.poolEmpty.value).not.toBe('None before reset');
  expect(vendorModel(rows,{pct:100}).st.poolEmpty.value).toBe('Empty now');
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

test('the chart replaces inferred gaps with raw edges, including a return hidden by the hourly representative', () => {
  const at = (h: number, m: number) => now - 24 * H + (h + m / 60) * H;
  const row = (h: number, m: number) => ({read_at:iso(at(h,m)),hour:iso(at(h,0)),pct:40,window:'7d',reset_at:null});
  const edge = (from: number, to: number, window = '7d') => ({
    from,to,window,from_pct:40,to_pct:40,from_reset:null,to_reset:null,
  });
  const history = [row(1,48),row(3,48),row(6,0),row(11,31),row(14,2),row(16,49),historyPoint(1,42)];
  const first = edge(at(11,31),at(14,2)), second = edge(at(14,2),at(16,32));
  const lab = vendorModel(history,{history_coverage:[edge(at(4,0),at(8,0)),first,second,edge(at(18,0),at(21,0),'5h'),
    edge(now-4*H,now+H),edge(now-H,0)]});
  expect(lab.chart.gaps).toEqual([first,second].map(({from,to}) => ({from,to})));
  expect(lab.chart.remaining.rec).toContainEqual({t:second.to,v:60});
  expect(lab.chart.remaining.rec).toContainEqual({t:at(6,0),v:60});
  expect(lab.chart.remaining.rec.some((p: {t:number}) => p.t > first.from && p.t < first.to)).toBe(false);
});

test('pace uses confirmed coverage instead of treating a sparse hourly series as an outage', () => {
  const gapStart = now - 130 * 60_000, returnAt = now - 5 * 60_000;
  const rows = [historyPoint(3, 20), historyPoint(130 / 60, 28), historyPoint(5 / 60, 38)];
  const last = {window:'7d',from:returnAt,to:0,from_pct:38,to_pct:0,from_reset:null,to_reset:null};
  const confirmed = {window:'7d',from:gapStart,to:returnAt,from_pct:28,to_pct:38,from_reset:null,to_reset:null};
  const withoutEarlier = rows.slice(1);
  const legacy = vendorModel(withoutEarlier);
  expect(legacy.st.burn.sub).toMatch(/^back at /);
  const continuous = vendorModel(withoutEarlier,{history_coverage:[last]});
  expect(continuous.chart.gaps).toEqual([]);
  expect(continuous.st.burn.value).toBe('5.1%/h');
  const interrupted = vendorModel(withoutEarlier,{history_coverage:[confirmed,last]});
  expect(interrupted.st.burn).toEqual(legacy.st.burn);
});
