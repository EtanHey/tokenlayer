import { expect, test } from 'bun:test';
import { recentDay } from '../support/recent-day';
import { publishUsage, sendVendors, vendorEnvelope } from '../../src/usage/vendor-transfer';
import { readVendorSnapshot } from '../../src/dashboard/vendors';
const now = Date.parse(`${recentDay(0)}T10:00:00Z`);
const at = (delta = 0) => new Date(now + delta).toISOString();
const reading = { pct: 42, window: '7d', resets_at: at(3600000), observed_at: at(), stale: false };
const input = { accounts: [{email: 'fixture@example.invalid'}], vendors: {codex: reading} };
const load = (value: unknown, mtimeMs = now) => async () => ({text: JSON.stringify(value), mtimeMs});

test('ssh stdin contains only the redacted envelope; fixed atomic 600 receiver command', async () => {
  let bytes = '';
  await sendVendors(input.vendors, now, async (argv, stdin) => {
    expect(argv.slice(0, 7)).toEqual(['/usr/bin/ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'm1', argv[6]!]);
    expect(argv[6]).toContain('mktemp');
    expect(argv[6]).toContain('chmod 600');
    expect(argv[6]).toContain('mv -f');
    bytes = stdin;
  });
  expect(JSON.parse(bytes)).toEqual(vendorEnvelope(input.vendors, now));
  expect(Object.keys(JSON.parse(bytes)).sort()).toEqual(['observed_at', 'vendors']);
  expect(bytes).not.toContain('accounts');
});

test('allowlist removes private strings even from valid vendor fields and nested windows', () => {
  const privateText = ['fixture@example.invalid', '/workspace/private/cache', 'SYNTHETIC_TOKEN_ONLY'];
  const vendor = {...reading, source: privateText[0], note: privateText[1], last_error: privateText[2],
    window: privateText[2], observed_at: privateText[0], resets_at: privateText[1],
    windows: [{...reading, id: privateText[2], window: privateText[0]}], use: {token: privateText[2]}};
  const bytes = JSON.stringify(vendorEnvelope({codex:vendor, [privateText[0]!]: vendor}, now));
  for (const text of privateText) expect(bytes).not.toContain(text!);
  expect(Object.keys(JSON.parse(bytes).vendors)).toEqual(['codex', 'cursor', 'antigravity', 'kiro']);
});

test('local save finishes before ssh; ssh failure logs one generic line and does not fail save', async () => {
  const calls: string[] = [];
  await publishUsage(input, async () => {calls.push('save');}, async () => {
    calls.push('ssh'); throw Error('private detail\nextra');
  }, msg => calls.push(msg), now);
  expect(calls).toEqual(['save', 'ssh', 'Vendor transfer unavailable']);
});

test('failed local write never sends', async () => {
  let sent = false;
  await expect(publishUsage(input, async () => {throw Error('write');}, async () => {sent = true;})).rejects.toThrow('write');
  expect(sent).toBe(false);
});

test('fresh snapshot returns four names, numbers, timestamps, file age and thresholds', async () => {
  const result = await readVendorSnapshot(load(vendorEnvelope(input.vendors, now), now - 60000), now);
  if ('error' in result) throw Error(result.error);
  expect(result.file_age_s).toBe(60);
  expect(result.limits).toEqual({reading_stale_s:600, file_stale_s:600, future_tolerance_s:60});
  expect(result.vendors.codex).toMatchObject({name:'Codex', ...reading, stale_reason:null});
  expect(result.vendors.kiro).toMatchObject({name:'Kiro', pct:null, stale:true, stale_reason:'No usage reading available'});
});

test('old readings have plain words; missing/corrupt file returns sanitized error', async () => {
  const old = {...reading, observed_at:at(-3*3600000)};
  const result = await readVendorSnapshot(load(vendorEnvelope({codex:old}, now)), now);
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
  const result = await readVendorSnapshot(load(vendorEnvelope({codex:vendor}, envelopeAt),mtime),now);
  if ('error' in result) throw Error(result.error);
  expect(result.vendors.codex.stale).toBe(true);
  expect(result.vendors.codex.stale_reason).toBe(reason);
});
