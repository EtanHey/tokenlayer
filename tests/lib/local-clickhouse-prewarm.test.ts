import { processGone } from "../support/process-gone";
import { isOwnedServerDirectory } from "../support/local-clickhouse-path";
import { traceFileTiming } from "../support/file-timing";
import { afterEach, expect } from 'bun:test';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from '../support/clickhouse-gate';
import type { ClickHouse } from '../../src/lib/clickhouse';
import { prewarmLocalClickHouse, startLocalClickHouse, stopPrewarmedLocalClickHouse } from '../../src/lib/local-clickhouse';

// CI3: the suite pre-warms local ClickHouse servers (tests/preload.ts). Not an .it file on purpose:
// these test the harness, and the ratchet's integration count stays the count of product tests.
const root = join(import.meta.dir, '..', '..', '.local');
const serverDirs = () => new Set(existsSync(root) ? readdirSync(root).filter(name => name.startsWith('ch-it-')) : []);
const restore = prewarmLocalClickHouse(0);
prewarmLocalClickHouse(restore);
afterEach(() => { stopPrewarmedLocalClickHouse(); prewarmLocalClickHouse(restore); });

test('a pre-warmed server is a fresh server of its own, and no spare outlives the stop', async () => {
  stopPrewarmedLocalClickHouse();
  const before = serverDirs();
  prewarmLocalClickHouse(1);
  const first = await startLocalClickHouse(); // asked once: cold, no spare yet
  expect(stopPrewarmedLocalClickHouse('false|0|0')).toBe(0);
  const second = await startLocalClickHouse(); // asked twice: cold, and one spare starts beside it
  try {
    await second.client.exec('CREATE DATABASE tokenlayer');
    await second.client.exec('CREATE TABLE tokenlayer.t (x UInt8) ENGINE = MergeTree ORDER BY x');
    const third = await startLocalClickHouse(); // the spare
    try {
      expect(new Set([first, second, third].map(ch => ch.client.config.url)).size).toBe(3);
      expect(await third.client.exec("SELECT count() FROM system.databases WHERE name = 'tokenlayer'")).toBe('0\n');
      expect(await third.client.exec('SELECT 1')).toBe('1\n');
    } finally { await third.stop(); }
    expect(serverDirs().size).toBe(before.size + 3); // first, second and the refilled spare
    expect(stopPrewarmedLocalClickHouse()).toBe(1);
  } finally { await second.stop(); await first.stop(); }
  expect(serverDirs()).toEqual(before);
}, 60_000);

test('prepare runs on every server, pre-warmed or cold, before the caller gets it', async () => {
  stopPrewarmedLocalClickHouse();
  prewarmLocalClickHouse(1);
  const prepared: string[] = [];
  const prepare = async (client: ClickHouse) => {
    prepared.push(client.config.url);
    await client.exec('CREATE DATABASE tokenlayer');
  };
  const check = async (local: Awaited<ReturnType<typeof startLocalClickHouse>>) => {
    try {
      expect(prepared).toContain(local.client.config.url);
      expect(await local.client.exec("SELECT count() FROM system.databases WHERE name = 'tokenlayer'")).toBe('1\n');
    } finally { await local.stop(); }
  };
  // Two cold starts (the second ask also starts a spare), then the pre-warmed spare.
  await Promise.all((await Promise.all([1, 2].map(() => startLocalClickHouse({ prepare })))).map(check));
  await check(await startLocalClickHouse({ prepare }));
  const failing = async () => { throw Error('synthetic prepare failure'); };
  const before = serverDirs();
  await expect(startLocalClickHouse({ prepare: failing })).rejects.toThrow('synthetic prepare failure');
  expect(serverDirs()).toEqual(before);
}, 60_000);

test('a caller with its own port allocator gets a cold start and leaves no spare', async () => {
  stopPrewarmedLocalClickHouse();
  prewarmLocalClickHouse(2);
  let allocations = 0;
  const allocate = () => {
    allocations++;
    const a = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const b = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    try { return { http: a.port, tcp: b.port }; } finally { a.stop(true); b.stop(true); }
  };
  const pair = await Promise.all([1, 2].map(() => startLocalClickHouse({}, allocate)));
  try {
    for (const local of pair) expect(await local.client.exec('SELECT 1')).toBe('1\n');
  } finally { await Promise.all(pair.map(local => local.stop())); }
  expect(allocations).toBe(2);
  expect(stopPrewarmedLocalClickHouse()).toBe(0);
}, 60_000);

test('options asked for once get no spare, and only the 3 latest option sets keep spares', async () => {
  stopPrewarmedLocalClickHouse();
  prewarmLocalClickHouse(1);
  // Exercise the same LRU sequence without launching a dozen real servers
  // together. Each ask can still start a cold server and a speculative spare.
  for (const keepFreeSpaceBytes of [1, 2, 2, 3, 3, 4, 4, 5, 5]) {
    const local = await startLocalClickHouse({ keepFreeSpaceBytes });
    await local.stop();
  }
  expect(stopPrewarmedLocalClickHouse('false|1|0')).toBe(0); // asked once
  expect(stopPrewarmedLocalClickHouse('false|2|0')).toBe(0); // evicted when the 4th set was asked twice
  expect(stopPrewarmedLocalClickHouse()).toBe(3);
}, 60_000);

/** Directories that appeared since. One that an earlier, killed child left may still disappear meanwhile; that is not ours. */
const newServerDirs = (before: Set<string>) => [...serverDirs()].filter(name => !before.has(name));

