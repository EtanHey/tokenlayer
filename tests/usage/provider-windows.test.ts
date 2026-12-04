// Cut B: every limit a provider reports crosses from the M4's T3 caches to the M1's /api/vendors, the tools fallback and
// /api/usage, under its own label; Kiro has no quota reading any more; Cursor is shown as Grok Build. Synthetic fixtures
// shaped like T3 Code's own caches (codexUsageLimits.ts, provider-cursor usageLimits.ts), no live data.
import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recentDay } from '../support/recent-day';
import { readVendors } from '../../src/usage/vendors';
import { envelope, VENDOR_IDS } from '../../src/usage/vendor-transfer';
import { readVendorSnapshot } from '../../src/dashboard/vendors';
import { toolRows } from '../../src/dashboard/tools';
import { usageSummary } from '../../src/dashboard/usage-api';
import { createHandler } from '../../src/dashboard/server';
import { fakeHub } from '../fable/fixtures';

const now = Date.parse(`${recentDay(0)}T10:00:00Z`);
const at = (delta = 0) => new Date(now + delta).toISOString();
const H = 3_600_000, D = 24 * H;
const PRIVATE = 'SYNTHETIC_PRIVATE_VALUE';

// Codex: a paid plan's 5-hour and weekly windows, the second genuinely at 0%, plus a monthly credit limit.
const codexCache = {driver:'codex', instanceId:'codex', enabled:true, auth:{email:PRIVATE}, usageLimits:{checkedAt:at(-30_000), windows:[
  {id:'primary', kind:'session', label:'Session', usedPercent:41, resetsAt:at(2 * H), windowDurationMins:300},
  {id:'secondary', kind:'weekly', label:'Weekly', usedPercent:0, resetsAt:at(5 * D), windowDurationMins:10080},
  {id:'individual', kind:'monthly', label:'Monthly credit limit', usedPercent:12, resetsAt:at(20 * D)},
  {id:'gpt-6-sol-only', kind:'other', label:PRIVATE, usedPercent:90, modelIds:[PRIVATE]},
]}};
// Grok Build (driver `cursor`): three billing-cycle meters, all monthly.
const cursorCache = {driver:'cursor', instanceId:'cursor', enabled:true, usageLimits:{checkedAt:at(-30_000), windows:[
  {id:'totalPercentUsed', kind:'monthly', label:'Overall', usedPercent:23, resetsAt:at(11 * D), windowDurationMins:43200},
  {id:'autoPercentUsed', kind:'monthly', label:'Cursor Models', usedPercent:9, resetsAt:at(11 * D), windowDurationMins:43200},
  {id:'apiPercentUsed', kind:'monthly', label:'Other Models', usedPercent:0, resetsAt:at(11 * D), windowDurationMins:43200},
]}};
const kiroCache = {driver:'kiro', instanceId:'kiro', enabled:true, status:'ready', checkedAt:at(-15_000)};

async function m4Vendors() {
  const dir = await mkdtemp(join(tmpdir(), 'tl-windows-'));
  try {
    await writeFile(join(dir, 'codex.json'), JSON.stringify(codexCache));
    await writeFile(join(dir, 'cursor.json'), JSON.stringify(cursorCache));
    await writeFile(join(dir, 'kiro.json'), JSON.stringify(kiroCache));
    return await readVendors(dir, now);
  } finally { await rm(dir, {recursive:true, force:true}); }
}
const snapshot = async (vendors: unknown, sentAt = now) =>
  readVendorSnapshot(async () => ({text:JSON.stringify(envelope(vendors, sentAt)), mtimeMs:sentAt}), now);

test('Kiro is no longer a quota provider: no slot, no reading, no transfer key', async () => {
  expect([...VENDOR_IDS]).toEqual(['codex', 'cursor', 'antigravity']);
  const v = await m4Vendors();
  expect(Object.keys(v)).toEqual(['codex', 'cursor', 'antigravity']);
  expect(Object.keys(envelope(v, now).vendors)).toEqual(['codex', 'cursor', 'antigravity']);
});

test('the M4 selection keeps each reported window with its kind; the transfer allowlists ids and drops model-scoped limits', async () => {
  const v = await m4Vendors();
  const sent = envelope(v, now).vendors;
  expect(sent.codex.windows).toEqual([
    {id:'primary', kind:'session', window:'5h', pct:41, resets_at:at(2 * H)},
    {id:'secondary', kind:'weekly', window:'7d', pct:0, resets_at:at(5 * D)},
    {id:'individual', kind:'monthly', window:'monthly', pct:12, resets_at:at(20 * D)},
  ]);
  expect(sent.cursor.windows!.map((w: any) => [w.id, w.kind, w.window, w.pct])).toEqual([
    ['totalPercentUsed', 'monthly', '30d', 23], ['autoPercentUsed', 'monthly', '30d', 9], ['apiPercentUsed', 'monthly', '30d', 0]]);
  // The binding scalar stays for older receivers: Codex's tightest window, Grok Build's overall.
  expect(sent.codex).toMatchObject({pct:41, window:'5h', resets_at:at(2 * H), stale:false});
  expect(sent.cursor).toMatchObject({pct:23, window:'30d'});
  expect(JSON.stringify(sent)).not.toContain(PRIVATE);
  expect(JSON.stringify(sent)).not.toContain('gpt-6-sol-only');
});

