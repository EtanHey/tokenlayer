import { expect, test } from 'bun:test';
import { recentDay } from '../support/recent-day';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readVendors, VENDOR_STALE_MS, vendorReading } from '../../src/usage/vendors';
import { envelope, poolWindows } from '../../src/usage/vendor-transfer';

const now = Date.parse(`${recentDay(0)}T10:00:00Z`);
const isoAt = (offset: number, clock = now) => new Date(clock + offset).toISOString();
// Synthetic T3 provider caches (~/.t3/caches/<instance>.json); shapes copied from T3 Code nightly, values invented.
const auth = { status: 'authenticated', type: 'chatgpt', label: 'ChatGPT Pro', email: 'person@example.invalid', workspaceId: 'ws-synthetic-secret' };
const codex = (instanceId = 'codex', checkedAt = isoAt(-30_000), windows: unknown[] = [
  { id: 'primary', kind: 'weekly', label: 'Weekly', usedPercent: 100, windowDurationMins: 10080, resetsAt: isoAt(2 * 86_400_000) },
  { id: 'secondary', kind: 'session', label: '5-hour', usedPercent: 12.5, windowDurationMins: 300, resetsAt: isoAt(3 * 3_600_000) },
]) => ({ driver: 'codex', instanceId, enabled: true, auth, models: [{ slug: 'gpt-x' }], usageLimits: { checkedAt, windows, resetCredits: { availableCount: 1, nextCreditId: 'credit-secret' } } });
const cursor = (checkedAt = isoAt(-10_000), resetsAt = isoAt(10 * 3_600_000)) => ({ driver: 'cursor', instanceId: 'cursor', enabled: true,
  auth: { status: 'authenticated', type: 'browser', email: 'person@example.invalid', token: 'sk-synthetic' },
  usageLimits: { checkedAt, windows: [
    { id: 'autoPercentUsed', kind: 'monthly', label: 'Cursor Models', usedPercent: 40, windowDurationMins: 10080, resetsAt },
    { id: 'totalPercentUsed', kind: 'monthly', label: 'Overall', usedPercent: 63.25, windowDurationMins: 10080, resetsAt },
  ] } });

test('codex reading reports the binding window with reset, observation and source', () => {
  expect(vendorReading(codex(), now)).toEqual({
    pct: 100, window: '7d', resets_at: isoAt(2 * 86_400_000), observed_at: isoAt(-30_000),
    source: 't3-cache:codex', stale: false,
    windows: [
      { id: 'primary', kind: 'weekly', window: '7d', pct: 100, resets_at: isoAt(2 * 86_400_000) },
      { id: 'secondary', kind: 'session', window: '5h', pct: 12.5, resets_at: isoAt(3 * 3_600_000) },
    ],
  });
});

test('cursor reading takes the highest window and its billing-cycle reset', () => {
  const r = vendorReading(cursor(), now);
  expect(r).toMatchObject({ pct: 63.25, window: '7d', resets_at: isoAt(10 * 3_600_000), source: 't3-cache:cursor', stale: false });
  // Windows come out in the transfer's allowlist order (T3 Code's display order), whatever order the cache lists them.
  expect(r.windows.map(w => w.id)).toEqual(['totalPercentUsed', 'autoPercentUsed']);
});

test('equal percentages bind on the later reset', () => {
  const r = vendorReading(codex('codex', undefined, [
    { id: 'primary', kind: 'session', usedPercent: 100, windowDurationMins: 300, resetsAt: isoAt(2 * 3_600_000) },
    { id: 'secondary', kind: 'weekly', usedPercent: 100, windowDurationMins: 10080, resetsAt: isoAt(26 * 3_600_000) },
  ]), now);
  expect(r).toMatchObject({ pct: 100, window: '7d', resets_at: isoAt(26 * 3_600_000) });
});

test('stale when the observation is older than the threshold or its reset has passed', () => {
  expect(vendorReading(codex('codex', new Date(now - VENDOR_STALE_MS).toISOString()), now).stale).toBe(false);
  expect(vendorReading(codex('codex', new Date(now - VENDOR_STALE_MS - 1).toISOString()), now).stale).toBe(true);
  const passed = vendorReading(codex('codex', undefined, [{ id: 'primary', kind: 'weekly', usedPercent: 100, resetsAt: isoAt(-15 * 60_000) }]), now);
  expect(passed).toMatchObject({ pct: 100, window: 'weekly', stale: true });
});

