import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test as realTest } from '../support/clickhouse-gate';
import { startLocalClickHouse } from '../../src/lib/local-clickhouse';

for (const queryLog of [false, true]) {
  realTest(`local phase client still serves and reloads (queryLog=${queryLog})`, async () => {
    const t0 = Date.now(); const d = (m: string) => console.error(`DIAG-CI282 phase queryLog=${queryLog} ${m} +${Date.now() - t0}ms at=${Date.now()}`);
    const local = await startLocalClickHouse({ queryLog });
    d(`started ${local.client.config.url}`);
    try {
      expect(await local.client.exec('SELECT 1')).toBe('1\n');
      d('select1');
      await local.client.exec('SYSTEM RELOAD CONFIG');
      d('reload');
      expect(await local.client.exec('SELECT 2')).toBe('2\n');
      d('select2');
    } finally { await local.stop(); d('stopped'); }
  });
}

test('phase summary preserves slow phases, percentiles and safe startup milestones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ch-phases-'));
  try {
    const file = join(dir, 'phases.jsonl');
    writeFileSync(file, [
      { pid: 123, phase: 'ready', ms: 10001, milestones: [{ event: 'DNS cache', ms: 9876 }], ignored: 'PRIVATE_MARKER' },
      { pid: 123, phase: 'stop', ms: 25 },
      { pid: 124, phase: 'ready', ms: 100, milestones: [...['starting up', 'Available RAM', 'Writing pid', 'Set max number of threads', 'Generating new RSA key pair.', 'Requested any available port'].map((event, i) => ({ event, ms: i })), { event: 'Updating DNS cache', ms: 10 }, { event: 'Loaded metadata.', ms: 20 }, { event: 'Listening for native protocol (tcp)', ms: 30 }] },
      { pid: 123, phase: 'reload', ms: 12000 },
    ].map(row => JSON.stringify(row)).join('\n'));
    const run = Bun.spawnSync(['node', 'scripts/summarize-local-clickhouse.mjs', file]);
    const output = run.stdout.toString();
    expect(run.exitCode).toBe(0);
    expect(output).toContain('DNS cache=9876ms');
    for (const [i, event] of ['starting up', 'Available RAM', 'Writing pid', 'Set max number of threads', 'Generating new RSA key pair.', 'Requested any available port'].entries()) {
      expect(output).toContain(`${event}=${i}ms`);
    }
    expect(output).toContain('Updating DNS cache=10ms, Loaded metadata.=20ms, Listening for native protocol (tcp)=30ms');
    expect(output).toContain('phase=ready n=2 p50_ms=100 p95_ms=10001 max_ms=10001 over_2s=1');
    expect(output).toContain('phase=reload n=1 p50_ms=12000');
    expect(output).not.toContain('PRIVATE_MARKER');
    writeFileSync(file, '');
    expect(Bun.spawnSync(['node', 'scripts/summarize-local-clickhouse.mjs', file]).stdout.toString()).toContain('NO_SAMPLES');
    writeFileSync(file, JSON.stringify({ pid: 123, phase: 'ready', ms: 1, milestones: [{ event: 'PRIVATE_MARKER', ms: 0 }] }));
    const invalid = Bun.spawnSync(['node', 'scripts/summarize-local-clickhouse.mjs', file]);
    expect(invalid.exitCode).toBe(0);
    expect(invalid.stdout.toString()).toContain('invalid=1');
    expect(invalid.stdout.toString()).not.toContain('PRIVATE_MARKER');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('phase summary counts malformed or unknown records without leaking their contents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ch-phases-'));
  try {
    const file = join(dir, 'phases.jsonl');
    writeFileSync(file, [
      '{PRIVATE_MARKER',
      'null',
      JSON.stringify({ pid: 1, phase: 'PRIVATE_MARKER', ms: 1 }),
      JSON.stringify({ pid: 1, phase: 'ready', ms: 1, milestones: [{ event: 'PRIVATE_MARKER', ms: 1 }] }),
      JSON.stringify({ pid: 1, phase: 'ready', ms: 1, milestones: {} }),
      JSON.stringify({ pid: 1, phase: 'ready', ms: 1 }),
    ].join('\n'));
    const run = Bun.spawnSync(['node', 'scripts/summarize-local-clickhouse.mjs', file]);
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toContain('invalid=5');
    expect(run.stdout.toString()).toContain('phase=ready n=1');
    expect(run.stdout.toString() + run.stderr.toString()).not.toContain('PRIVATE_MARKER');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('phase summary separates suites and wait/removal phases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ch-phases-'));
  try {
    const file = join(dir, 'phases.jsonl');
    writeFileSync(file, [
      { pid: 1, suite: 'base', phase: 'wait for exit', ms: 5 },
      { pid: 1, suite: 'base', phase: 'directory removal', ms: 12000 },
      { pid: 2, suite: 'candidate', phase: 'directory removal', ms: 10 },
      { pid: 3, suite: 'property', phase: 'directory removal', ms: 9000 },
      { pid: 4, suite: 'PRIVATE_MARKER', phase: 'ready', ms: 1 },
    ].map(row => JSON.stringify(row)).join('\n'));
    const run = Bun.spawnSync(['node', 'scripts/summarize-local-clickhouse.mjs', file]);
    expect(run.exitCode).toBe(0);
    const out = run.stdout.toString();
    expect(out).toContain('suite=base phase=wait for exit n=1 p50_ms=5');
    expect(out).toContain('suite=base phase=directory removal n=1 p50_ms=12000');
    expect(out).toContain('suite=candidate phase=directory removal n=1 p50_ms=10');
    expect(out).toContain('suite=property phase=directory removal n=1 p50_ms=9000');
    expect(out).toContain('invalid=1');
    expect(out).not.toContain('PRIVATE_MARKER');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
