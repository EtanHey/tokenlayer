import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { dateViolations, digest, sourceFiles, futureExemptionViolations, type DateExemption } from '../../scripts/session-date-audit';

const exemptions: DateExemption[] = JSON.parse(readFileSync('scripts/session-date-exemptions.json', 'utf8'));

test('all fixed dates have an exact audited non-session or TTL-exempt use', () => {
  expect(dateViolations(sourceFiles(process.cwd(), exemptions.map(entry => entry.path)), exemptions)).toEqual([]);
});

test('date guard rejects new files and changed data flow in an exempt file', () => {
  const text = `const timestamp = '${['2026', '10', '29'].join('-')}T12:00:00Z';`;
  const file = { path: 'tests/synthetic.ts', text };
  expect(dateViolations([file], [])).toHaveLength(1);
  const entry = { path: file.path, sha256: digest(text), classification: 'TTL-exempt fixture', reason: 'parser-only fixture: never reaches storage or replay' };
  expect(dateViolations([file], [entry])).toEqual([]);
  expect(dateViolations([{ ...file, text: text + '\nshipOnce(options);' }], [entry])).toHaveLength(1);
});

test('frozen benchmark exemption is invalid if its local TTL isolation changes', () => {
  const path = 'ratchet/r1.ts';
  const text = readFileSync(path, 'utf8');
  const withoutIsolation = text.replace('REMOVE TTL', 'RESET SETTING merge_with_ttl_timeout');
  expect(withoutIsolation).not.toBe(text);
  expect(dateViolations([{ path, text: withoutIsolation }], exemptions)).toHaveLength(1);
});


test('TTL tables, local ClickHouse and ship execution cannot be self-exempted', () => {
  for (const signal of ['session_events', 'session_first_ingest', 'ship_heartbeat', 'startLocalClickHouse', 'shipOnce', 'src/ship/main.ts', 'src/ship/ship.ts']) {
    const text = `const stamp = '${['2026', '01', '01'].join('-')}'; ${signal}(stamp);`;
    const file = { path: '.local/unsafe.test.ts', text };
    const entry = { path: file.path, sha256: digest(text), classification: 'TTL-exempt fixture', reason: 'self-approved' };
    expect(dateViolations([file], [entry]).join('\n')).toContain(file.path);
  }
});


test('every exempt test passes with a proven system clock five years ahead', () => {
  expect(futureExemptionViolations(exemptions)).toEqual([]);
}, 120_000);


test('future proof rejects an expiring test and proves the clock reaches CLI children', () => {
  mkdirSync('.local', { recursive: true });
  const dir = mkdtempSync('.local/date-clock-');
  const path = join(dir, 'expiry.test.ts');
  const cutoff = Date.now() + 365 * 86400000;
  try {
    const text = `import { expect, test } from 'bun:test';
      test('expires next year', () => expect(Date.now()).toBeLessThan(${cutoff}));`;
    writeFileSync(path, text);
    const entry = { path, sha256: digest(text), classification: 'TTL-exempt fixture', reason: 'negative control' };
    expect(spawnSync(process.execPath, ['test', `./${path}`]).status).toBe(0);
    expect(futureExemptionViolations([entry]).join('\n')).toContain(`${path}: exemption failed at +5 years`);
    writeFileSync(path, `import { expect, test } from 'bun:test';
      import { spawnSync } from 'node:child_process';
      test('CLI child has the same future clock', () => {
        const child = spawnSync(process.execPath, ['-e', 'console.log(Date.now())'], { env: process.env, encoding: 'utf8' });
        expect(child.status).toBe(0);
        expect(Number(child.stdout.trim())).toBe(Date.now());
        expect(Date.now()).toBeGreaterThan(${cutoff});
      });`);
    expect(futureExemptionViolations([entry])).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 10_000);
