import { expect, test } from 'bun:test';
import { recentDay } from '../support/recent-day';
import { publish, send, envelope } from '../../src/usage/vendor-transfer';
import { readVendorSnapshot } from '../../src/dashboard/vendors';
import { toolRows } from '../../src/dashboard/tools';
const now = Date.parse(`${recentDay(0)}T10:00:00Z`);
const at = (delta = 0) => new Date(now + delta).toISOString();
const reading = { pct: 42, window: '7d', resets_at: at(3600000), observed_at: at(), stale: false };
const input = { accounts: [{email: 'fixture@example.invalid'}], vendors: {codex: reading} };
const load = (value: unknown, mtimeMs = now) => async () => ({text: JSON.stringify(value), mtimeMs});

test('ssh stdin contains only the redacted envelope; fixed atomic 600 receiver command', async () => {
  let bytes = '';
  await send(input.vendors, now, async (argv, stdin) => {
    expect(argv.slice(0, 7)).toEqual(['/usr/bin/ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'm1', argv[6]!]);
    expect(argv[6]).toContain('mktemp');
    expect(argv[6]).toContain('chmod 600');
    expect(argv[6]).toContain('mv -f');
    bytes = stdin;
  });
  expect(JSON.parse(bytes)).toEqual(envelope(input.vendors, now));
  expect(Object.keys(JSON.parse(bytes)).sort()).toEqual(['observed_at', 'vendors']);
  expect(bytes).not.toContain('accounts');
});

test('allowlist removes private strings even from valid vendor fields and nested windows', () => {
  const privateText = ['fixture@example.invalid', '/workspace/private/cache', 'SYNTHETIC_TOKEN_ONLY'];
  const vendor = {...reading, source: privateText[0], note: privateText[1], last_error: privateText[2],
    window: privateText[2], observed_at: privateText[0], resets_at: privateText[1],
    windows: [{...reading, id: privateText[2], window: privateText[0]}], use: {token: privateText[2]}};
  const bytes = JSON.stringify(envelope({codex:vendor, [privateText[0]!]: vendor}, now));
  for (const text of privateText) expect(bytes).not.toContain(text!);
  expect(Object.keys(JSON.parse(bytes).vendors)).toEqual(['codex', 'cursor', 'antigravity']);
  expect(JSON.parse(bytes).vendors.codex).not.toHaveProperty('windows'); // its one window had an id off the allowlist
});

test('local save finishes before ssh; ssh failure logs one generic line and does not fail save', async () => {
  const calls: string[] = [];
  await publish(input, async () => {calls.push('save');}, async () => {
    calls.push('ssh'); throw Error('private detail\nextra');
  }, msg => calls.push(msg), now);
  expect(calls).toEqual(['save', 'ssh', 'Vendor transfer unavailable']);
});

test('failed local write never sends', async () => {
  let sent = false;
  await expect(publish(input, async () => {throw Error('write');}, async () => {sent = true;})).rejects.toThrow('write');
  expect(sent).toBe(false);
});

test('fresh snapshot returns three names, numbers, timestamps, file age and thresholds', async () => {
  const result = await readVendorSnapshot(load(envelope(input.vendors, now), now - 60000), now);
  if ('error' in result) throw Error(result.error);
  expect(result.file_age_s).toBe(60);
  expect(result.limits).toEqual({reading_stale_s:600, file_stale_s:600, future_tolerance_s:60});
  expect(result.vendors.codex).toMatchObject({name:'Codex', ...reading, stale_reason:null});
  expect(result.vendors.cursor).toMatchObject({name:'Grok Build', pct:null, stale:true, stale_reason:'No usage reading available'});
  expect(result.vendors).not.toHaveProperty('kiro');
});

test('old readings have plain words; missing/corrupt file returns sanitized error', async () => {
  const old = {...reading, observed_at:at(-3*3600000)};
  const result = await readVendorSnapshot(load(envelope({codex:old}, now)), now);
  if ('error' in result) throw Error(result.error);
  expect(result.vendors.codex.stale_reason).toBe('No reading for 3 h (limit 10 min)');
  for (const reader of [async () => {throw Error('/workspace/private');}, async () => ({text:'{bad',mtimeMs:now}), load({vendors:{}})]) {
    expect(await readVendorSnapshot(reader, now)).toEqual({error:'Vendor snapshot unavailable'});
  }
});

for (const [label, vendor, envelopeAt, mtime, reason] of [
  ['reset', {...reading,resets_at:at(-1)}, now, now, 'No reading since reset'],
  ['source', {...reading,stale:true}, now, now, 'Source marked this reading stale'],
  ['future', {...reading,observed_at:at(120000)}, now, now, 'Reading time is in the future'],
  ['transport', reading, now-7200000, now, 'No transfer for 2 h (limit 10 min)'],
  ['file', reading, now, now-7200000, 'File unchanged for 2 h (limit 10 min)'],
] as const) test(label+' staleness', async () => {
  const result = await readVendorSnapshot(load(envelope({codex:vendor}, envelopeAt),mtime),now);
  if ('error' in result) throw Error(result.error);
  expect(result.vendors.codex.stale).toBe(true);
  expect(result.vendors.codex.stale_reason).toBe(reason);
});

test('only two fixed Antigravity pool IDs and normalized quota fields cross the transfer', async () => {
  const reset = at(3600000);
  const windows = [
    {id:'gemini', pct:0, resets_at:null, window:'5h', note:'SYNTHETIC_PRIVATE'},
    {id:'other', pct:46, resets_at:reset, window:'7d'},
    {id:'gemini', pct:70, resets_at:reset},
    {id:'SYNTHETIC_PRIVATE', pct:50, resets_at:reset},
  ];
  const value = envelope({antigravity:{...reading,windows}, codex:{...reading,windows}},now);
  const expected = [{id:'gemini',pct:0,resets_at:null,window:'5h'}, {id:'other',pct:46,resets_at:reset,window:'7d'}];
  expect(value.vendors.antigravity).toMatchObject({windows:expected});
  expect(value.vendors.codex).not.toHaveProperty('windows');
  expect(JSON.stringify(value)).not.toContain('SYNTHETIC_PRIVATE');
  const decoded = await readVendorSnapshot(load(value),now);
  expect(decoded).toMatchObject({vendors:{antigravity:{windows:expected}}});
  expect(envelope({antigravity:{windows:[
    {id:'gemini',pct:101,resets_at:reset},
    {id:'other',pct:50,resets_at:'SYNTHETIC_PRIVATE'},
  ]}},now).vendors.antigravity).not.toHaveProperty('windows');
});

test('snapshot and tools fallback keep the surviving Antigravity pool current after its sibling resets', async () => {
  const windows = [
    {id:'gemini',pct:100,resets_at:at(-1),window:'5h'},
    {id:'other',pct:20,resets_at:at(3600000),window:'7d'},
  ];
  const antigravity = {...reading,pct:100,resets_at:at(-1),window:'5h',windows};
  const value = envelope({antigravity},now);
  const decoded = await readVendorSnapshot(load(value),now);
  expect(decoded).toMatchObject({vendors:{antigravity:{pct:20,stale:false,resets_at:at(3600000),windows}}});
  const rows = toolRows({m4:{state:'fresh',fetched_at:now,usage:{generated_at:at(),vendors:{antigravity}}},
    claude:[],claudeUse:null,now});
  expect(rows.find(r => r.tool === 'antigravity')).toMatchObject({pct:20,mark:'OK',resets_at:at(3600000),windows});
});

test('current unused Antigravity pool survives an expired sibling and retains a null reset through the tools fallback', async () => {
  const windows = [
    {id:'gemini',pct:0,resets_at:null,window:'5h'},
    {id:'other',pct:100,resets_at:at(-1),window:'7d'},
  ];
  const antigravity = {...reading,pct:100,resets_at:at(-1),window:'7d',windows};
  const value = envelope({antigravity},now);
  // Legacy receivers can still read the unchanged top-level fields when the new M4 publishes a binding.
  const current = envelope({antigravity:{...antigravity,pct:0,resets_at:null,window:'5h'}},now);
  expect(current.vendors.antigravity).toMatchObject({pct:0,resets_at:null,window:'5h',stale:false});
  const decoded = await readVendorSnapshot(load(value),now);
  expect(decoded).toMatchObject({vendors:{antigravity:{pct:0,stale:false,resets_at:null,windows}}});
  const rows = toolRows({m4:{state:'fresh',fetched_at:now,usage:{generated_at:at(),vendors:{antigravity}}},
    claude:[],claudeUse:null,now});
  expect(rows.find(r => r.tool === 'antigravity')).toMatchObject({pct:0,mark:'OK',resets_at:null,windows});
});

test('reveal source class is fixed, default-only, and carries no account or cache identifiers', () => {
  const rows = envelope({codex:{source:'t3-cache:codex',source_generation:{mtime_ms:1,ctime_ms:1,ino:1},email:'generated@example.invalid',auth:{email:'generated@example.invalid'}},
    cursor:{source:'t3-cache:custom-user'}}).vendors;
  expect(rows.codex.quota_source).toBe('m4-t3-default');
  expect(envelope(rows).vendors.codex.quota_source).toBe('m4-t3-default');
  expect(rows.cursor.quota_source).toBeUndefined();
  expect(JSON.stringify(rows)).not.toContain('generated');
  expect(JSON.stringify(rows)).not.toContain('custom-user');
});

test('reveal generation rejects missing, nonnumeric or nonfinite metadata; no extra private fields survive',()=>{
  for(const source_generation of [null,{},'private-generation',{mtime_ms:1,ctime_ms:1,ino:'private'}, {mtime_ms:Infinity,ctime_ms:1,ino:1}])
    expect(envelope({codex:{source:'t3-cache:codex',source_generation}}).vendors.codex.quota_source).toBeUndefined();
  const row=envelope({codex:{source:'t3-cache:codex',source_generation:{mtime_ms:1,ctime_ms:2,ino:3,email:'generated@example.invalid'}}}).vendors.codex;
  expect(row.source_generation).toEqual({mtime_ms:1,ctime_ms:2,ino:3});
  expect(JSON.stringify(row)).not.toContain('@');
});
