import { expect, onTestFinished, test } from 'bun:test';
// @ts-expect-error untyped ratchet judge
import { budget, evaluate, parseRows } from '../../ratchet/table.mjs';
import { readFileSync } from 'node:fs';
type Row = { id: string; command: string; runner: string; reportOnly?: boolean; growth?: number; allowance?: number; maxRegression?: number };
const rows: Row[] = parseRows(JSON.parse(readFileSync('ratchet/rows.json', 'utf8')));
for (const [id, main, regression, limit] of [
  ['payload-usage-bytes', 1000, 1100, 1064],
  ['bundle-usage-bytes', 400000, 410000, 403707],
  ['ship-ingest-rows-s', 10000, 7400, 7500],
  ['sessions-between-read_rows', 10000, 30000, 10200],
  ['sessions-between-memory_usage', 10000, 10600, 10500],
  ['session-active-parts', 2, 3, 2],
  ['ship-insert-batches', 4, 5, 4],
  ['ship-insert-batch-1-rows', 13976, 13975, 13976],
  ['session-disk-bytes-10k', 10000, 10300, 10200],
] as const) test(`${id}: synthetic regression fails and exact budget passes`, () => {
  const row = rows.find(r => r.id === id);
  expect(row).toBeDefined();
  expect(budget(row, main)).toBe(limit);
  expect(evaluate(row, regression, main)).toBe(false);
  expect(evaluate(row, limit, main)).toBe(true);
  expect(evaluate(row, null, main)).toBe(false);
});
test("small bundles allow their row's stated growth; missing baseline and malformed policies fail closed", () => {
  // Temporary budgets for PRs 415, 418, 424, 449, 460, 462 and 475. Restore 1% after the batch.
  for (const [id, growth, allowance, limit] of [
    ['bundle-usage-bytes', 0.061, 3707, 1061],
    ['bundle-steer-bytes', 0.035, 2048, 1035],
    ['bundle-drain-bytes', 0.025, 2048, 1025],
    ['bundle-ship-bytes', 0.101, 8032, 1101],
  ] as const) {
    const bundle = rows.find(r => r.id === id);
    expect(bundle?.growth).toBe(growth);
    expect(bundle?.allowance).toBe(allowance);
    expect(budget(bundle, 1000)).toBe(limit);
    expect(budget(bundle, 200000)).toBe(200000 + allowance);
  }
  const row = rows.find(r => r.id === 'bundle-usage-bytes');
  expect(budget(row, 50000)).toBe(53050);
  expect(budget(row, 200000)).toBe(203707);
  expect(evaluate(row, 1000, undefined)).toBe(false);
  for (const growth of [-1, NaN, Infinity]) expect(() => parseRows({ schema: 1, rows: [{ ...row, growth }] })).toThrow();
});

