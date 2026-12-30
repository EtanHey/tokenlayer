import { describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drift, orderProblems, plan, prelude, quote, resolveCommit, run, type Exec, type Kind, type Mac, type Options } from '../../scripts/after-merge-install';

const o: Options = { sha: 'a'.repeat(40), stamp: '20261120T000000Z', clickhouse: '.local/bin/clickhouse-test' };
const ids = (opts = o) => plan(opts).map(s => s.id);
const at = (id: string, opts = o) => ids(opts).indexOf(id);

type Call = { mac: Mac; kind: Kind; id: string; script: string };
/** Commands mocked: every call is recorded; `answer` picks the exit code (default: nothing in place, everything passes). */
function mock(answer: (c: Call) => number | undefined = () => undefined) {
  const calls: Call[] = [];
  const exec: Exec = async (mac, script, kind, id) => {
    const c = { mac, kind, id, script };
    calls.push(c);
    const code = answer(c) ?? (kind === 'probe' && script.includes(`[[ -f "$MARK/${id}" ]]`) ? 1 : 0);
    return { code, out: '' };
  };
  return { calls, exec };
}
const lines: string[] = [];
const quiet = { log: (l: string) => lines.push(l), self: '/repo' };

async function interrupted(id: string, setup: string, busy = false, original = true) {
  const home = mkdtempSync(join(tmpdir(), 'installer-rollback-'));
  const tl = join(home, '.config/tokenlayer');
  const deploy = join(tl, 'app', o.sha, 'scripts/deploy');
  const agents = join(home, 'Library/LaunchAgents');
  try {
    for (const dir of [deploy, agents, join(tl, 'backups')]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(agents, 'com.tokenlayer.hubupdate.plist'), 'original');
    writeFileSync(join(tl, 'backups/clickhouse.xml.old'), 'obsolete');
    if (original) writeFileSync(join(tl, 'clickhouse.xml'), 'original');
    writeFileSync(join(deploy, 'setup.sh'), '#!/bin/bash\n' + setup, { mode: 0o700 });
    const log: string[] = [];
    const exec: Exec = async (_, script, kind, step) => {
      if (step !== id) return { code: 0, out: '' };
      if (kind === 'probe' && script.includes(`[[ -f "$MARK/${id}" ]]`)) return { code: 1, out: '' };
      const r = spawnSync('/bin/bash', ['-c', script.replace('\nSELF=', () => `
        chq() { echo 42; }
        launchctl() { return 1; }
        drift_state() { echo DRIFT; }
        interval_sample() { [[ ${busy} == false || ! -d $B ]]; }
        sleep() { :; }
        export fixture_pid=$$
        SELF=`) + '\nexit $?'], { env: { HOME: home }, encoding: 'utf8' });
      return { code: r.status ?? 137, out: (r.stdout + r.stderr).trim() };
    };
    const result = await run({ ...o, apply: true, self: '/repo', log: l => log.push(l), exec });
    expect(result.failed?.id).toBe(id);
    const backup = log.join('\n').match(/cp -p "\$HOME\/(.+?\/clickhouse\.xml)"/)?.[1];
    if (backup) {
      expect(readFileSync(join(home, backup), 'utf8')).toBe('original');
      const first = log.join('\n');
      log.length = 0;
      writeFileSync(join(deploy, 'setup.sh'), '#!/bin/bash\nexit 1');
      expect((await run({ ...o, apply: true, self: '/repo', log: l => log.push(l), exec })).failed?.id).toBe(id);
      expect(log.join('\n')).not.toContain('SYSTEM RELOAD CONFIG');
      expect(readFileSync(join(home, backup), 'utf8')).toBe('original');
      return first;
    }
    return log.join('\n');
  } finally { rmSync(home, { recursive: true, force: true }); }
}

test('rollback excludes hubupdate when it became busy after backup', async () => {
  const text = await interrupted('m1-hubupdate', 'exit 99', true);
  expect(text).toContain('is running: reload skipped');
  expect(text).not.toContain('launchctl bootout');
});

test('rollback excludes obsolete XML on an early config failure', async () => {
  const text = await interrupted('m1-clickhouse-config', 'echo configureClient-failed; exit 1');
  expect(text).toContain('configureClient-failed');
  expect(text).not.toContain('SYSTEM RELOAD CONFIG');
});

test('a first install without a prior XML warns without offering a restore', async () => {
  const text = await interrupted('m1-clickhouse-config', 'echo new > "$HOME/.config/tokenlayer/clickhouse.xml"; exit 1', false, false);
  expect(text).toContain('No verified backup');
  expect(text).not.toContain('SYSTEM RELOAD CONFIG');
});

test('a killed apply still offers this attempt’s XML, even with another backup present', async () => {
  const text = await interrupted('m1-clickhouse-config', `
    cd "$HOME/.config/tokenlayer"
    echo new > next && mv next clickhouse.xml
    echo unrelated > backups/clickhouse.xml.latest
    [[ $PPID == "$fixture_pid" ]] && kill -KILL "$fixture_pid"`);
  expect(text).toContain('FAILED (exit 137)');
  expect(text).toContain(`backups/after-merge-${o.stamp}/config-`);
  expect(text).toContain('SYSTEM RELOAD CONFIG');
  expect(text).not.toContain('ls -t');
});

