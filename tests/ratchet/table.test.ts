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

import { existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync } from 'node:fs';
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

// CI measures most rows beside the suites, in the job `property`, and judges them in `ci`.
test('measured on one machine and judged on another gives the same table and exit code; a record that does not fit is red', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-apart-')), cwd = join(dir, 'repo'), ran = join(dir, 'ran'), file = join(dir, 'record.json');
  const table = resolve('ratchet/table.mjs');
  const command = (...args: string[]) => {
    const p = spawnSync(args[0]!, args.slice(1), { cwd, encoding: 'utf8' });
    if (p.status !== 0) throw Error(p.stderr);
    return p.stdout.trim();
  };
  const commit = (message: string) => {
    command('git', 'add', '.');
    command('git', '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '-qm', message);
    return command('git', 'rev-parse', 'HEAD');
  };
  const put = (files: Record<string, string>) => { for (const [name, value] of Object.entries(files)) writeFileSync(join(cwd, name), value); };
  // Every command says that it ran, so a row that is measured twice shows.
  const row = (id: string, rest: object) => ({ id, metric: `about ${id}`, kind: 'unit', runner: 'ci', timeout_s: 60, command: `echo ${id} >> "$RAN"; cat ${id}`, ...rest });
  const pass = { direction: 'pass', ceiling: true }, max = { direction: 'max', ceiling: 1000, growth: 0.1, unit: 'bytes' }, min = { direction: 'min', ceiling: 1, maxRegression: 0 };
  const rows = [row('passes', pass), row('within', max), row('over', max), row('unit-tests-pass', { ...pass, command: 'bun test' }), row('fixed-here', pass),
    row('unit-tests-count', { ...min, command: 'node ratchet/measure.mjs unit' }), row('null-on-main', max), row('null-here', max), row('fails-here', pass),
    row('integration-tests-ran', { ...min, command: 'node ratchet/measure.mjs integration' }), row('only-said', { ...max, reportOnly: true }), row('later', { ...max, runner: 'm1' })];
  const apart = ['passes', 'within', 'over', 'fixed-here', 'null-on-main', 'null-here', 'fails-here', 'only-said'];
  const run = (args: string[], env: Record<string, string> = {}) => {
    const output = join(dir, 'output'), summary = join(dir, 'summary');
    for (const f of [ran, output, summary]) writeFileSync(f, '');
    const p = spawnSync('node', [table, ...args], { cwd, encoding: 'utf8',
      env: { ...process.env, RATCHET_BASE_REF: main, RATCHET_MEASURE_REF: main, GITHUB_EVENT_PATH: '', RAN: ran, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, ...env } });
    // How long a row took, and why one failed, is said where it is measured.
    const verdicts = p.stderr.split('\n').filter(line => /^[\w.-]+: (\+|missing measurement)/.test(line));
    return { answer: { status: p.status, table: p.stdout, verdicts, output: readFileSync(output, 'utf8'), summary: readFileSync(summary, 'utf8') },
      stderr: p.stderr, ran: readFileSync(ran, 'utf8').trim().split('\n').filter(Boolean) };
  };
  const bothWays = () => {
    const together = run(['ratchet/rows.json']), measured = run(['measure', file]);
    expect(measured.answer, measured.stderr).toEqual({ status: 0, table: '', verdicts: [], output: '', summary: '' });
    expect(measured.ran).toEqual([...apart, ...apart]); // main's tree, then the PR's; no suite
    const judged = run(['ratchet/rows.json'], { RATCHET_ROWS_RECORD: readFileSync(file, 'utf8') });
    expect(judged.ran).toEqual(['suite', 'suite']);
    // The one difference: here a rerun of `ci` alone would only read the same missing value again.
    expect(judged.answer).toEqual({ ...together.answer, verdicts: together.answer.verdicts.map(line => line.replace(/(: missing measurement)$/, `$1${again}`)) });
    return judged.answer;
  };
  const again = '. The job property measured this row; run that job again, not only this one.';
  let main = '';
  try {
    for (const path of ['ratchet', 'tests']) mkdirSync(join(cwd, path), { recursive: true });
    command('git', 'init', '-q', '--template=');
    put({
      '.gitignore': '.local/\nnode_modules/\n', 'package.json': '{"name":"ratchet-fixture","dependencies":{}}', 'ratchet/rows.json': JSON.stringify({ schema: 1, rows }),
      'tests/fixed.it.test.ts': "import { appendFileSync, existsSync } from 'node:fs';\nimport { expect, test } from 'bun:test';\ntest('fixed', () => { appendFileSync(process.env.RAN!, 'suite\\n'); expect(existsSync('suite-is-fixed')).toBe(true); });\n",
      passes: '', within: '100', over: '100', 'null-here': '100', 'fails-here': '', 'only-said': '100',
    });
    command(process.execPath, 'install');
    main = commit('main: a red suite, a red row and a row without a value');
    rmSync(join(cwd, 'fails-here'));
    put({ 'suite-is-fixed': '', within: '105', over: '111', 'fixed-here': '', 'null-on-main': '100', 'null-here': 'no number', 'only-said': '500' });
    let head = commit('the PR');
    const red = bothWays();
    expect(red.status).toBe(1);
    expect(red.verdicts).toEqual(['over: +1 bytes over budget', `null-on-main: missing measurement${again}`, `null-here: missing measurement${again}`, `fails-here: missing measurement${again}`]);
    for (const line of ['| passes | about passes | true | true | true | n/a | PASS |', '| over | about over | 100 | 111 | 110 | +11 | FAIL |',
      '| fixed-here | about fixed-here | main red (MISSING) | true | true | n/a | PASS |', '| null-on-main | about null-on-main | MISSING | 100 | NaN | n/a | FAIL |',
      '| null-here | about null-here | 100 | MISSING | 110 | n/a | FAIL |', '| unit-tests-count | about unit-tests-count | main red (MISSING) | 1 | 1 | n/a | PASS |',
      'Main is red on unit-tests-pass, fixed-here, unit-tests-count, integration-tests-ran: this PR passes those rows itself, so they do not block it.'])
      expect(red.table.split('\n')).toContain(line);

    // The PR repairs its own rows, and main has got a number for the row that had none.
    command('git', 'checkout', '-q', main);
    put({ 'null-on-main': '100' });
    main = commit('main has a number');
    put({ 'suite-is-fixed': '', 'fixed-here': '', 'only-said': '500' });
    head = commit('the repaired PR');
    const green = bothWays();
    expect([green.status, green.output]).toEqual([0, 'median=undefined\n']);

    const whole = JSON.parse(readFileSync(file, 'utf8'));
    const about = { version: 1, base: main, measured: main, candidate: head, rows: new Bun.CryptoHasher('sha256').update(readFileSync(join(cwd, 'ratchet/rows.json'))).digest('hex') };
    expect(whole).toEqual({ ...about, values: { passes: [true, true], within: [100, 100], over: [100, 100], 'fixed-here': [null, true],
      'null-on-main': [100, 100], 'null-here': [100, 100], 'fails-here': [true, true], 'only-said': [100, 500] } });
    // Only the suites' rows are measured here, so for them `ci` is the right job to run again.
    rmSync(join(cwd, 'suite-is-fixed'));
    expect(run(['ratchet/rows.json'], { RATCHET_ROWS_RECORD: JSON.stringify(whole) }).answer.verdicts)
      .toEqual(['unit-tests-pass', 'unit-tests-count', 'integration-tests-ran'].map(id => `${id}: missing measurement`));
    put({ 'suite-is-fixed': '' });

    // The two timed rows have rules of their own. Nothing here measures them, so their numbers are invented.
    const speed = row('redactor-throughput-mbps', { ...min, command: 'node ratchet/measure.mjs redactor' });
    const ingest = row('ship-ingest-rows-s', { ...min, ceiling: 0, command: 'bun ratchet/r1.ts ship-ingest-rows-s' });
    put({ 'ratchet/rows.json': JSON.stringify({ schema: 1, rows: [...rows, speed, ingest] }) });
    main = commit('main has the timed rows');
    put({ later: '' });
    head = commit('a PR on it');
    Object.assign(whole, { base: main, measured: main, candidate: head, rows: new Bun.CryptoHasher('sha256').update(readFileSync(join(cwd, 'ratchet/rows.json'))).digest('hex') });
    Object.assign(whole.values, { [speed.id]: [20, 21.5], [ingest.id]: [40_000.5, 41_000] });

    const { over: _, ...lacking } = whole.values;
    const change = (patch: object) => JSON.stringify({ ...whole, ...patch }), value = (id: string, pair: unknown) => change({ values: { ...whole.values, [id]: pair } });
    const long = (bytes: number) => change({ more: 'x'.repeat(bytes - change({ more: '' }).length) });
    // The floor report on main gets the speed that was measured there.
    const largest = run(['ratchet/rows.json'], { RATCHET_ROWS_RECORD: long(16_000) });
    expect([largest.answer.status, largest.answer.output], largest.stderr).toEqual([0, 'median=21.5\n']);
    // A number can be 0, and the redactor can fail. Both are for the judge.
    expect(run(['ratchet/rows.json'], { RATCHET_ROWS_RECORD: value('over', [0, 0]) }).answer.status).toBe(0);
    for (const [pair, verdict] of [[[20, null], `missing measurement${again}`], [[null, 21.5], `missing measurement${again}`], [[20, 19.5], '+0.5 units below floor']] as const)
      expect(run(['ratchet/rows.json'], { RATCHET_ROWS_RECORD: value(speed.id, pair) }).answer.verdicts).toEqual([`${speed.id}: ${verdict}`]);
    for (const [name, record, sentence] of [
      ['nothing', '', 'is missing'],
      ['cut short', JSON.stringify(whole).slice(0, -20), 'is cut short'],
      ['too long', long(16_001), 'is over 16000 bytes'],
      ['too long in bytes only', change({ more: 'é'.repeat(8_000) }), 'is over 16000 bytes'],
      ['null', 'null', 'has another format'],
      ['another format', change({ version: 2 }), 'has another format'],
      ['another base', change({ base: head }), `is about another base commit (${head}, not ${main})`],
      ['another main', change({ measured: head }), 'is about another measured commit'],
      ['another PR', change({ candidate: main }), 'is about another commit of the PR'],
      ['another rows file', change({ rows: '0'.repeat(64) }), 'is about another rows file'],
      ['no values', change({ values: null }), 'has no values'],
      ['a list', change({ values: [] }), 'has no values'],
      ['a row too few', change({ values: lacking }), 'lacks rows: over.'],
      ['a row nobody knows', value('other', [1, 1]), 'has rows that nobody asked for: other.'],
      ["a suite's row", value('unit-tests-pass', [true, true]), 'has rows that nobody asked for: unit-tests-pass.'],
      ['one value', value('over', [100]), 'has impossible values for: over.'],
      ['a number as text', value('over', ['100', 100]), 'has impossible values for: over.'],
      ['a number for yes', value('passes', [1, 1]), 'has impossible values for: passes.'],
      ['a negative number', value('over', [100, -1]), 'has impossible values for: over.'],
      ['no speed of the redactor', value(speed.id, [0, 21.5]), 'has impossible values for: redactor-throughput-mbps.'],
      ['no speed of ingest', value(ingest.id, [0, 0]), 'has impossible values for: ship-ingest-rows-s.'],
      ['ingest that failed', value(ingest.id, [40_000, null]), 'has impossible values for: ship-ingest-rows-s.'],
    ] as const) {
      const refused = run(['ratchet/rows.json'], { RATCHET_ROWS_RECORD: record });
      expect(refused.answer, name).toEqual({ status: 1, table: '', verdicts: [], output: '', summary: '' });
      expect(refused.stderr, name).toContain(`The record of the measured rows ${sentence}`);
      expect(refused.stderr.trim().split('\n'), name).toHaveLength(1);
      expect(refused.ran, name).toEqual([]);
    }
    expect(run(['measure']).answer.status).toBe(1);

    // A record that the judge would refuse for its length is not written either.
    put({ 'ratchet/rows.json': JSON.stringify({ schema: 1, rows: [row('x'.repeat(16_000), { ...max, command: 'echo 1' })] }) });
    const tooLong = run(['measure', join(dir, 'too-long.json')]);
    expect([tooLong.answer.status, existsSync(join(dir, 'too-long.json'))]).toEqual([1, false]);
    expect(tooLong.stderr).toContain('the record of the measured rows is over 16000 bytes');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);