import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
test('CLI enforces synthetic payload, bundle, read_rows, disk, parts and insert-batch regressions', () => {
  mkdirSync('.local', { recursive: true });
  const dir = mkdtempSync(resolve('.local/r1-probe-'));
  const cases = ['payload-usage-bytes', 'bundle-usage-bytes', 'sessions-between-read_rows', 'session-disk-bytes-10k', 'session-active-parts', 'ship-insert-batch-1-rows'].map(id => rows.find(r => r.id === id));
  const values = [1000, 400000, 10000, 10000, 2, 13976];
  const run = (cmd: string[]) => spawnSync(cmd[0]!, cmd.slice(1), { cwd: dir, encoding: 'utf8', env: { ...process.env, RATCHET_BASE_REF: 'HEAD', RATCHET_MEASURE_REF: 'HEAD', GITHUB_STEP_SUMMARY: '', GITHUB_EVENT_PATH: '', GITHUB_OUTPUT: '' } });
  try {
    mkdirSync(join(dir, 'ratchet'));
    writeFileSync(join(dir, 'ratchet/rows.json'), JSON.stringify({ schema: 1, rows: cases.map((r, i) => ({ ...r, command: `node -e 'console.log(JSON.parse(require("fs").readFileSync("values.json"))[${i}])'` })) }));
    writeFileSync(join(dir, 'values.json'), JSON.stringify(values));
    writeFileSync(join(dir, 'package.json'), '{"name":"r1-synthetic","dependencies":{}}');
    for (const cmd of [[process.execPath, 'install'], ['git', 'init', '-q'], ['git', 'add', '.'], ['git', '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '-qm', 'base']]) expect(run(cmd).status).toBe(0);
    const judge = ['node', resolve('ratchet/table.mjs'), 'ratchet/rows.json'];
    expect(run(judge).status).toBe(0);
    for (const [i, value] of [1100, 410000, 30000, 10300, 3, 13975].entries()) {
      const changed = [...values]; changed[i] = value;
      writeFileSync(join(dir, 'values.json'), JSON.stringify(changed));
      const result = run(judge);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(cases[i]!.id);
      expect(result.stderr).toContain(i === 5 ? 'below floor' : 'over budget');
      if (i === 0) expect(result.stderr).toContain('+36 bytes over budget');
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 90_000); // 6 s on the M4, 3 s alone on GitHub; in CI three other shards run beside it

import { line } from '../../ratchet/r1';
import { createHash } from 'node:crypto';
test('50k-line synthetic fixture is deterministic and fixed', () => {
  const hash = createHash('sha256');
  for (let i = 0; i < 50000; i++) hash.update(line(i) + '\n');
  expect(hash.digest('hex')).toBe('ed030351f809ba3f2c432f68c7ff915c018dc9da14223d50755c9c97123b7810');
});

// #211 is on main; restore the 2% query budgets without migration allowances.
const nullableMigration = [
  ['burn-by-role-read_bytes', 1700204, 1700204 + 1700204 * 0.02, 0.02],
  ['burn-by-role-result_bytes', 6090, 6090 + 6090 * 0.02, 0.02],
  ['cache-misses-read_bytes', 1542000, 1542000 + 1542000 * 0.02, 0.02],
  ['cache-misses-result_bytes', 544, 544 + 544 * 0.02, 0.02],
] as const;
test('nullable query migration retains 2% budgets and rejects one extra byte', () => {
  for (const [id, main, measured] of nullableMigration) {
    const row = rows.find(r => r.id === id);
    expect(row?.allowance).toBeUndefined();
    expect(budget(row, main)).toBe(measured);
    expect(evaluate(row, measured, main)).toBe(true);
    expect(evaluate(row, measured + 1, main)).toBe(false);
  }
});

test('deterministic query policy is tight; CI timing is report-only and M1 twins retain gates', () => {
  for (const name of ['sessions-between', 'burn-by-role', 'cache-misses']) {
    for (const metric of ['read_rows', 'read_bytes', 'result_rows', 'result_bytes', 'memory_usage']) {
      const row = rows.find(r => r.id === `${name}-${metric}`);
      expect(row?.runner).toBe('ci');
      expect(row?.reportOnly).not.toBe(true);
      expect(row?.growth).toBe(nullableMigration.find(([id]) => id === row?.id)?.[3] ?? (metric === 'memory_usage' ? 0.05 : 0.02));
      expect(evaluate(row, 30000, 10000)).toBe(false);
    }
  }
  for (const id of ['sessions-between-p95-ms', 'burn-by-role-p95-ms', 'cache-misses-p95-ms', 'ship-replay-lag-ms']) {
    const ci = rows.find(r => r.id === id), m1 = rows.find(r => r.id === `${id}-m1`);
    expect(ci?.reportOnly).toBe(true);
    expect(m1?.runner).toBe('m1');
    expect(m1?.reportOnly).not.toBe(true);
    expect(evaluate(m1, 20, 10)).toBe(false);
  }
  const ingest = rows.find(r => r.id === 'ship-ingest-rows-s');
  expect(ingest?.reportOnly).toBe(false);
  expect(ingest?.maxRegression).toBe(0.25);
  expect(evaluate(ingest, 8000, 10000)).toBe(true); // a 20% drop alone does not trip the 25% band
});

import { startLocalClickHouse } from '../../src/lib/local-clickhouse';
import { queryMetrics } from '../../ratchet/r1';
import { test as clickhouseTest } from '../support/clickhouse-gate';
clickhouseTest('R1 receipt without admit retains every other measurement', () => {
  mkdirSync('.local', { recursive: true });
  const dir = mkdtempSync(resolve('.local/r1-without-admit-'));
  const runId = dir.split('/').pop()!, receiptFile = resolve('.local', `r1-${runId}.json`);
  onTestFinished(() => { for (const path of [dir, receiptFile]) rmSync(path, { recursive: true, force: true }); });
  cpSync('src', join(dir, 'src'), { recursive: true, filter: path => path !== join('src', 'admit') });
  cpSync('schema', join(dir, 'schema'), { recursive: true });
  const result = spawnSync(process.execPath, [resolve('ratchet/r1.ts'), 'payload-usage-bytes'], {
    cwd: dir, encoding: 'utf8', timeout: 120000, env: { ...process.env, RATCHET_RUN_ID: runId },
  });
  expect({ status: result.status, error: result.status ? result.stderr : '' }).toEqual({ status: 0, error: '' });
  const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'));
  for (const row of rows.filter(r => r.command.startsWith('bun ratchet/r1.ts ') && !r.id.includes('admit'))) {
    expect(Number.isFinite(receipt[row.command.split(' ').pop()!])).toBe(true);
  }
  expect(receipt['payload-admit-bytes']).toBeUndefined();
  expect(receipt['bundle-admit-bytes']).toBeUndefined();
}, 125000);

clickhouseTest('full-scan rewrite fails the declared sessions-between read_rows gate', async () => {
  const local = await startLocalClickHouse({ queryLog: true });
  try {
    const ch = local.client;
    await ch.exec('CREATE DATABASE IF NOT EXISTS tokenlayer');
    await ch.exec('CREATE TABLE tokenlayer.scan_rewrite (id UInt64) ENGINE=MergeTree ORDER BY id');
    await ch.exec('INSERT INTO tokenlayer.scan_rewrite SELECT number FROM numbers(50000)');
    await ch.exec('OPTIMIZE TABLE tokenlayer.scan_rewrite FINAL');
    // Sum a hash: from 26.11 on, ClickHouse answers a plain sum(id) from column statistics, without a scan.
    const main = await queryMetrics(ch, 'SELECT sum(cityHash64(id)) FROM tokenlayer.scan_rewrite WHERE id >= 1024 AND id < 2048');
    const rewritten = await queryMetrics(ch, 'SELECT sum(cityHash64(id)) FROM tokenlayer.scan_rewrite');
    expect(rewritten.read_rows).toBe(50000);
    const row = rows.find(r => r.id === 'sessions-between-read_rows');
    expect(row).toBeDefined();
    expect(evaluate(row, main.read_rows, main.read_rows)).toBe(true);
    expect(rewritten.read_rows).toBeGreaterThan(main.read_rows * 3);
    expect(evaluate(row, rewritten.read_rows, main.read_rows)).toBe(false);
  } finally { await local.stop(); }
}, 45000);
