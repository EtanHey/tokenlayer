import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishM4Threads, threadSnapshot } from '../../src/usage/thread-transfer';
import { sendSnapshot } from '../../src/usage/vendor-transfer';

const dirs: string[] = [];
afterEach(() => {
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
});
const temp = () => {
  const path = mkdtempSync(join(tmpdir(), 'thread-transfer-'));
  dirs.push(path);
  return path;
};
function state(path: string, now: number, fill = 0) {
  using db = new Database(path);
  db.run('CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, title TEXT, deleted_at TEXT)');
  db.run('CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT, thread_id TEXT, driver TEXT, updated_at TEXT, payload_json TEXT)');
  const thread = db.query('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)');
  const binding = db.query("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, 'claudeAgent', ?, ?)");
  const bind = (id: string, title: string, age: number, deleted = false) => {
    const at = new Date(now - age).toISOString();
    thread.run('thread:' + id, title, deleted ? at : null);
    binding.run('binding:' + id, 'thread:' + id, at, JSON.stringify({ nativeThreadRef: { nativeId: id } }));
  };
  db.transaction(() => {
    bind('blue', "Blue\u0000\u202e $(printf fixture) " + 'x'.repeat(200), 0);
    bind('blank', '  ', 1);
    bind('deleted', 'Retired sample', 2, true);
    bind('invalid\n', 'Drop malformed id', 3);
    for (let i = 0; i < fill; i++) bind(`sample-${i}`, 'Sample', i + 4);
    bind('old', 'Too old', 8 * 86400_000);
  })();
}

test('T3 snapshot includes only bounded recent bindings and strips title controls', () => {
  const now = Date.now();
  const path = join(temp(), 'state.sqlite');
  state(path, now, 2001);
  const value = JSON.parse(threadSnapshot(path, now));
  expect(value.observed_at).toBe(new Date(now).toISOString());
  expect(Object.keys(value.sessions)).toHaveLength(2000);
  expect(value.sessions.blue.title).toBe(("Blue $(printf fixture) " + 'x'.repeat(200)).slice(0, 200));
  expect(value.sessions.blank).toEqual({ threadId: 'thread:blank', title: null });
  expect(value.sessions.deleted).toEqual({ threadId: 'thread:deleted', title: 'Retired sample', deleted: true });
  expect(value.sessions['sample-1996']).toBeDefined();
  expect(value.sessions['sample-1997']).toBeUndefined();
  expect(value.sessions['invalid\n']).toBeUndefined();
  expect(value.sessions.old).toBeUndefined();
  expect(JSON.parse(threadSnapshot(path, now + 7 * 86400_000 + 1)).sessions).toEqual({});
});