test('a killed job apply keeps rollback and says the change is uncertain', async () => {
  const text = await interrupted('m1-hubupdate', `
    echo changed > "$HOME/Library/LaunchAgents/com.tokenlayer.hubupdate.plist"
    [[ $PPID == "$fixture_pid" ]] && kill -KILL "$fixture_pid"`);
  expect(text).toContain('FAILED (exit 137)');
  expect(text).toContain('m1-hubupdate may have changed');
  expect(text).toContain('launchctl bootout');
});

test('installer output matches the base on success and after a changed pin fails verification', async () => {
  const hashes = [];
  for (const fail of [false, true]) {
    const { exec } = mock(c => fail && c.kind === 'verify' && c.id === 'm1-pin' ? 1 : undefined);
    lines.length = 0;
    expect((await run({ ...o, ...quiet, apply: true, exec })).ok).toBe(!fail);
    hashes.push(new Bun.CryptoHasher('sha256').update(lines.join('\n')).digest('hex'));
  }
  expect(hashes).toEqual([
    '64210e74010ad6cc4c03873ffa9d33bedea7840364d8ad3d4a275e8929a4f7fd',
    'e7ed1be4fedce5c310f6fc419e3f8e8d3b8a499f0d650dcc2502ba22ba7d03c9',
  ]);
});

test('release checks the effective server, reader and writer limits after reload', () => {
  const verify = plan(o).find(s => s.id === 'm1-clickhouse-config')!.verify;
  for (const [name, value] of Object.entries({
    max_server_memory_usage: 8589934592, max_server_memory_usage_to_ram_ratio: 0.25, max_concurrent_queries: 12,
    mark_cache_size: 268435456, uncompressed_cache_size: 67108864,
  })) expect(verify).toContain(`SELECT value FROM system.server_settings WHERE name='${name}'") == ${value} ]]`);
  for (const [name, value] of Object.entries({
    max_memory_usage: 2 * 1024 ** 3, max_memory_usage_for_user: 5368709120, max_concurrent_queries_for_user: 8,
    max_threads: 2, max_bytes_before_external_group_by: 536870912, max_bytes_before_external_sort: 536870912,
    max_bytes_ratio_before_external_sort: 0, max_temporary_data_on_disk_size_for_query: 8589934592,
  })) expect(verify).toContain(`SELECT getSetting('${name}')") == ${value} ]]`);
  expect(verify).toContain(`SELECT getSetting('max_memory_usage')" clickhouse-writer.env) == 0 ]]`);
});

