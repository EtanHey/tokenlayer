import { processGone } from "../support/process-gone";
import { isOwnedServerDirectory } from "../support/local-clickhouse-path";
import { traceFileTiming } from "../support/file-timing";
import { afterEach, expect, spyOn } from 'bun:test';
import { existsSync, readdirSync, rmSync } from 'node:fs';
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

test('a caller with its own port allocator gets a cold start and leaves no spare, also when a start is tried again', async () => {
  stopPrewarmedLocalClickHouse();
  prewarmLocalClickHouse(2);
  const allocated: number[] = [];
  const allocate = () => {
    const a = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const b = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    try { allocated.push(a.port); return { http: a.port, tcp: b.port }; } finally { a.stop(true); b.stop(true); }
  };
  const starts: { port: number; proc: ReturnType<typeof Bun.spawn> }[] = [];
  const spawn = Bun.spawn;
  const spawned = spyOn(Bun, 'spawn').mockImplementation(((argv: string[], options: Parameters<typeof spawn>[1]) => {
    const port = Number(argv.find(a => a.startsWith('--http_port='))?.slice('--http_port='.length));
    // The first start exits early, with the real binary and the real retry. Any other start may do so by chance.
    const proc = spawn(starts.length ? argv : argv.map(a => a.startsWith('--http_port=') ? '--http_port=invalid' : a), options);
    starts.push({ port, proc });
    return proc;
  }) as typeof spawn);
  try {
    const pair = await Promise.all([1, 2].map(() => startLocalClickHouse({}, allocate)));
    try {
      // Each try asks the allocator again, so the number of starts is open. But a start that is not one of the two
      // servers handed over must have ended: a spare would still run here.
      const running = starts.filter(({ proc }) => proc.exitCode === null && proc.signalCode === null);
      expect(running.map(s => s.port).sort()).toEqual(pair.map(local => Number(new URL(local.client.config.url).port)).sort());
      for (const local of pair) expect(await local.client.exec('SELECT 1')).toBe('1\n');
    } finally { await Promise.all(pair.map(local => local.stop())); }
    expect(starts.length).toBeGreaterThan(2); // the early exit was forced
    expect(starts.map(s => s.port)).toEqual(allocated); // no start with a port from the pool
  } finally { spawned.mockRestore(); }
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
 * Code for a child process that asks the pool twice, waits until both spares prepare, and prints their pids. The spares
 * are the first two starts of the second ask, and whatever replaces one of them: the helper removes the directory of a
 * server that exited early in the same step in which it starts the next try, so a replacement is never mistaken. Counting
 * starts instead goes wrong with the first early exit. `exits` forces early exits, with the real binary and the real retry.
 *
 * With `hold`, no spare gets past its preparation: a latch, not a delay. A spare that will never prepare ends the child
 * with a reason and through the pool's own exit cleanup, not with this test's time limit.
 */
type Role = 'first' | 'spare1' | 'spare2' | 'second';
const askTwice = (exits: Partial<Record<Role, number>>, hold: boolean) => `
  const { existsSync } = await import('node:fs');
  const { prewarmLocalClickHouse, startLocalClickHouse } = await import(${JSON.stringify(join(import.meta.dir, '../../src/lib/local-clickhouse.ts'))});
  const exits = ${JSON.stringify(exits)}, starts = {}, prepared = new Set(), usedUp = new Set();
  const spawn = Bun.spawn;
  let servers = [], fresh = [];
  const spares = () => servers.filter(s => s.role.startsWith('spare'));
  const settled = Promise.withResolvers();
  const settle = () => { if (prepared.size + usedUp.size === 2) settled.resolve(); };
  const leave = why => {
    const kept = spares().filter(s => usedUp.has(s.role)).map(s => s.dir);
    console.error('only ' + prepared.size + ' of 2 spares prepared: ' + why + '; logs in ' + kept.join(', '));
    process.exit(1);
  };
  const limit = setTimeout(() => leave('no answer within 50 s'), 50_000);
  Bun.spawn = (argv, options) => {
    const arg = name => argv.find(a => a.startsWith(name)).slice(name.length);
    const gone = servers.findIndex(s => !existsSync(s.dir));
    const role = gone >= 0 ? servers.splice(gone, 1)[0].role : fresh.shift();
    const early = exits[role] > 0 && exits[role]--;
    const proc = spawn(early ? argv.map(a => a.startsWith('--http_port=') ? '--http_port=invalid' : a) : argv, options);
    servers.push({ role, pid: proc.pid, dir: arg('--path=').replace(/\\/data\\/$/, ''), url: 'http://127.0.0.1:' + arg('--http_port=') });
    starts[role] = (starts[role] ?? 0) + 1;
    // The helper gives up after three starts, and nobody but the pool hears of it.
    if (role.startsWith('spare') && starts[role] === 3) void proc.exited.then(() => {
      if (!prepared.has(role)) { usedUp.add(role); settle(); }
    });
    return proc;
  };
  prewarmLocalClickHouse(2);
  const prepare = async client => {
    // The latest start on this port: one that exited early can have had the same port.
    const role = servers.findLast(s => s.url === client.config.url).role;
    if (!role.startsWith('spare')) return;
    prepared.add(role);
    settle();
    if (${hold}) await new Promise(() => {});
  };
  for (const roles of [['first'], ['spare1', 'spare2', 'second']]) {
    servers = [];
    fresh = roles;
    const local = await startLocalClickHouse({ prepare });
    servers = spares();
    await local.stop();
  }
  await settled.promise;
  if (usedUp.size) leave([...usedUp].join(' and ') + ' used up three starts');
  clearTimeout(limit);
  // Let the preparations that are not held settle.
  await new Promise(resolve => setImmediate(resolve));
  if (Object.values(exits).some(n => n > 0)) throw Error('an early exit was not forced');
  for (const s of spares()) console.log('spare:' + s.pid);`;

/** Servers of ours that still run although their owner is gone. */
function leftServers(before: Set<string>): string[] {
  const ps = Bun.spawnSync(['ps', '-axo', 'command']).stdout.toString();
  return [...ps.matchAll(/--path=(\S+)\/data\//g)].map(m => m[1]!).filter(dir => isOwnedServerDirectory(root, dir, before));
}

test('a process that exits with spares still starting leaves no server or directory behind', async () => {
  stopPrewarmedLocalClickHouse();
  const before = serverDirs();
  const child = Bun.spawn([process.execPath, '-e', `${askTwice({ first: 1, spare1: 1 }, true)}
    console.log('armed:2');
    process.exit(0);`], { env: process.env, stdout: 'pipe', stderr: 'pipe' });
  try {
    const [output, errors] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    // Only the documented zombie-leader diagnostic may appear; any other stderr still fails. First, since it says why.
    expect(errors.split('\n').filter(l => l && !l.startsWith('local clickhouse zombie leader: ')).join('\n')).toBe('');
    expect(await child.exited).toBe(0);
    expect(output.match(/spare:/g)).toHaveLength(2);
    expect(output).toContain('armed:2\n');
  } finally { child.kill('SIGKILL'); await child.exited; }
  expect(newServerDirs(before)).toEqual([]);
  expect(leftServers(before)).toEqual([]);
}, 60_000);

test('a spare that uses up its three starts ends the wait with its name, not with the time limit', async () => {
  stopPrewarmedLocalClickHouse();
  const before = serverDirs();
  // The other spare prepares and the second ask gets its server: nothing else would ever end the wait.
  const child = Bun.spawn([process.execPath, '-e', `${askTwice({ spare1: 3 }, true)}
    console.log('armed');`], { env: process.env, stdout: 'pipe', stderr: 'pipe' });
  let kept: string | undefined;
  try {
    const [output, errors] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(errors).toContain('only 1 of 2 spares prepared: spare1 used up three starts; logs in ');
    kept = /; logs in (\S+)$/m.exec(errors)?.[1];
    expect({ code: await child.exited, output }).toEqual({ code: 1, output: '' });
    // The helper keeps the directory of a server that it gave up, for its logs. Nothing else may stay.
    expect(newServerDirs(before).filter(name => join(root, name) !== kept)).toEqual([]);
    expect(leftServers(before)).toEqual([]);
  } finally {
    child.kill('SIGKILL');
    await child.exited;
    if (kept && isOwnedServerDirectory(root, kept, before)) rmSync(kept, { recursive: true, force: true });
  }
}, 60_000);

for (const signal of ['SIGINT', 'SIGTERM'] as const) for (const state of ['ready', 'preparing'] as const) {
  test(`real pool ${state} spares disappear after runner ${signal}`, async () => {
    stopPrewarmedLocalClickHouse();
    const before = serverDirs();
    // Reproduce the hosted early exit of the second cold start while both spares are preparing.
    const child = Bun.spawn([process.execPath, '-e', `${askTwice(state === 'preparing' && signal === 'SIGINT' ? { second: 1 } : {}, state === 'preparing')}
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
