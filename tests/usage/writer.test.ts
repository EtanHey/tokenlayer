import { recentDay } from "../support/recent-day";
import { expect, test } from 'bun:test';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { snapshot, staleSnapshot } from '../../src/usage/snapshot';

const previous = () => snapshot({ files: [{ id: 'synthetic', provider: 'claude', account_type: 'oauth' }] }, Date.parse(`${recentDay(1)}T09:00:00Z`));

test('fresh writer processes share counts for five minutes and retry a failed count after an hour', async () => {
  const home = await mkdtemp(join(tmpdir(), 'counted-use-'));
  const dir = join(home, '.config/tokenlayer'), target = join(dir, 'usage.json');
  const preload = join(home, 'clock.ts');
  const calls: number[] = [];
  const start = Date.parse(previous().generated_at);
  async function run(minute: number, fail = false) {
    const now = start + minute * 60000 + (minute % 2 ? 0 : 5000);
    const proc = Bun.spawn([process.execPath, '--preload', preload, resolve('src/usage/main.ts')], {
      env: { ...process.env, HOME: home, NOW: String(now), FAIL_STORE: String(fail) }, stdout: 'pipe', stderr: 'pipe',
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(await new Response(proc.stderr).text()).toBe('');
    for (const line of out.trim().split('\n').filter(Boolean)) {
      expect(line).toBe('query');
      calls.push(minute);
    }
    const file = JSON.parse(await readFile(target, 'utf8'));
    expect(file.generated_at).toBe(new Date(now).toISOString());
    return file.vendors;
  }
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'ship.env'), 'CLICKHOUSE_URL=http://store.invalid');
    // SQL counts every daily request in the week too. Omitting r7 would seed a corrupt cache on each tick.
    await writeFile(preload, `
      Date.now = () => Number(process.env.NOW);
      Bun.spawn = () => ({ stdout: new Blob(['{"files":[]}']).stream(), exited: Promise.resolve(0) });
      globalThis.fetch = async () => {
        console.log('query');
        return process.env.FAIL_STORE === 'true' ? new Response('', {status: 503})
          : Response.json({data: [{v:'codex', s1:1, s7:1, r1:3, r7:3}, {v:'antigravity', s7:4}]});
      };
    `);
    const runs = [];
    for (let i = 0; i < 30; i++) runs.push(await run(i));
    expect(calls).toEqual([0, 5, 10, 15, 20, 25]);
    for (const [i, vendors] of runs.entries()) {
      for (const id of ['codex', 'antigravity']) expect(vendors[id].use).toEqual(runs[i - i % 5][id].use);
      expect(vendors.cursor.use).toBeUndefined();
    }
    const good = await run(30);
    const bad = [
      '{', '{}', JSON.stringify({ vendors: { codex: good.codex } }),
      ...[new Date(start + 3600000).toISOString(), 'bad'].map(observed_at =>
        JSON.stringify({ vendors: { codex: { use: { ...good.codex.use, observed_at } },
          antigravity: { use: { ...good.antigravity.use, observed_at } } } })),
      ...[{ observed_at: new Date(start + 30 * 60000).toISOString() },
        ...['sessions', 'requests', 'input_tokens', 'output_tokens'].map(key => ({
          '24h': { ...good.antigravity.use['24h'], [key]: good.antigravity.use['7d'][key] + 1 },
        })),
        { source: 'other' }, { '7d': {} }, { '24h': { ...good.antigravity.use['24h'], requests: '3' } },
        { last_error: 'gap' }, { '24h': {} }, { extra: 'private' }].map(patch =>
        JSON.stringify({ vendors: { ...good, antigravity: { use: { ...good.antigravity.use, ...patch } } } })),
    ];
    for (const seed of bad) {
      await writeFile(target, seed);
      const before = calls.length;
      const vendors = await run(31);
      expect(calls.length).toBe(before + 1);
      expect(vendors.codex.use.observed_at).toBe(vendors.antigravity.use.observed_at);
    }
    const before = calls.length;
    const failed = await run(37, true);
    const next = await run(38, true);
    expect(calls.slice(before)).toEqual([37]);
    const failed_at = new Date(start + 37 * 60000).toISOString();
    const error = { observed_at: null, source: 'clickhouse:session_events', last_error: 'store unavailable', failed_at };
    for (const vendors of [failed, next, await run(96)]) {
      expect(vendors.codex.use).toEqual(error);
      expect(vendors.antigravity.use).toEqual(error);
    }
    const recovered = await run(97);
    expect(recovered.codex.use['24h'].requests).toBe(3);
    expect((await run(101)).codex.use).toEqual(recovered.codex.use);
    await run(102);
    expect(calls.slice(before)).toEqual([37, 97, 102]);

    const retryStart = calls.length;
    await run(107, true);
    const retry = await run(167, true);
    const renewed = { ...error, failed_at: new Date(start + 167 * 60000).toISOString() };
    for (const vendors of [retry, await run(168), await run(226)]) {
      expect(vendors.codex.use).toEqual(renewed);
      expect(vendors.antigravity.use).toEqual(renewed);
    }
    expect(calls.slice(retryStart)).toEqual([107, 167]);
    expect((await run(227)).codex.use['24h'].requests).toBe(3);
    expect(calls.slice(retryStart)).toEqual([107, 167, 227]);

    // At minute 103 the hour tick is ten seconds early.
    const seed = (codex: object, antigravity = codex) =>
      writeFile(target, JSON.stringify({ vendors: { codex: { use: codex }, antigravity: { use: antigravity } } }));
    await seed({ ...error, failed_at: new Date(start + 43 * 60000 + 10000).toISOString() });
    await run(103);
    expect(calls.at(-1)).toBe(103);
    const recent = { ...error, failed_at: new Date(start + 102 * 60000).toISOString() };
    for (const patch of [{ failed_at: undefined }, { failed_at }, { last_error: 'other' },
      { source: 'other' }, { observed_at: failed_at }, { extra: 'private' }]) {
      await seed(recent, { ...recent, ...patch });
      expect((await run(103)).codex.use['24h'].requests).toBe(3);
    }
    for (const time of ['bad', new Date(start + 104 * 60000).toISOString()]) {
      await seed({ ...error, failed_at: time });
      expect((await run(103)).codex.use['24h'].requests).toBe(3);
    }
  } finally { await rm(home, { recursive: true, force: true }); }
}, 30_000);

