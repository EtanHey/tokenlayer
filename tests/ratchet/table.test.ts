import { test, expect } from 'bun:test';
// @ts-expect-error untyped ratchet judge
import { evaluate, rowStatus } from '../../ratchet/table.mjs';
const row = { id: 'count', direction: 'min', ceiling: 10 };
test('regression fails', () => expect(evaluate(row, 11, 12)).toBe(false));
test('ceiling breach fails', () => expect(evaluate(row, 9, 8)).toBe(false));
test('unchanged passes', () => expect(evaluate(row, 12, 12)).toBe(true));

test('max regression, missing values, and pass failures fail closed', () => {
  expect(evaluate({ direction: 'max', ceiling: 20 }, 12, 11)).toBe(false);
  expect(evaluate(row, null, 12)).toBe(false);
  expect(evaluate(row, 12, null)).toBe(false);
  expect(evaluate({ direction: 'pass' }, false, true)).toBe(false);
});

import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
// Eight CLI comparisons each install and spawn subprocesses in isolated baseline trees.
test('CLI exits nonzero on regression and ceiling breach, zero when unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-test-'));
  const table = resolve('ratchet/table.mjs');
  const command = (args: string[]) => {
    const p = spawnSync(args[0]!, args.slice(1), { cwd: dir, encoding: 'utf8' });
    if (p.status !== 0) throw Error(p.stderr);
  };
  try {
    command(['git', 'init', '-q']);
    command(['git', 'config', 'user.email', 'synthetic@example.invalid']);
    command(['git', 'config', 'user.name', 'Synthetic']);
    mkdirSync(join(dir, 'ratchet'));
    writeFileSync(join(dir, 'ratchet/rows.json'), JSON.stringify({ schema: 1, rows: [{
      ...row, kind: 'unit', runner: 'ci', metric: 'count', command: 'cat value', timeout_s: 5,
    }] }));
    writeFileSync(join(dir, 'value'), '12');
    writeFileSync(join(dir, 'package.json'), '{"name":"ratchet-fixture","dependencies":{}}');
    command([process.execPath, 'install']);
    command(['git', 'add', '.']);
    command(['git', 'commit', '-qm', 'baseline']);
    for (const [value, status] of [['12', 0], ['11', 1], ['9', 1], ['missing', 1]] as const) {
      writeFileSync(join(dir, 'value'), value);
      const p = spawnSync('node', [table, 'ratchet/rows.json'], {
        cwd: dir, env: { ...process.env, RATCHET_BASE_REF: 'HEAD', RATCHET_MEASURE_REF: 'HEAD', GITHUB_STEP_SUMMARY: '', GITHUB_OUTPUT: '' },
      });
      expect(p.status).toBe(status);
    }
    // Exercise the full CLI comparison path with a numeric timing policy.
    const policy = JSON.parse(readFileSync(join(dir, 'ratchet/rows.json'), 'utf8'));
    policy.rows[0].maxRegression = 0.25;
    policy.rows[0].ceiling = 5;
    writeFileSync(join(dir, 'ratchet/rows.json'), JSON.stringify(policy));
    writeFileSync(join(dir, 'value'), '20');
    command(['git', 'add', '.']);
    command(['git', 'commit', '-qm', 'relative baseline']);
    for (const [value, status] of [['14', 1], ['18', 0], ['4', 1], ['15', 0]] as const) {
      writeFileSync(join(dir, 'value'), value);
      const p = spawnSync('node', [table, 'ratchet/rows.json'], {
        cwd: dir, env: { ...process.env, RATCHET_BASE_REF: 'HEAD', RATCHET_MEASURE_REF: 'HEAD', GITHUB_STEP_SUMMARY: '', GITHUB_OUTPUT: '' },
      });
      expect(p.status).toBe(status);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

const throughput = { direction: 'min', ceiling: 5, maxRegression: 0.25 };
test('relative throughput: more than 25% slower fails', () => expect(evaluate(throughput, 14, 20)).toBe(false));
test('relative throughput: 10% slower passes', () => expect(evaluate(throughput, 18, 20)).toBe(true));
test('relative throughput: sanity floor fails', () => expect(evaluate(throughput, 4, 5)).toBe(false));
test('relative throughput: exactly 25% slower passes', () => expect(evaluate(throughput, 15, 20)).toBe(true));

// The PR deletes a real row and replaces its own judge with exit(0).
test('base judge rejects the reviewer row-deletion plus judge-edit probe', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-probe-'));
  try {
    cpSync('ratchet', join(dir, 'ratchet'), { recursive: true });
    const base = JSON.parse(readFileSync(join(dir, 'ratchet/rows.json'), 'utf8'));
    const candidate = { ...base, rows: base.rows.filter((r: any) => r.id !== 'integration-tests-ran') };
    writeFileSync(join(dir, 'ratchet/rows.json'), JSON.stringify(candidate));
    writeFileSync(join(dir, 'ratchet/table.mjs'), 'process.exit(0);');
    writeFileSync(join(dir, 'ratchet/rows.json'), JSON.stringify(base));
    for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '-qm', 'base']]) expect(spawnSync('git', args, { cwd: dir }).status).toBe(0);
    writeFileSync(join(dir, 'ratchet/rows.json'), JSON.stringify(candidate));
    const judge = spawnSync('node', [resolve('ratchet/table.mjs'), 'ratchet/rows.json'], { cwd: dir, encoding: 'utf8', env: { ...process.env, RATCHET_BASE_REF: 'HEAD', RATCHET_MEASURE_REF: 'HEAD', GITHUB_EVENT_PATH: '' } });
    expect(judge.status).toBe(1);
    expect(judge.stderr).toContain('row removed or loosened: integration-tests-ran');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

// @ts-expect-error untyped ratchet guard
import { checkRows, raisedFloor } from '../../ratchet/guard.mjs';
test('row policy requires label AND exact per-row disclosure; raising never lowers', () => {
  const old = { ...row, command: 'bun test', kind: 'real', runner: 'ci', timeout_s: 5 };
  for (const patch of [{ ceiling: 9 }, { command: 'true' }, { kind: 'unit' }, { runner: 'm1' }]) {
    const next = { ...old, ...patch };
    const body = `ratchet-change: count ${Object.entries(patch).map(([k,v]) => `${k}=${JSON.stringify(v)}`).join(' ')}`;
    for (const pr of [{ body }, { labels: [{ name: 'ratchet-change' }] }]) expect(() => checkRows([old], [next], { pull_request: pr })).toThrow();
    expect(() => checkRows([old], [next], { pull_request: { body, labels: [{ name: 'ratchet-change' }] } })).not.toThrow();
  }
  expect(raisedFloor(15, 25)).toBe(20);
  expect(raisedFloor(20, 15)).toBe(20);
  expect(() => raisedFloor(15, NaN)).toThrow();
});

test('max growth cannot silently loosen existing policy', () => {
  const old = { id: 'payload', direction: 'max', ceiling: 1000 };
  for (const patch of [{ allowance: 64 }, { growth: 0.25 }]) {
    expect(() => checkRows([old], [{ ...old, ...patch }])).toThrow('row removed or loosened');
    expect(() => checkRows([{ ...old, ...patch }], [old])).toThrow('row removed or loosened');
  }
});

test('2b: a pass row is judged on the candidate; a red main is reported, not blocking', () => {
  const pass = { id: 'suite', direction: 'pass', ceiling: true };
  // main red (failed run = null, or false), candidate fixed: passes, flagged main red
  for (const base of [null, false, undefined]) expect(rowStatus(pass, true, base, true)).toEqual({ pass: true, mainRed: true });
  // the candidate itself failing still fails, whatever main did
  for (const base of [true, null]) expect(rowStatus(pass, null, base, true).pass).toBe(false);
  expect(rowStatus(pass, true, true, true)).toEqual({ pass: true, mainRed: false });
  expect(rowStatus(pass, true, undefined, false)).toEqual({ pass: true, mainRed: false }); // bootstrap
  // a pass row new in this PR is not 'main red': main never had it
  expect(rowStatus(pass, true, null, true, { inBase: false })).toEqual({ pass: true, mainRed: false });
  // the suite's count rows follow a red suite on main: judged as at bootstrap, flagged main red
  const count = { id: 'unit-tests-count', direction: 'min', ceiling: 300, maxRegression: 0, command: 'node ratchet/measure.mjs unit' };
  const skipped = { skippedOnMain: true };
  expect(rowStatus(count, 310, null, true, skipped)).toEqual({ pass: true, mainRed: true });
  expect(rowStatus(count, 290, null, true, skipped).pass).toBe(false); // still under its ceiling
  expect(rowStatus(count, null, null, true, skipped).pass).toBe(false); // the PR's suite failed too
  expect(rowStatus(count, 310, null, true).pass).toBe(false); // a count that failed on its own on main stays fail-closed
  expect(rowStatus(count, 309, 310, true, skipped).pass).toBe(false); // a finite base still ratchets
  // numeric rows still need a finite base: their budget is computed from it
  expect(rowStatus({ id: 'n', direction: 'min', ceiling: 10 }, 12, null, true).pass).toBe(false);
});

test('2b CLI: the PR that fixes a red pass row on main exits 0 and says main is red', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-2b-'));
  const table = resolve('ratchet/table.mjs');
  const command = (args: string[]) => {
    const p = spawnSync(args[0]!, args.slice(1), { cwd: dir, encoding: 'utf8' });
    if (p.status !== 0) throw Error(p.stderr);
  };
  const run = () => spawnSync('node', [table, 'ratchet/rows.json'], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, RATCHET_BASE_REF: 'HEAD', RATCHET_MEASURE_REF: 'HEAD', GITHUB_STEP_SUMMARY: '', GITHUB_OUTPUT: '' },
  });
  try {
    command(['git', 'init', '-q']);
    command(['git', 'config', 'user.email', 'synthetic@example.invalid']);
    command(['git', 'config', 'user.name', 'Synthetic']);
    mkdirSync(join(dir, 'ratchet'));
    writeFileSync(join(dir, 'ratchet/rows.json'), JSON.stringify({ schema: 1, rows: [{
      id: 'suite', direction: 'pass', ceiling: true, kind: 'unit', runner: 'ci', metric: 'suite passes', command: 'test -f ok', timeout_s: 5,
    }] }));
    writeFileSync(join(dir, 'package.json'), '{"name":"ratchet-fixture","dependencies":{}}');
    command([process.execPath, 'install']);
    command(['git', 'add', '.']);
    command(['git', 'commit', '-qm', 'main is red: no ok file']);
    expect(run().status).toBe(1); // the candidate is red too
    writeFileSync(join(dir, 'ok'), '');
    const fixed = run();
    expect(fixed.status).toBe(0);
    expect(fixed.stdout).toContain('main red');
    expect(fixed.stdout).toContain('Main is red on suite');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test('2b CLI: a red unit suite on main does not block the PR that fixes it; its counts are judged on the PR', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-2b-suite-'));
  const table = resolve('ratchet/table.mjs');
  const command = (args: string[]) => {
    const p = spawnSync(args[0]!, args.slice(1), { cwd: dir, encoding: 'utf8' });
    if (p.status !== 0) throw Error(p.stderr);
  };
  const run = () => spawnSync('node', [table, 'ratchet/rows.json'], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, RATCHET_BASE_REF: 'HEAD', RATCHET_MEASURE_REF: 'HEAD', GITHUB_STEP_SUMMARY: '', GITHUB_OUTPUT: '' },
  });
  try {
    command(['git', 'init', '-q']);
    command(['git', 'config', 'user.email', 'synthetic@example.invalid']);
    command(['git', 'config', 'user.name', 'Synthetic']);
    mkdirSync(join(dir, 'ratchet'));
    mkdirSync(join(dir, 'tests'));
    writeFileSync(join(dir, 'tests/fixed.test.ts'), "import { test, expect } from 'bun:test';\nimport { existsSync } from 'node:fs';\ntest('fixed', () => expect(existsSync('ok')).toBe(true));\n");
    writeFileSync(join(dir, 'ratchet/rows.json'), JSON.stringify({ schema: 1, rows: [
      { id: 'unit-tests-pass', direction: 'pass', ceiling: true, kind: 'unit', runner: 'ci', metric: 'suite passes', command: 'bun test', timeout_s: 60 },
      { id: 'unit-tests-count', direction: 'min', ceiling: 1, maxRegression: 0, kind: 'unit', runner: 'ci', metric: 'passing tests', command: 'node ratchet/measure.mjs unit', timeout_s: 60 },
    ] }));
    writeFileSync(join(dir, 'package.json'), '{"name":"ratchet-fixture","dependencies":{}}');
    command([process.execPath, 'install']);
    command(['git', 'add', '.']);
    command(['git', 'commit', '-qm', 'main is red: the suite fails without ok']);
    expect(run().status).toBe(1); // the PR is red too
    writeFileSync(join(dir, 'ok'), '');
    const fixed = run();
    expect(fixed.status).toBe(0);
    expect(fixed.stdout).toContain('Main is red on unit-tests-pass, unit-tests-count');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

test('2b CLI: with the suite results of other machines, a red main still does not block the PR and a red PR still fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-2b-handed-'));
  const command = (args: string[]) => {
    const p = spawnSync(args[0]!, args.slice(1), { cwd: dir, encoding: 'utf8' });
    if (p.status !== 0) throw Error(p.stderr);
    return p.stdout.trim();
  };
  try {
    command(['git', 'init', '-q']);
    mkdirSync(join(dir, 'ratchet'));
    mkdirSync(join(dir, 'tests'));
    // It fails wherever it runs, so a green row can only come from the results.
    writeFileSync(join(dir, 'tests/red.test.ts'), "import { test } from 'bun:test';\ntest('red', () => { throw Error('ran'); });\n");
    writeFileSync(join(dir, 'ratchet/rows.json'), JSON.stringify({ schema: 1, rows: [
      { id: 'unit-tests-pass', direction: 'pass', ceiling: true, kind: 'unit', runner: 'ci', metric: 'suite passes', command: 'exec node "$RATCHET_SUITE_RUNNER"', timeout_s: 60 },
      { id: 'unit-tests-count', direction: 'min', ceiling: 1, maxRegression: 0, kind: 'unit', runner: 'ci', metric: 'passing tests', command: 'node ratchet/measure.mjs unit', timeout_s: 60 },
    ] }));
    writeFileSync(join(dir, 'package.json'), '{"name":"ratchet-fixture","dependencies":{}}');
    command([process.execPath, 'install']);
    command(['git', 'add', '.']);
    command(['git', '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '-qm', 'main']);
    const commit = command(['git', 'rev-parse', 'HEAD']);
    const passed = (pass: number) => ({ pass, files: { 'tests/red.test.ts': [pass, 0] } });
    const run = (base: object, candidate: object) => spawnSync('node', [resolve('ratchet/table.mjs'), 'ratchet/rows.json'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, RATCHET_BASE_REF: 'HEAD', RATCHET_MEASURE_REF: 'HEAD', GITHUB_STEP_SUMMARY: '', GITHUB_OUTPUT: '',
        ...Object.fromEntries(Object.entries({ base, candidate }).flatMap(([side, parallel]) => Object.entries({ parallel, serial: { pass: 0, files: {} } })
          .map(([phase, result]) => [`RATCHET_SUITE_${side}_${phase}`.toUpperCase(), JSON.stringify({ version: 1, side, phase, commit, ...result })]))) },
    });
    const same = run(passed(5), passed(5));
    expect(same.status, same.stderr).toBe(0);
    expect(same.stdout).toContain('| unit-tests-count | passing tests | 5 | 5 | 5 | +0 | PASS |');
    expect(run(passed(5), passed(4)).status).toBe(1); // one test fewer than main
    const mainRed = run({ failed: 'unit shard 1/4 failed: 1' }, passed(5));
    expect(mainRed.status, mainRed.stderr).toBe(0);
    expect(mainRed.stdout).toContain('Main is red on unit-tests-pass, unit-tests-count');
    expect(run(passed(5), { failed: 'unit shard 1/4 failed: 1' }).status).toBe(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);