describe('order', () => {
  test('every dependency runs before the step that needs it', () => {
    expect(orderProblems(plan(o))).toEqual([]);
    expect(orderProblems(plan({ ...o, clickhouseWindow: true }))).toEqual([]);
  });
  test('a plan out of order is reported', () => {
    const steps = plan(o);
    const swapped = [steps[1], steps[0], ...steps.slice(2)];
    expect(orderProblems(swapped)).toEqual([]); // the two preflights are independent
    const bad = steps.filter(s => s.id !== 'm1-schema');
    bad.push(steps.find(s => s.id === 'm1-schema')!);
    expect(orderProblems(bad)).toContain('m1-ship runs before m1-schema');
  });
  test("the receipts' order: config, tables, both ships, then the ratchet snapshot; drift last on each Mac", () => {
    expect(at('m1-pin')).toBeLessThan(at('m1-clickhouse-config'));
    expect(at('m1-clickhouse-config')).toBeLessThan(at('m1-schema')); // R5: the views fit only with the reader profile
    expect(at('m1-schema')).toBeLessThan(at('m1-ship')); // H1: table before ship code
    expect(at('m1-schema')).toBeLessThan(at('m4-ship'));
    expect(at('m4-writer-env')).toBeLessThan(at('m4-ship')); // R6
    expect(at('m1-ship')).toBeLessThan(at('m1-ratchet-live')); // H1: ship code on both Macs before the snapshot
    expect(at('m4-ship')).toBeLessThan(at('m1-ratchet-live'));
    expect(at('m4-usage-bundle')).toBeLessThan(at('m4-usage-plist'));
    for (const mac of ['m1', 'm4'] as const) {
      const own = plan(o).filter(s => s.mac === mac).map(s => s.id);
      expect(own.at(-1)).toBe(`${mac}-drift`);
      expect(own.indexOf(`${mac}-checkout`)).toBeLessThan(own.indexOf(`${mac}-pin`));
      for (const id of own.filter(i => /-(ship|drain|fable|dashboard|hubupdate|bundle|plist|ratchet-live|writer-env)/.test(i)))
        expect(own.indexOf(`${mac}-pin`)).toBeLessThan(own.indexOf(id));
    }
  });
  test('installs the private title publisher beside usage before the writer is restarted', () => {
    const usage = plan(o).find(s => s.id === 'm4-usage-bundle')!;
    const publisher = usage.apply.findIndex(command => command.includes('mv -f "$TL/bin/.threads-m4.js.new"'));
    const restart = usage.apply.findIndex(command => command.includes('launchctl kickstart'));
    expect(usage.mac).toBe('m4');
    expect(publisher).toBeGreaterThanOrEqual(0);
    expect(publisher).toBeLessThan(restart);
    expect(usage.verify).toContain('[[ -s $TL/bin/threads-m4.js ]]');
  });

  test('the M1 proves the M4 titles arrived: private, mode 600 and fresh, after the M4 usage bundle (R-253 #1)', () => {
    const titles = plan(o).find(s => s.id === 'm1-m4-titles')!;
    expect(titles.mac).toBe('m1');
    expect(at('m4-usage-bundle')).toBeLessThan(at('m1-m4-titles'));
    expect(titles.apply).toEqual([]);
    expect(titles.verify).toContain('m4_titles_ok');
    expect(plan(o).find(s => s.id === 'm1-drift')!.after).toContain('m1-m4-titles');
  });

  for (const name of ['hubupdate', 'agy-quota', 'forecast', 'usage-daily', 'modelcheck'])
    test(`the M1 ${name} job follows its template after the pin and before drift reads it`, () => {
      const id = `m1-${name}`;
      expect(at(id)).toBeGreaterThan(at('m1-pin'));
      expect(at(id)).toBeLessThan(at('m1-drift'));
      expect(plan(o).find(s => s.id === 'm1-drift')!.after).toContain(id);
      expect(plan(o).find(s => s.id === id)!.apply.join('\n')).toContain(`"$APP/scripts/deploy/setup.sh" ${name} m1`);
    });

  test('the ClickHouse job is repointed only in an approved window, and only after the writers moved', () => {
    expect(ids()).not.toContain('m1-clickhouse');
    const w = { ...o, clickhouseWindow: true };
    expect(at('m1-clickhouse', w)).toBeGreaterThan(at('m4-ship', w));
    expect(at('m1-clickhouse', w)).toBeLessThan(at('m1-drift', w));
  });
  test('the preflights come first and change nothing', () => {
    expect(ids().slice(0, 2)).toEqual(['m1-commit', 'm4-reachable']);
    for (const s of plan(o).slice(0, 2)) expect(s.apply).toEqual([]);
    const [commit, reachable, checkout, ...rest] = plan(o);
    expect(orderProblems([commit!, checkout!, reachable!, ...rest])).toContain('m1-checkout runs before m4-reachable');
  });
});

describe('scripts', () => {
  test('every generated script parses in bash', () => {
    for (const opts of [o, { ...o, clickhouseWindow: true }])
      for (const s of plan(opts))
        for (const body of [s.done, s.capture, s.apply.join('\n'), s.verify, s.health?.script].filter(Boolean)) {
          const r = spawnSync('bash', ['-n', '-c', `${prelude(s.mac, opts)}\n${body}`], { encoding: 'utf8' });
          expect({ id: s.id, err: r.stderr }).toEqual({ id: s.id, err: '' });
        }
  });
  test('ssh quoting keeps quotes and dollars literal', () => {
    const text = `it's $HOME "x" \\n`;
    expect(spawnSync('bash', ['-c', `printf %s ${quote(text)}`], { encoding: 'utf8' }).stdout).toBe(text);
  });
});

describe('drift check (real bash, a fake setup.sh)', () => {
  /** Run the drift check with HOME in a temp dir whose pinned tree has a setup.sh printing `out` and exiting `rc`. */
  function check(allowClickhouse: boolean, tree?: { out: string; rc: number }) {
    const home = mkdtempSync(join(tmpdir(), 'i1-drift-'));
    try {
      if (tree) {
        const dir = join(home, '.config/tokenlayer/app', o.sha, 'scripts/deploy');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'setup.sh'), `#!/bin/bash\nprintf '%s\\n' ${quote(tree.out)}\nexit ${tree.rc}\n`);
        chmodSync(join(dir, 'setup.sh'), 0o755);
      }
      const r = spawnSync('bash', ['-c', `${prelude('m1', o)}\nSELF=/nonexistent\n${drift('m1', allowClickhouse)}`], { encoding: 'utf8', env: { ...process.env, HOME: home } });
      return r.status;
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
  const ck = 'DRIFT clickhouse:\n        ProgramArguments[0]: differs (live "/h/synthetic/Gits/tokenlayer/bin/tokenlayer", template "/h/synthetic/.config/tokenlayer/app/current/bin/tokenlayer")';
  test('no tree to run drift from is a failure, not a clean result', () => {
    expect(check(true)).not.toBe(0);
    expect(check(false)).not.toBe(0);
  });
  test('exit 0 passes', () => expect(check(false, { out: 'ok    ship', rc: 0 })).toBe(0));
  test('clickhouse alone passes only outside a window', () => {
    expect(check(true, { out: `ok    ship\n${ck}`, rc: 1 })).toBe(0);
    expect(check(false, { out: `ok    ship\n${ck}`, rc: 1 })).not.toBe(0);
  });
  test('any other drift fails', () => {
    expect(check(true, { out: `${ck}\nDRIFT ship:\n        x: differs (live 1, template 2)`, rc: 1 })).not.toBe(0);
    expect(check(true, { out: 'DRIFT spendtable: no template in this repo', rc: 1 })).not.toBe(0);
  });
  test('a crash is not drift', () => expect(check(true, { out: 'TypeError: boom', rc: 1 })).not.toBe(0));
});