test('real writer rejects corrupted private prior state during SSH outage', async () => {
  const home = await mkdtemp(join(tmpdir(), 'tokenlayer-writer-'));
  try {
    const dir = join(home, '.config/tokenlayer');
    await mkdir(dir, { recursive: true });
    const target = join(dir, 'usage.json');
    const seed = previous();
    seed.accounts[0]!.label = 'opaque-synthetic-sentinel';
    await writeFile(target, JSON.stringify({ ...seed, debug: 'opaque-synthetic-sentinel', accounts: seed.accounts.map(a => ({ ...a, detail: 'opaque-synthetic-sentinel' })) }));
    await chmod(target, 0o600);
    const preload = join(home, 'offline.ts');
    await writeFile(preload, "Bun.spawn = (() => ({ stdout: new Blob(['']).stream(), exited: Promise.resolve(1), kill() {} })) as typeof Bun.spawn;\n");
    const proc = Bun.spawn([process.execPath, '--preload', preload, resolve('src/usage/main.ts')], { env: { ...process.env, HOME: home }, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(0);
    expect(stdout).toBe('');
    expect(stderr).toBe('Vendor transfer unavailable\n');
    // No ship.env under this HOME: counted use says so instead of reaching for a default store.
    const off = { observed_at: null, source: 'clickhouse:session_events', last_error: 'store unavailable' };
    const none = { pct: null, window: null, resets_at: null, observed_at: null, source: 't3-cache', stale: true, windows: [], last_error: 'no T3 usage cache' };
    expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ generated_at: null, source: 'cliproxy-hub', stale: true, accounts: [], last_error: 'hub unavailable', vendors: { codex: { ...none, use: off }, cursor: none, antigravity: { ...none, use: off } } });
    expect((await stat(target)).mode & 0o777).toBe(0o644);
    expect((await readdir(dir)).sort()).toEqual(['codex-limits.json','usage.json']);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('stale projection drops unknown fields at every depth', () => {
  const seed = previous();
  const input = { ...seed, debug: 'opaque', accounts: seed.accounts.map(a => ({ ...a, detail: 'opaque', five_hour: { ...a.five_hour, debug: 'opaque' } })) };
  expect(staleSnapshot(input)).toEqual({ ...seed, accounts:seed.accounts.map(a => ({...a, active:false, status:'stale', last_status:a.status, stale:true, observation_age_s:null})), stale: true, last_error: 'hub unavailable' });
});

test('stale projection rejects invalid published field types', () => {
  const seed = previous();
  const account = seed.accounts[0]!;
  for (const patch of [{ label: 'opaque' }, { active: 1 }, { disabled: null }, { priority: Infinity }, { status: 'opaque' }, { five_hour: { used_pct: 101, resets_at: null } }, { weekly: { used_pct: null, resets_at: 'tomorrow' } }]) {
    expect(() => staleSnapshot({ ...seed, accounts: [{ ...account, ...patch }] })).toThrow();
  }
  for (const patch of [{ generated_at: 'tomorrow' }, { source: 'other' }, { stale: 'false' }, { last_error: 'opaque' }]) {
    expect(() => staleSnapshot({ ...seed, ...patch })).toThrow();
  }
});

test('fresh snapshot survives an unwritable history target', async () => {
  const home = await mkdtemp(join(tmpdir(), 'tokenlayer-history-'));
  try {
    const dir = join(home, '.config/tokenlayer');
    await mkdir(join(dir, 'usage-history.jsonl'), { recursive: true });
    const preload = join(home, 'hub.ts');
    await writeFile(preload, `Bun.spawn = (() => ({ stdout: new Blob([${JSON.stringify(JSON.stringify({files:[{id:'synthetic',provider:'claude',account_type:'oauth'}]}))}]).stream(), exited: Promise.resolve(0), kill() {} })) as typeof Bun.spawn;`);
    const proc = Bun.spawn([process.execPath, '--preload', preload, resolve('src/usage/main.ts')], {
      env: { ...process.env, HOME: home }, stdout: 'pipe', stderr: 'pipe',
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(0); expect(out + err).toBe('');
    const value = JSON.parse(await readFile(join(dir, 'usage.json'), 'utf8'));
    expect(value.stale).toBe(false); expect(value.accounts).toHaveLength(1);
    expect(value.generated_at).not.toBeNull();
    expect((await readdir(dir)).filter(p => p.endsWith('.tmp'))).toEqual([]);
  } finally { await rm(home, { recursive: true, force: true }); }
});