test('unavailable or malformed limits publish nulls, never guesses', () => {
  const unavailable = { driver: 'cursor', instanceId: 'cursor', usageLimits: { checkedAt: isoAt(-10_000), windows: [], unavailable: { reason: 'unsupported' } } };
  expect(vendorReading(unavailable, now)).toEqual({ pct: null, window: null, resets_at: null, observed_at: isoAt(-10_000), source: 't3-cache:cursor', stale: true, windows: [], last_error: 'usage unavailable' });
  for (const usedPercent of [-1, 101, '50', NaN, null]) {
    expect(vendorReading(codex('codex', undefined, [{ id: 'primary', kind: 'weekly', usedPercent }]), now)).toMatchObject({ pct: null, stale: true, last_error: 'usage unavailable' });
  }
  expect(vendorReading(codex('codex', 'yesterday'), now)).toMatchObject({ observed_at: null, stale: true });
  expect(vendorReading({ driver: 'codex', instanceId: '../../etc/passwd', usageLimits: {} }, now).source).toBe('t3-cache');
  expect(vendorReading(null, now)).toMatchObject({ pct: null, stale: true });
});

test('no credential, email, workspace or credit id survives into a reading', () => {
  const text = JSON.stringify([vendorReading(codex(), now), vendorReading(cursor(), now)]);
  expect(text).not.toMatch(/@|sk-|secret|workspace|credit|Bearer/i);
});

test('readVendors prefers the default instance, falls back to the freshest other one, ignores other drivers and junk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlayer-t3-caches-'));
  try {
    await writeFile(join(dir, 'codex-worker.json'), JSON.stringify(codex('codex-worker', isoAt(-1_000), [{ id: 'primary', kind: 'weekly', usedPercent: 5, windowDurationMins: 10080, resetsAt: isoAt(3 * 86_400_000) }])));
    await writeFile(join(dir, 'codex.json'), JSON.stringify(codex()));
    await writeFile(join(dir, 'grok.json'), JSON.stringify({ ...cursor(), driver: 'grok', instanceId: 'grok' }));
    await writeFile(join(dir, 'broken.json'), '{not json');
    await mkdir(join(dir, 'worktree-checkouts'));
    const v = await readVendors(dir, now);
    expect(v.codex).toMatchObject({ pct: 100, source: 't3-cache:codex', stale: false });
    expect(v.cursor).toEqual({ pct: null, window: null, resets_at: null, observed_at: null, source: 't3-cache', stale: true, windows: [], last_error: 'no T3 usage cache' });

    await rm(join(dir, 'codex.json'));
    await writeFile(join(dir, 'codex-eval.json'), JSON.stringify(codex('codex-eval', isoAt(-5 * 60_000))));
    await writeFile(join(dir, 'cursor.json'), JSON.stringify(cursor()));
    const w = await readVendors(dir, now);
    expect(w.codex).toMatchObject({ pct: 5, source: 't3-cache:codex-worker', observed_at: isoAt(-1_000) });
    expect(w.cursor).toMatchObject({ pct: 63.25, source: 't3-cache:cursor' });
  } finally { await rm(dir, { recursive: true, force: true }); }
  expect((await readVendors(join(dir, 'missing'), now)).codex.last_error).toBe('no T3 usage cache');
});

