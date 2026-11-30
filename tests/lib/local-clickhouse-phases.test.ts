import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test as realTest } from '../support/clickhouse-gate';
import { startLocalClickHouse } from '../../src/lib/local-clickhouse';

for (const queryLog of [false, true]) {
  realTest(`local phase client still serves and reloads (queryLog=${queryLog})`, async () => {
    const local = await startLocalClickHouse({ queryLog });
    try {
      expect(await local.client.exec('SELECT 1')).toBe('1\n');
      await local.client.exec('SYSTEM RELOAD CONFIG');
      expect(await local.client.exec('SELECT 2')).toBe('2\n');
    } finally { await local.stop(); }
  });
}

test('phase summary preserves slow phases, percentiles and safe startup milestones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ch-phases-'));
  try {
    const file = join(dir, 'phases.jsonl');
    writeFileSync(file, [
      { pid: 123, phase: 'ready', ms: 10001, milestones: [{ event: 'DNS cache', ms: 9876 }], ignored: 'PRIVATE_MARKER' },
      { pid: 123, phase: 'stop', ms: 25 },
      { pid: 124, phase: 'ready', ms: 100 },
      { pid: 123, phase: 'reload', ms: 12000 },
    ].map(row => JSON.stringify(row)).join('\n'));
    const run = Bun.spawnSync(['node', 'scripts/summarize-local-clickhouse.mjs', file]);
    const output = run.stdout.toString();
    expect(run.exitCode).toBe(0);
    expect(output).toContain('DNS cache=9876ms');
    expect(output).toContain('phase=ready n=2 p50_ms=100 p95_ms=10001 max_ms=10001 over_2s=1');
    expect(output).toContain('phase=reload n=1 p50_ms=12000');
    expect(output).not.toContain('PRIVATE_MARKER');
    writeFileSync(file, '');
    expect(Bun.spawnSync(['node', 'scripts/summarize-local-clickhouse.mjs', file]).stdout.toString()).toContain('NO_SAMPLES');
    writeFileSync(file, JSON.stringify({ pid: 123, phase: 'ready', ms: 1, milestones: [{ event: 'PRIVATE_MARKER', ms: 0 }] }));
    expect(Bun.spawnSync(['node', 'scripts/summarize-local-clickhouse.mjs', file]).exitCode).not.toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
