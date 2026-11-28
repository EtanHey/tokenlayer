import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dateViolations, digest, sourceFiles, type DateExemption } from '../../scripts/session-date-audit';

const exemptions: DateExemption[] = JSON.parse(readFileSync('scripts/session-date-exemptions.json', 'utf8'));

test('all fixed dates have an exact audited non-session or TTL-exempt use', () => {
  expect(dateViolations(sourceFiles(), exemptions)).toEqual([]);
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