test('the transfer refuses unknown ids, kinds, duplicates and out-of-range numbers', () => {
  const windows = [
    {id:'primary', kind:'session', window:'5h', pct:30, resets_at:at(H)},
    {id:'primary', kind:'session', window:'5h', pct:99, resets_at:at(H)},
    {id:'secondary', kind:PRIVATE, window:'7d', pct:5, resets_at:at(D)},
    {id:'individual', kind:'monthly', window:'monthly', pct:101, resets_at:at(D)},
    {id:PRIVATE, kind:'weekly', window:'7d', pct:5, resets_at:at(D)},
    {id:'totalPercentUsed', kind:'monthly', window:'30d', pct:5, resets_at:at(D)},
  ];
  const sent = envelope({codex:{pct:30, window:'5h', resets_at:at(H), observed_at:at(), stale:false, windows}}, now).vendors.codex;
  expect(sent.windows).toEqual([
    {id:'primary', kind:'session', window:'5h', pct:30, resets_at:at(H)},
    {id:'secondary', kind:null, window:'7d', pct:5, resets_at:at(D)},
  ]);
  expect(JSON.stringify(sent)).not.toContain(PRIVATE);
});

test('an old single-window snapshot (and its kiro key) still reads, with no invented windows', async () => {
  const old = {codex:{pct:36, window:'7d', resets_at:at(2 * D), observed_at:at(), stale:false},
    cursor:{pct:12, window:'30d', resets_at:at(9 * D), observed_at:at(), stale:false},
    kiro:{pct:null, window:null, resets_at:null, observed_at:null, stale:true}};
  const raw = {observed_at:at(), vendors:old};
  const result = await readVendorSnapshot(async () => ({text:JSON.stringify(raw), mtimeMs:now}), now);
  if ('error' in result) throw Error(result.error);
  expect(Object.keys(result.vendors)).toEqual(['codex', 'cursor', 'antigravity']);
  expect(result.vendors.codex).toMatchObject({name:'Codex', pct:36, window:'7d', stale:false});
  expect(result.vendors.codex).not.toHaveProperty('windows');
  expect(result.vendors.cursor).toMatchObject({name:'Grok Build', pct:12, window:'30d', stale:false});
});

test('/api/vendors carries every window under Grok Build and rebinds past a window that has reset', async () => {
  const v = await m4Vendors();
  // The 5-hour window reset a minute ago; the weekly and monthly ones still hold.
  v.codex = {...v.codex, windows:v.codex.windows.map(w => w.id === 'primary' ? {...w, resets_at:at(-60_000)} : w), resets_at:at(-60_000)};
  const h = createHandler({logins:['owner'], origin:'https://dash.test', secret:'fixture', hub:fakeHub() as never,
    path:'/nonexistent-vendor-test/state.json', ch:{queryJSON:async () => {throw Error('must not query');}},
    vendors:async () => snapshot(v)});
  const body = await (await h(new Request('https://dash.test/api/vendors', {headers:{'Tailscale-User-Login':'owner'}}))).json();
  expect(Object.keys(body.vendors)).toEqual(['codex', 'cursor', 'antigravity']);
  expect(body.vendors.cursor.name).toBe('Grok Build');
  expect(body.vendors.cursor.windows).toHaveLength(3);
  expect(body.vendors.codex).toMatchObject({pct:12, window:'monthly', kind:'monthly', stale:false, stale_reason:null});
  expect(body.vendors.codex.windows.map((w: any) => w.id)).toEqual(['primary', 'secondary', 'individual']);
  expect(JSON.stringify(body)).not.toMatch(/kiro|Cursor/);
});

test('the tools fallback names Grok Build, keeps every window and has no Kiro row', async () => {
  const v = await m4Vendors();
  const rows = toolRows({m4:{state:'fresh', fetched_at:now, usage:{generated_at:at(), vendors:{...v, kiro:{pct:null, window:null}}}},
    claude:[], claudeUse:null, now});
  expect(rows.map(r => r.name)).toEqual(['Codex', 'Grok Build', 'Antigravity']);
  const codex = rows.find(r => r.tool === 'codex')!;
  expect(codex).toMatchObject({pct:41, window:'5h', mark:'OK'});
  expect(codex.windows!.map(w => [w.id, w.pct])).toEqual([['primary', 41], ['secondary', 0], ['individual', 12]]);
  expect(rows.find(r => r.tool === 'cursor')!.windows).toHaveLength(3);
});

test('/api/usage keeps schema 1 and its four fixed ids; Kiro is retired, the others name themselves and carry windows', async () => {
  const s = await snapshot(await m4Vendors());
  if ('error' in s) throw Error(s.error);
  const u = usageSummary({now, accounts:null, burn:null, resets:() => undefined, routing:null, vendors:s.vendors, hand:null});
  expect(u.schema).toBe(1);
  expect(u.labs.map(l => l.id)).toEqual(['codex', 'cursor', 'antigravity', 'kiro']);
  expect(u.labs.map(l => l.name)).toEqual(['Codex', 'Grok Build', 'Antigravity', 'Kiro']);
  expect(u.labs[3]).toEqual({id:'kiro', name:'Kiro', used_pct:null, resets_at:null, read_at:null, stale:true, source:null, pools:[], retired:true});
  expect(u.labs[0]).toMatchObject({used_pct:41, source:'live'});
  expect((u.labs[0] as any).windows).toEqual([
    {id:'primary', kind:'session', window:'5h', used_pct:41, resets_at:at(2 * H)},
    {id:'secondary', kind:'weekly', window:'7d', used_pct:0, resets_at:at(5 * D)},
    {id:'individual', kind:'monthly', window:'monthly', used_pct:12, resets_at:at(20 * D)},
  ]);
});