test('writer publishes vendors next to unchanged Claude keys, even during a hub outage', async () => {
  const home = await mkdtemp(join(tmpdir(), 'tokenlayer-vendors-'));
  try {
    await mkdir(join(home, '.t3/caches'), { recursive: true });
    const clock = Date.now(), fresh = isoAt(0, clock);
    const liveCodex = {...codex('codex', fresh), status:'ready', checkedAt:fresh};
    liveCodex.usageLimits.windows = liveCodex.usageLimits.windows.map(w => ({ ...w as object, resetsAt: isoAt(86_400_000, clock) }));
    await writeFile(join(home, '.t3/caches/codex.json'), JSON.stringify(liveCodex));
    await writeFile(join(home, '.t3/caches/cursor.json'), JSON.stringify(cursor(fresh, isoAt(86_400_000, clock))));
    const preload = join(home, 'offline.ts');
    await writeFile(preload, `import {readFileSync,writeFileSync} from 'node:fs';
Bun.spawn = ((argv, options) => {
  const transfer = String(argv.at(-1)).includes('vendors-m4.json');
  const exited = transfer ? options.stdin.text().then(bytes => {
    JSON.parse(readFileSync(process.env.HOME + '/.config/tokenlayer/usage.json','utf8'));
    writeFileSync(process.env.HOME + '/sent.json', bytes);
    return 1;
  }) : Promise.resolve(1);
  return {stdout:new Blob(['']).stream(),exited,kill(){}};
}) as typeof Bun.spawn;`);
    const proc = Bun.spawn([process.execPath, '--preload', preload, resolve('src/usage/main.ts')], { env: { ...process.env, HOME: home }, stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(0); expect(out).toBe(''); expect(err).toBe('Vendor transfer unavailable\n');
    const text = await readFile(join(home, '.config/tokenlayer/usage.json'), 'utf8');
    const value = JSON.parse(text);
    expect(value).toMatchObject({ generated_at: null, source: 'cliproxy-hub', stale: true, accounts: [], last_error: 'hub unavailable' });
    expect(value.vendors.codex).toMatchObject({ pct: 100, window: '7d', observed_at: fresh, source: 't3-cache:codex', stale: false });
    expect(value.vendors.cursor).toMatchObject({ pct: 63.25, source: 't3-cache:cursor', stale: false });
    expect(text).not.toMatch(/@|sk-|secret|workspace/i);
    const sentText = await readFile(join(home,'sent.json'),'utf8');
    const sent = JSON.parse(sentText);
    expect(Object.keys(sent).sort()).toEqual(['observed_at','vendors']);
    // Every allowlisted window crosses with its kind; the binding scalar stays for older receivers.
    expect(sent.vendors.codex).toEqual({account_handle:value.vendors.codex.account_handle,pct:100,window:'7d',observed_at:fresh,resets_at:isoAt(86_400_000,clock),stale:false,windows:[
      {id:'primary',kind:'weekly',window:'7d',pct:100,resets_at:isoAt(86_400_000,clock)},
      {id:'secondary',kind:'session',window:'5h',pct:12.5,resets_at:isoAt(86_400_000,clock)}]});
    expect(sentText).not.toMatch(/@|sk-|secret|workspace|accounts|"source"|"use"|label|Cursor Models|Overall/i);
  } finally { await rm(home, { recursive: true, force: true }); }
});

// Shapes copied from the M4's T3 caches (keys only); values invented.
const antigravity = (checkedAt = isoAt(-20_000)) => ({ driver: 'antigravity', instanceId: 'antigravity', enabled: true,
  auth: { status: 'authenticated', type: 'google', label: 'Google AI Pro' },
  usageLimits: { checkedAt, credentialFingerprint: 'f'.repeat(64), windows: [
    { id: '3p-5h', kind: 'session', label: 'Third-party models (5 hours)', usedPercent: 0, windowDurationMins: 300 },
    { id: 'gemini-5h', kind: 'session', label: 'Gemini models (5 hours)', usedPercent: 0.3, windowDurationMins: 300, resetsAt: isoAt(4 * 3_600_000) },
    { id: '3p-weekly', kind: 'weekly', label: 'Third-party models (weekly)', usedPercent: 100, windowDurationMins: 10080, resetsAt: isoAt(7 * 86_400_000) },
  ] } });
const kiro = { driver: 'kiro', instanceId: 'kiro', enabled: true, installed: true, version: '1.0.0', status: 'ready', checkedAt: isoAt(-15_000),
  auth: { status: 'authenticated', label: 'Builder ID', email: 'person@example.invalid' }, setup: { canAuthenticate: true, canInstall: true },
  models: [{ slug: 'claude-x' }], versionAdvisory: { status: 'current' } };

test('readVendors publishes Antigravity limits and never reads Kiro, which has no quota slot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlayer-t3-caches-'));
  try {
    await writeFile(join(dir, 'antigravity.json'), JSON.stringify(antigravity()));
    await writeFile(join(dir, 'kiro.json'), JSON.stringify(kiro));
    const v = await readVendors(dir, now);
    expect(Object.keys(v)).toEqual(['codex', 'cursor', 'antigravity']);
    expect(v.antigravity).toEqual({ pct: 100, window: '7d', resets_at: isoAt(7 * 86_400_000), observed_at: isoAt(-20_000),
      source: 't3-cache:antigravity', stale: false, windows: [
        { id: 'gemini', window: '5h', pct: 0.3, resets_at: isoAt(4 * 3_600_000) },
        { id: 'other', window: '7d', pct: 100, resets_at: isoAt(7 * 86_400_000) },
        { id: 'other', window: '5h', pct: 0, resets_at: null },
      ] });
    expect(JSON.stringify(v)).not.toMatch(/@|fingerprint|f{64}|Builder|Google AI/i);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('future observations tolerate at most one minute of clock skew', () => {
  expect(vendorReading(codex('codex', isoAt(60_000)), now).stale).toBe(false);
  expect(vendorReading(codex('codex', isoAt(60_001)), now)).toMatchObject({ pct: 100, stale: true });
});

test('Antigravity cache windows select the binding interval separately for each pool', () => {
  const cache = antigravity();
  cache.usageLimits.windows.push(
    {id:'gemini-weekly',kind:'weekly',label:'Gemini models (weekly)',usedPercent:45,
      windowDurationMins:10080,resetsAt:isoAt(3 * 86_400_000)});
  expect(vendorReading(cache,now)).toMatchObject({pct:100,windows:[
    {id:'gemini',pct:45,window:'7d',resets_at:isoAt(3 * 86_400_000)},
    {id:'gemini',window:'5h'},
    {id:'other',pct:100,window:'7d',resets_at:isoAt(7 * 86_400_000)},
    {id:'other',window:'5h'},
  ]});
});

test('Antigravity keeps an unused pool without a reset and prefers a current weekly window', () => {
  const cache = antigravity();
  cache.usageLimits.windows[1] = {...cache.usageLimits.windows[1]!, usedPercent:0, resetsAt:undefined};
  expect(vendorReading(cache,now)).toMatchObject({pct:100,stale:false,windows:[
    {id:'gemini',pct:0,window:'5h',resets_at:null},
    {id:'other',pct:100,window:'7d'},
    {id:'other',pct:0,window:'5h'},
  ]});
  cache.usageLimits.windows.push({id:'gemini-weekly',kind:'weekly',label:'Gemini models (weekly)',
    usedPercent:45,windowDurationMins:10080,resetsAt:isoAt(3 * 86_400_000)});
  expect(vendorReading(cache,now).windows[0]).toMatchObject({id:'gemini',pct:45,window:'7d'});
});

test('current Antigravity provider status reports the missing reading without guessing from model metadata', () => {
  const status = {driver:'antigravity', instanceId:'antigravity', checkedAt:isoAt(-5000),
    models:[{slug:'gemini-fixture'}], status:'ready'};
  expect(vendorReading(status,now)).toMatchObject({pct:null,resets_at:null,observed_at:null,
    stale:true,windows:[],last_error:'usage unavailable'});
});

// Owner correction: the fallback showed one window per pool because only each pool's binding window
// crossed. Each pool's other named window now follows it; older readers still take the first (binding) per pool.
test('each Antigravity pool carries both its 5-hour and weekly windows, binding first', () => {
  const cache = antigravity();
  cache.usageLimits.windows.push({id:'gemini-weekly',kind:'weekly',label:'Gemini models (weekly)',usedPercent:45,
    windowDurationMins:10080,resetsAt:isoAt(3 * 86_400_000)});
  const r = vendorReading(cache, now);
  expect(r.windows).toEqual([
    {id:'gemini',pct:45,window:'7d',resets_at:isoAt(3 * 86_400_000)},
    {id:'gemini',pct:0.3,window:'5h',resets_at:isoAt(4 * 3_600_000)},
    {id:'other',pct:100,window:'7d',resets_at:isoAt(7 * 86_400_000)},
    {id:'other',pct:0,window:'5h',resets_at:null},
  ]);
  const sent: unknown[] = envelope({antigravity:r}, now).vendors.antigravity.windows ?? [];
  expect(sent).toEqual(r.windows as unknown[]);
  // An older receiver's rule (first window of each pool) still sees the binding meters it saw before.
  expect(poolWindows(sent as {id:unknown}[]) as unknown[]).toEqual([r.windows[0], r.windows[2]]);
});