test('M4 title bytes only reach stdin through the fixed atomic 600 receiver', async () => {
  const path = join(temp(), 'state.sqlite'), now = Date.now();
  state(path, now);
  const snapshot = threadSnapshot(path, now);
  const run = async (argv: string[], stdin: string) => {
    expect(argv.slice(0, -1)).toEqual(['/usr/bin/ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'm1']);
    expect(argv.at(-1)).toBe(`set -eu;umask 077;d="$HOME/.config/tokenlayer";mkdir -p "$d";t=$(mktemp "$d/.threads-m4.XXXXXX");trap 'rm -f "$t"' EXIT HUP INT TERM;cat >"$t";chmod 600 "$t";mv -f "$t" "$d/threads-m4.json"`);
    expect(stdin).toBe(snapshot);
    expect(stdin).toContain('$(printf fixture)');
  };
  await sendSnapshot('threads', snapshot, run);
});

test('T3 read and transfer failures leave the next transfer eligible', async () => {
  const dir = temp(), marker = join(dir, '.sent'), path = join(dir, 'state.sqlite');
  const now = Date.now();
  const calls: string[] = [];
  await publishM4Threads(marker, path, now, async () => { calls.push('unexpected send'); });
  expect(existsSync(marker)).toBe(false);
  state(path, now);
  await publishM4Threads(marker, path, now, async () => { calls.push('send failed'); throw Error('fixture'); });
  expect(existsSync(marker)).toBe(false);
  await publishM4Threads(marker, path, now, async () => { calls.push('titles sent'); });
  expect(existsSync(marker)).toBe(true);
  await publishM4Threads(marker, path, Date.now() + 60_000, async () => { calls.push('sent too soon'); });
  expect(calls).toEqual(['send failed', 'titles sent']);
});

test('the installed writer saves usage, replays queued vendors and retries titles after an SSH outage', async () => {
  const home = temp();
  for (const [source, output] of [['main', 'usage'], ['m4-main', 'threads-m4']]) {
    const build = await Bun.build({ entrypoints: [`src/usage/${source}.ts`], target: 'bun' });
    await Bun.write(join(home, `${output}.js`), build.outputs[0]!);
  }
  const preload = join(home, 'offline.ts');
  const usage = join(home, '.config/tokenlayer/usage.json');
  const captured = join(home, 'captured.json');
  const vendorBatch = join(home, 'vendor-batch.jsonl');
  writeFileSync(preload, `
    import { existsSync } from 'node:fs';
    Bun.spawn = (argv, options) => {
      const command = argv.at(-1);
      if (command.includes('threads-m4.json')) {
        if (!existsSync(${JSON.stringify(usage)})) throw Error('usage was not saved first');
        const receipt = Bun.write(${JSON.stringify(captured)}, options.stdin);
        return { exited: receipt.then(() => process.env.FAIL_TRANSFER ? 1 : 0), kill() {} };
      }
      if (command.includes('vendors-m4.json')) {
        if (!command.includes('vendor-inbox')) throw Error('installed writer skipped queued transfer');
        const receipt = Bun.write(${JSON.stringify(vendorBatch)}, options.stdin);
        return { exited: receipt.then(() => process.env.FAIL_TRANSFER ? 1 : 0), kill() {} };
      }
      if (!command.includes('/v8/management/credentials')) throw Error('unexpected command');
      return { stdout: new Blob(['{"files":[]}']).stream(), exited: Promise.resolve(0), kill() {} };
    };
  `);
  const run = (fail: boolean) => Bun.spawnSync([process.execPath, '--preload', preload, join(home, 'usage.js')], {
    env: { ...process.env, HOME: home, FAIL_TRANSFER: fail ? '1' : '' },
  });
  const marker = join(home, '.config/tokenlayer/.threads-m4-sent');
  expect(run(false)).toMatchObject({ exitCode: 0 });
  expect(JSON.parse(readFileSync(usage, 'utf8')).stale).toBe(false);
  expect(existsSync(captured)).toBe(false);
  expect(existsSync(marker)).toBe(false);

  mkdirSync(join(home, '.t3/userdata'), { recursive: true });
  state(join(home, '.t3/userdata/statev2.sqlite'), Date.now());
  const cache = join(home, '.t3/caches');
  const previous = new Date(Date.now() - 60_000).toISOString();
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'codex.json'), JSON.stringify({
    driver: 'codex', instanceId: 'codex', enabled: true,
    usageLimits: { checkedAt: previous, windows: [{ id: 'primary', usedPercent: 12, windowDurationMins: 300 }] },
  }));
  const failed = run(true);
  expect(failed.exitCode).toBe(0);
  expect(failed.stderr.toString()).toBe('Vendor transfer unavailable\n');
  expect(JSON.parse(readFileSync(usage, 'utf8')).stale).toBe(false);
  expect(existsSync(captured)).toBe(true);
  expect(existsSync(marker)).toBe(false);

  const outbox = join(home, '.config/tokenlayer/vendor-outbox');
  expect(readdirSync(outbox)).toHaveLength(1);
  rmSync(join(cache, 'codex.json'));

  expect(run(false).exitCode).toBe(0);
  expect(readdirSync(outbox)).toEqual([]);
  const batch = readFileSync(vendorBatch, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  expect(batch.map(item => item.vendors.codex.observed_at)).toEqual([null, previous]);
  expect(batch[1].vendors.codex.pct).toBe(12);
  expect(existsSync(marker)).toBe(true);
  expect(JSON.parse(readFileSync(captured, 'utf8')).sessions.deleted).toEqual({
    threadId: 'thread:deleted', title: 'Retired sample', deleted: true,
  });
  expect(readFileSync(usage, 'utf8')).not.toContain('Retired sample');
});