describe('dry run', () => {
  test('sends read-only probes only, and lists every step with its commands', async () => {
    const { calls, exec } = mock();
    lines.length = 0;
    const out = await run({ ...o, ...quiet, apply: false, exec });
    expect(calls.filter(c => c.kind !== 'probe')).toEqual([]);
    expect(out.changed).toEqual([]);
    const text = lines.join('\n');
    for (const s of plan(o)) {
      expect(text).toContain(`${s.mac} ${s.id}:`);
      for (const command of s.apply) expect(text).toContain(command.split('\n')[0]);
    }
  });
  test('an unreachable M4 is reported, still without changing anything', async () => {
    const { calls, exec } = mock(c => (c.mac === 'm4' ? 255 : undefined));
    lines.length = 0;
    await run({ ...o, ...quiet, apply: false, exec });
    expect(calls.some(c => c.kind !== 'probe')).toBe(false);
    expect(lines.join('\n')).toContain('UNREACHABLE');
  });
});

describe('apply', () => {
  // Saving a marker or refreshing the heartbeat receipt does not apply the step.
  const applied = (calls: Call[]) => [...new Set(calls.filter(c => c.kind === 'apply' && c.id !== 'lock' && !c.script.includes('mkdir -m 700 -p "$MARK" && ')).map(c => c.id))];

  // Only the lock scripts run in Bash, against a disposable HOME. Record even failed mkdir/rmdir attempts.
  async function lockRun(owner: string | undefined, held?: string, free = 29, fixture: {
    next?: string; marker?: string; fail?: boolean; killed?: boolean; replace?: string;
  } = {}) {
    const home = mkdtempSync(join(tmpdir(), 'installer-lock-'));
    const lock = join(home, '.m1-heavy.lock');
    const marker = join(home, '.m1-heavy.tokenlayer-install.run');
    const readMarker = () => existsSync(marker) ? readFileSync(marker, 'utf8') : undefined;
    let during: string | undefined;
    const next = join(home, '.m1-heavy.next');
    const steps = mock(c => fixture.fail && c.kind === 'verify' ? 1 : undefined);
    let takeCode: number | null | undefined;
    const log: string[] = [];
    const trace = join(home, 'operations');
    writeFileSync(trace, '');
    try {
      const hooks = join(home, '.golems/current/scripts/hooks');
      mkdirSync(hooks, { recursive: true });
      writeFileSync(join(home, 'df'), `#!/bin/sh\necho header\necho "disk 100 60 ${free}"\n`, { mode: 0o700 });
      writeFileSync(join(hooks, 'proc_identity.py'), 'def start_token(pid): return "fixture-" + str(pid)');
      if (fixture.next) writeFileSync(next, fixture.next);
      if (owner) {
        mkdirSync(lock);
        writeFileSync(join(lock, 'owner'), owner);
        if (fixture.marker) writeFileSync(marker, fixture.marker);
      }
      const exec: Exec = async (mac, script, kind, id) => {
        if (id !== 'lock') return steps.exec(mac, script, kind, id);
        expect(mac).toBe('m1');
        if (kind === 'apply' && takeCode !== undefined && fixture.killed) {
          // No installer cleanup survives a watchdog kill. Simulate heavy-run's release.
          rmSync(join(lock, 'owner'));
          rmdirSync(lock);
          return { code: 0, out: '' };
        }
        const shell = spawnSync('/bin/bash', ['-c', `
mkdir() { echo mkdir >> "$HOME/operations"; command mkdir "$@"; }
rmdir() { echo rmdir >> "$HOME/operations"; command rmdir "$@"; }
${script}`], {
          encoding: 'utf8',
          env: { HOME: home, PATH: `${home}:/bin:/usr/bin`, GOLEMS_HEAVY_SUITE_HELD: held },
        });
        if (kind === 'apply' && takeCode === undefined) {
          takeCode = shell.status;
          during = readMarker();
          if (fixture.replace) writeFileSync(marker, fixture.replace);
        }
        return { code: shell.status ?? 1, out: (shell.stdout + shell.stderr).trim() };
      };
      const result = await run({ ...o, self: '/repo', apply: true, exec, log: line => log.push(line) });
      const operations = readFileSync(trace, 'utf8').split('\n').filter(Boolean);
      return {
        takeCode, during, marker: readMarker(), files: existsSync(lock) ? readdirSync(lock) : [],
        next: existsSync(next) ? readFileSync(next, 'utf8') : undefined,
        ok: result.ok, log: log.join('\n'), operations, remains: existsSync(lock), steps: steps.calls.length,
      };
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  const pid = String(process.pid);
  const identity = `pid=${pid}\npid_start=fixture-${pid}\n`;
  const owner = `lane=tokenlayer-install\npid=${pid}\npid_start=fixture-${pid}\n`;
  test('adopts a live heavy-run install slot and runs steps without removing the slot', async () => {
    const result = await lockRun(owner, pid);
    expect(result.ok).toBe(true);
    expect(result.steps).toBeGreaterThan(0);
    expect(result.log).toContain('M1 heavy lock: adopted from heavy-run (lane tokenlayer-install)');
    expect(result.operations).toEqual([]);
    expect(result.files).toEqual(['owner']);
    expect(result.during).toBe(identity);
    expect(result.marker).toBeUndefined();
    expect(result.remains).toBe(true);
  });

  test('adopted slot still refuses 26 GiB and leaves release to heavy-run', async () => {
    const result = await lockRun(owner, pid, 26);
    expect(result.log).toContain('df -g / reads 26, under 27');
    expect(result).toMatchObject({ ok: false, steps: 0, operations: [], marker: undefined, remains: true });
  });

  for (const next of ['tokenlayer-install', 'other-lane', 'tokenlayer-after-merge']) {
    test(`adoption ignores and preserves .next for ${next}`, async () => {
      const result = await lockRun(owner, pid, 40, { next });
      expect(result).toMatchObject({ ok: true, next, remains: true });
      expect(result.steps).toBeGreaterThan(0);
    });
  }

  test('standalone respects a foreign reservation and consumes its own', async () => {
    const next = 'other-lane';
    expect(await lockRun(undefined, undefined, 40, { next })).toMatchObject({
      ok: false, takeCode: 3, steps: 0, operations: [], next,
    });
    expect(await lockRun(undefined, undefined, 27, { next: 'tokenlayer-after-merge\n' }))
      .toMatchObject({ ok: true, next: '', remains: false });
  });

  test('standalone keeps its reservation when disk space is too low', async () => {
    const next = 'tokenlayer-after-merge\n';
    expect(await lockRun(undefined, undefined, 26, { next })).toMatchObject({
      ok: false, takeCode: 5, steps: 0, operations: ['mkdir', 'rmdir'], remains: false, next,
    });
  });

  test('a second adopted installer leaves the first marker alone', async () => {
    const result = await lockRun(owner, pid, 40, { marker: identity });
    expect(result.log).toContain('another install already runs in this slot');
    expect(result).toMatchObject({ ok: false, marker: identity, steps: 0, remains: true });
  });

  test('a killed installer leaves heavy-run free to rmdir its slot', async () => {
    const result = await lockRun(owner, pid, 40, { killed: true });
    expect(result).toMatchObject({ remains: false, marker: identity });
  });

  test('a different pid or birth supersedes a stale sibling marker', async () => {
    for (const marker of [identity.replace('pid=', 'pid=9'), identity.replace('fixture-', 'old-')]) {
      const result = await lockRun(owner, pid, 40, { marker });
      expect(result).toMatchObject({ ok: true, during: identity, marker: undefined, files: ['owner'] });
    }
  });

  test('cleanup preserves a replacement marker', async () => {
    const replace = identity.replace('fixture-', 'new-');
    const result = await lockRun(owner, pid, 40, { replace });
    expect(result).toMatchObject({ during: identity, marker: replace });
  });

  test('failed verification releases only the adopted installer marker', async () => {
    expect(await lockRun(owner, pid, 40, { fail: true })).toMatchObject({
      ok: false, during: identity, marker: undefined, remains: true, operations: [],
    });
  });

  test('a live non-ancestor cannot lend its slot', async () => {
    const child = spawn('/bin/sleep', ['30']);
    try {
      const other = String(child.pid!);
      process.kill(child.pid!, 0);
      const result = await lockRun(owner.replaceAll(pid, other), other);
      expect(result.log).toContain('held by another lane');
      expect(result).toMatchObject({ ok: false, steps: 0, remains: true });
    } finally {
      child.kill();
    }
  });

  test('a reused ancestor pid with a stale birth token cannot lend its slot', async () => {
    const result = await lockRun(owner.replace('fixture-', 'old-'), pid);
    expect(result.log).toContain('held by another lane');
    expect(result).toMatchObject({ ok: false, steps: 0, remains: true });
  });

  test('mismatched, foreign, dead or unclaimed owners still block the installer', async () => {
    for (const result of [
      await lockRun(owner, String(process.ppid)),
      await lockRun(owner.replace('tokenlayer-install', 'other'), pid),
      await lockRun('lane=tokenlayer-install\npid=99999999\n', '99999999'),
      await lockRun(owner),
    ]) {
      expect(result.log).toContain('held by another lane');
      expect(result).toMatchObject({ ok: false, steps: 0, operations: ['mkdir'], remains: true });
    }
  });

  test('without heavy-run the installer takes and releases its own slot', async () => {
    expect(await lockRun(undefined)).toMatchObject({ ok: true, operations: ['mkdir', 'rmdir'], remains: false });
    expect(await lockRun(undefined, undefined, 26)).toMatchObject({ ok: false, steps: 0, operations: ['mkdir', 'rmdir'], remains: false });
  });

  test('the generated apply script gates free disk at 27 GiB, not 40', async () => {
    const { calls, exec } = mock();
    await run({ ...o, ...quiet, apply: true, exec });
    const script = calls.find(c => c.id === 'lock' && c.kind === 'apply')!.script;
    expect(script).toContain('(( free >= 27 ))');
    expect(script).toContain('under 27');
    expect(script).not.toContain('free >= 40');
  });

  test('stops at the first failed check: nothing after it runs, rollback for what changed, newest first, lock released', async () => {
    const { calls, exec } = mock(c => (c.kind === 'verify' && c.id === 'm1-schema' ? 1 : undefined));
    lines.length = 0;
    const out = await run({ ...o, ...quiet, apply: true, exec });
    expect(out.ok).toBe(false);
    expect(out.failed?.id).toBe('m1-schema');
    const order = ids();
    const ran = applied(calls);
    expect(ran.every(id => order.indexOf(id) <= order.indexOf('m1-schema'))).toBe(true);
    expect(ran).toEqual(['m1-checkout', 'm4-checkout', 'm1-pin', 'm4-pin', 'm1-clickhouse-config', 'm4-writer-env', 'm1-schema']);
    const text = lines.join('\n');
    const rollback = text.slice(text.indexOf('STOPPED at m1 m1-schema'));
    const pos = (id: string) => rollback.indexOf(` ${id}: `);
    expect(pos('m1-schema')).toBeGreaterThan(0);
    expect(pos('m1-schema')).toBeLessThan(pos('m1-clickhouse-config'));
    expect(pos('m1-clickhouse-config')).toBeLessThan(pos('m1-pin'));
    expect(pos('m1-pin')).toBeLessThan(pos('m1-checkout'));
    expect(pos('m1-ship')).toBe(-1);
    expect(calls.at(-1)).toMatchObject({ id: 'lock', kind: 'apply' });
    expect(calls.at(-1)!.script).toContain('rmdir ~/.m1-heavy.lock');
  });

  test('a failing command stops the run inside its step', async () => {
    const { calls, exec } = mock(c => (c.kind === 'apply' && c.id === 'm4-ship' && !c.script.includes('touch') ? 1 : undefined));
    lines.length = 0;
    const out = await run({ ...o, ...quiet, apply: true, exec });
    expect(out.failed?.id).toBe('m4-ship');
    expect(calls.some(c => c.id === 'm4-ship' && c.kind === 'verify')).toBe(false);
    expect(applied(calls).at(-1)).toBe('m4-ship');
    for (const mac of ['m1', 'm4']) {
      expect(lines).toContain(`  ${mac} ${mac}-ship: rm -f "$HOME/.config/tokenlayer/after-merge/${o.sha}/${mac}-ship"; /opt/homebrew/bin/bun "$HOME/.config/tokenlayer/app/${o.sha}/scripts/deploy/pin.ts" restore-ship "$HOME/.config/tokenlayer/backups/after-merge-${o.stamp}/com.tokenlayer.ship.plist"`);
    }
  });

  test('a health check on the other Mac counts: the M4 ship without an M4 heartbeat stops the run', async () => {
    const { exec } = mock(c => (c.kind === 'verify' && c.id === 'm4-ship' && c.mac === 'm1' ? 1 : undefined));
    lines.length = 0;
    const out = await run({ ...o, ...quiet, apply: true, exec });
    expect(out.failed?.id).toBe('m4-ship');
  });

  test('an unreachable M4 stops at the preflight before anything changes', async () => {
    const { calls, exec } = mock(c => (c.mac === 'm4' ? 255 : undefined));
    lines.length = 0;
    const out = await run({ ...o, ...quiet, apply: true, exec });
    expect(out.failed?.id).toBe('m4-reachable');
    expect(applied(calls)).toEqual([]);
    expect(lines.join('\n')).toContain('(nothing was changed)');
  });

  test('a rerun skips steps already in place and still checks them, without demanding a restart', async () => {
    const { calls, exec } = mock(c => (c.kind === 'probe' && c.script.includes('$MARK/') ? 0 : undefined));
    lines.length = 0;
    const out = await run({ ...o, ...quiet, apply: true, exec });
    expect(out.ok).toBe(true);
    expect(applied(calls)).toEqual([]);
    const verifies = calls.filter(c => c.kind === 'verify');
    expect(verifies.length).toBeGreaterThanOrEqual(plan(o).length);
    expect(verifies.every(c => c.script.includes('APPLIED=0'))).toBe(true);
  });

  test('a held lock stops before any step', async () => {
    const { calls, exec } = mock(c => (c.id === 'lock' && c.kind === 'apply' ? 4 : undefined));
    lines.length = 0;
    const out = await run({ ...o, ...quiet, apply: true, exec });
    expect(out.ok).toBe(false);
    expect(calls.filter(c => c.id !== 'lock')).toEqual([]);
  });

  test('the captured state reaches the check and the rollback', async () => {
    const { calls, exec } = mock(c => {
      if (c.id === 'm1-ship' && c.kind === 'verify') return 1;
      return undefined;
    });
    const withPid: Exec = async (mac, script, kind, id) => (kind === 'probe' && id === 'm1-pin' && !script.includes('$MARK/') ? { code: 0, out: 'b'.repeat(40) } : exec(mac, script, kind, id));
    lines.length = 0;
    await run({ ...o, ...quiet, apply: true, exec: withPid });
    const pin = lines.find(l => l.includes('m1 m1-pin: rm -f') && l.includes(`[[ ${'b'.repeat(40)} == none ]] || {`));
    expect(pin).toContain(`~/Gits/tokenlayer/scripts/deploy/setup.sh use ${'b'.repeat(40)};`);
    expect(calls.find(c => c.id === 'm1-ship' && c.kind === 'verify')!.script).toContain('APPLIED=1');
  });
});

// Security pre-review M1 (20 Nov): --commit went raw into `S=...` in the prelude, and even the dry run ran it on both Macs.
describe('--commit is validated and resolved before any script is built', () => {
  const payload = 'deadbeef; echo INJECTED-RAN >&2; #';
  test("the reviewer's payload never reaches exec, in a dry run or an apply", async () => {
    for (const apply of [false, true]) {
      const { calls, exec } = mock();
      await expect(run({ ...o, ...quiet, sha: payload, apply, exec })).rejects.toThrow('not a full commit SHA');
      expect(calls).toEqual([]);
    }
    expect(() => prelude('m1', { ...o, sha: payload })).toThrow('not a full commit SHA');
    for (const sha of ['a'.repeat(39), 'A'.repeat(40), `${'a'.repeat(40)}\n`, `$(id)${'a'.repeat(35)}`]) expect(() => prelude('m4', { ...o, sha })).toThrow();
  });
  test('the other prelude values are quoted: a hostile ClickHouse path stays a literal string in bash', () => {
    const clickhouse = ".local/bin/ch $(echo INJECTED-RAN >&2)'; echo INJECTED-RAN >&2; '";
    const r = spawnSync('bash', ['-c', `${prelude('m1', { ...o, clickhouse })}\nprintf %s "$CH"`], { encoding: 'utf8', env: { ...process.env, HOME: '/h' } });
    expect(r.stderr).not.toContain('INJECTED-RAN');
    expect(r.stdout).toBe(`/h/${clickhouse}`);
    expect(() => prelude('m1', { ...o, stamp: '2026; echo x' })).toThrow('stamp');
  });

  const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).stdout.trim();
  function repo() {
    const dir = mkdtempSync(join(tmpdir(), 'i1-commit-'));
    git(dir, 'init', '-q');
    writeFileSync(join(dir, 'f'), '1\n');
    git(dir, 'add', 'f');
    git(dir, 'commit', '-qm', 'one');
    return { dir, sha: git(dir, 'rev-parse', 'HEAD'), tree: git(dir, 'rev-parse', 'HEAD^{tree}') };
  }
  test('a full or short hex SHA resolves to the full commit; anything else is refused', () => {
    const r = repo();
    try {
      expect(resolveCommit(r.dir, r.sha)).toBe(r.sha);
      expect(resolveCommit(r.dir, r.sha.slice(0, 7))).toBe(r.sha);
      for (const bad of [payload, 'HEAD', 'main', r.sha.slice(0, 6), r.sha.toUpperCase(), `${r.sha}x`, '--all', 'f'.repeat(40), r.tree])
        expect(() => resolveCommit(r.dir, bad)).toThrow();
    } finally { rmSync(r.dir, { recursive: true, force: true }); }
  });
  test('the CLI refuses the payload before any shell runs: exit 2, no bash or ssh, even in a dry run', () => {
    const home = mkdtempSync(join(tmpdir(), 'i1-cli-'));
    try {
      const bin = join(home, 'bin');
      mkdirSync(bin);
      // Stand-ins that record a call: nothing may reach a real shell or the M4.
      for (const tool of ['ssh', 'bash']) {
        writeFileSync(join(bin, tool), `#!/bin/sh\necho ${tool} >> ${quote(join(home, 'calls'))}\nexit 255\n`);
        chmodSync(join(bin, tool), 0o755);
      }
      const cli = (sha: string) => spawnSync(process.execPath, ['scripts/after-merge-install.ts', '--commit', sha], { encoding: 'utf8', env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` } });
      for (const sha of [payload.replace('echo INJECTED-RAN >&2', `touch ${join(home, 'INJECTED')}`), 'HEAD', 'f'.repeat(40)]) {
        const r = cli(sha);
        expect(r.status).toBe(2);
        expect(r.stderr).toContain('--commit');
      }
      expect(existsSync(join(home, 'INJECTED'))).toBe(false);
      expect(existsSync(join(home, 'calls'))).toBe(false);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

// Synthetic credentials only. Both execution routes stay on this machine behind stand-in bash/ssh.
describe('inherited xtrace never exposes credentials', () => {
  function fixture() {
    const home = mkdtempSync(join(tmpdir(), 'i1-xtrace-'));
    const bin = join(home, 'bin');
    const tl = join(home, '.config/tokenlayer');
    const secret = 'fake-i1-password-never-log-7c931';
    const backups = join(tl, 'backups');
    const schemaBackup = join(tl, 'after-merge', o.sha);
    mkdirSync(backups, { recursive: true });
    mkdirSync(schemaBackup, { recursive: true });
    writeFileSync(join(backups, 'clickhouse.xml.synthetic'), '<clickhouse/>');
    // Exceed pipe capacity so a fake client that closes stdin early reliably SIGPIPEs the rollback's sed.
    for (const view of ['006', '009']) writeFileSync(join(schemaBackup, `${view}.sql`), 'CREATE VIEW synthetic AS SELECT 1;\n' + '-- synthetic schema padding\n'.repeat(8192));
    mkdirSync(bin, { recursive: true });
    mkdirSync(tl, { recursive: true });
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    writeFileSync(join(tl, 'clickhouse.env'), `CLICKHOUSE_USER=reader\nCLICKHOUSE_PASSWORD=${secret}\n`, { mode: 0o600 });
    writeFileSync(join(tl, 'clickhouse-writer.env'), `CLICKHOUSE_USER=writer\nCLICKHOUSE_PASSWORD=${secret}-writer\n`, { mode: 0o600 });
    // A real --multiquery client consumes SQL from stdin; -q/--queries-file calls must not wait for stdin.
    writeFileSync(join(home, '.local/bin/clickhouse-test'), '#!/bin/sh\n[ -n "$CLICKHOUSE_PASSWORD" ] || exit 9\ncase " $* " in *" --multiquery "*) cat >/dev/null ;; esac\necho client-ok\n', { mode: 0o755 });
    const startup = join(home, 'startup');
    writeFileSync(startup, 'echo STARTUP-RAN >&2\nset -x\n');
    writeFileSync(join(bin, 'bash'), '#!/bin/sh\nexec /bin/bash "$@"\n', { mode: 0o755 });
    // Simulate a remote environment independently inheriting tracing and a startup file.
    writeFileSync(join(bin, 'ssh'), `#!/bin/sh\nfor arg do remote=$arg; done\nexec /usr/bin/env SHELLOPTS=xtrace BASH_ENV=${quote(startup)} /bin/sh -c "$remote"\n`, { mode: 0o755 });
    return { home, bin, startup, secret };
  }

  test('generated preludes and each credential subshell disable caller tracing', () => {
    const f = fixture();
    try {
      for (const mac of ['m1', 'm4'] as const) {
        const bodies = [
          'set -x; chq "SELECT 1"; chq "SELECT 1" clickhouse-writer.env',
          `set -x; ${plan(o).find(s => s.id === 'm1-schema')!.apply.at(-1)!}`,
          ...['m1-clickhouse-config', 'm1-schema'].map(id => `set -x; ${plan(o).find(s => s.id === id)!.rollback}`),
        ];
        for (const body of bodies) {
          const r = spawnSync('/bin/bash', ['-c', `${prelude(mac, o)}\n${body}`], {
            encoding: 'utf8', env: { HOME: f.home, PATH: '/usr/bin:/bin', SHELLOPTS: 'xtrace' },
          });
          expect(r.status).toBe(0);
          expect(r.stdout).toContain('client-ok');
          expect(r.stdout.includes(f.secret) || r.stderr.includes(f.secret)).toBe(false);
        }
      }
    } finally { rmSync(f.home, { recursive: true, force: true }); }
  });

  test('realExec scrubs shell startup variables locally and over stand-in ssh', () => {
    const f = fixture();
    try {
      const driver = join(f.home, 'driver.ts');
      const module = join(import.meta.dir, '../../scripts/after-merge-install.ts');
      writeFileSync(driver, `import { realExec, prelude } from ${JSON.stringify(module)};
const opts = ${JSON.stringify(o)};
for (const mac of ['m1', 'm4'] as const) {
  const r = await realExec(mac, prelude(mac, opts) + '\\nchq "SELECT 1"; chq "SELECT 1" clickhouse-writer.env', 'probe', 'synthetic');
  console.log(JSON.stringify(r));
}
`);
      const r = spawnSync(process.execPath, [driver], {
        encoding: 'utf8', env: { HOME: f.home, PATH: `${f.bin}:/usr/bin:/bin`, SHELLOPTS: 'xtrace', BASHOPTS: 'verbose', BASH_ENV: f.startup, ENV: f.startup },
      });
      expect(r.status).toBe(0);
      expect(r.stdout.includes(f.secret) || r.stderr.includes(f.secret)).toBe(false);
      expect(r.stdout).not.toContain('STARTUP-RAN');
      const results = r.stdout.trim().split('\n').map(line => JSON.parse(line));
      expect(results).toHaveLength(2);
      for (const result of results) {
        expect(result.code).toBe(0);
        expect(result.out).toContain('client-ok');
      }
    } finally { rmSync(f.home, { recursive: true, force: true }); }
  });
});