/**
 * Code for a child process that asks the pool twice, so that it starts two spares, and knows which servers those are:
 * the first two starts of the second ask, and whatever replaces one of them. The helper removes the directory of a server
 * that exited early in the same step in which it starts the next try, so a replacement is never mistaken. Counting starts
 * instead goes wrong with the first early exit. `exitOnce` forces one, with the real binary and the real retry.
 */
const askTwice = (exitOnce: ('first' | 'spare' | 'second')[]) => `
  const { existsSync } = await import('node:fs');
  const { prewarmLocalClickHouse, startLocalClickHouse } = await import(${JSON.stringify(join(import.meta.dir, '../../src/lib/local-clickhouse.ts'))});
  const exitOnce = new Set(${JSON.stringify(exitOnce)});
  const spawn = Bun.spawn;
  let servers = [], ask = 1;
  const spares = () => servers.filter(s => s.role === 'spare');
  Bun.spawn = (argv, options) => {
    const arg = name => argv.find(a => a.startsWith(name)).slice(name.length);
    const gone = servers.findIndex(s => !existsSync(s.dir));
    const role = gone >= 0 ? servers.splice(gone, 1)[0].role : ask === 1 ? 'first' : spares().length < 2 ? 'spare' : 'second';
    const proc = spawn(exitOnce.delete(role)
      ? argv.map(a => a.startsWith('--http_port=') ? '--http_port=invalid' : a)
      : argv, options);
    servers.push({ role, pid: proc.pid, dir: arg('--path=').replace(/\\/data\\/$/, ''), url: 'http://127.0.0.1:' + arg('--http_port=') });
    return proc;
  };
  const askTwice = async prepareSpare => {
    prewarmLocalClickHouse(2);
    const prepare = async client => { if (spares().some(s => s.url === client.config.url)) await prepareSpare(); };
    for (; ask <= 2; ask++) {
      servers = [];
      const local = await startLocalClickHouse({ prepare });
      servers = spares();
      await local.stop();
    }
  };`;

test('a process that exits with spares still starting leaves no server or directory behind', async () => {
  stopPrewarmedLocalClickHouse();
  const before = serverDirs();
  const child = Bun.spawn([process.execPath, '-e', `${askTwice(['first', 'spare'])}
    const armed = Promise.withResolvers();
    let preparing = 0;
    await askTwice(async () => {
      if (++preparing === 2) armed.resolve();
      await new Promise(() => {}); // a latch, not a delay: neither spare can be handed over
    });
    await armed.promise;
    for (const s of spares()) console.log('spare:' + s.pid);
    if (exitOnce.size) throw Error('no early exit was forced');
    console.log('armed:2');
    process.exit(0);`], { env: process.env, stdout: 'pipe', stderr: 'pipe' });
  try {
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    // Only the documented zombie-leader diagnostic may appear; any other stderr still fails.
    expect((await new Response(child.stderr).text()).split('\n').filter(l => l && !l.startsWith('local clickhouse zombie leader: ')).join('\n')).toBe('');
    expect(output.match(/spare:/g)).toHaveLength(2);
    expect(output).toContain('armed:2\n');
  } finally { child.kill('SIGKILL'); await child.exited; }
  expect(newServerDirs(before)).toEqual([]);
  const ps =Bun.spawnSync(['ps', '-axo', 'command']).stdout.toString();
  const left = [...ps.matchAll(/--path=(\S+)\/data\//g)].map(m => m[1]!)
    .filter(dir => isOwnedServerDirectory(root, dir, before));
  expect(left).toEqual([]);
}, 60_000);

for (const signal of ['SIGINT', 'SIGTERM'] as const) for (const state of ['ready', 'preparing'] as const) {
  test(`real pool ${state} spares disappear after runner ${signal}`, async () => {
    stopPrewarmedLocalClickHouse();
    const before = serverDirs();
    // Reproduce the hosted early exit of the second cold start while both spares are preparing.
    const child = Bun.spawn([process.execPath, '-e', `${askTwice(state === 'preparing' && signal === 'SIGINT' ? ['second'] : [])}
      const sparesPrepared = Promise.withResolvers();
      let preparedSpares = 0;
      await askTwice(async () => {
        if (++preparedSpares === 2) sparesPrepared.resolve();
        if (${JSON.stringify(state)} === 'preparing') await new Promise(() => {});
      });
      await sparesPrepared.promise;
      // Let the ready-mode prepare promises settle before the parent signals.
      await new Promise(resolve => setImmediate(resolve));
      if (exitOnce.size) throw Error('no early exit was forced');
      for (const s of spares()) console.log('spare:' + s.pid);
      console.log('armed');
      setInterval(() => {}, 1000);
    `], { env: process.env, stdout: 'pipe', stderr: 'pipe' });
    let output = '';
    const reader = child.stdout.getReader();
    try {
      while (!output.includes('armed')) {
        const r = await reader.read();
        if (r.done) throw Error(output + await new Response(child.stderr).text());
        output += new TextDecoder().decode(r.value);
      }
      const pids = [...output.matchAll(/spare:(\d+)/g)].map(m => Number(m[1]));
      expect(pids).toHaveLength(2);
      child.kill(signal);
      expect(await child.exited).toBe(signal === 'SIGINT' ? 130 : 143);
      for (const pid of pids) {
        expect(processGone(pid)).toBe(true);
      }
      expect(newServerDirs(before)).toEqual([]);
    } finally { child.kill('SIGKILL'); await child.exited; }
  }, 60000);
}

traceFileTiming(import.meta.path);
