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

test('non-ISO calendar and epoch literals require an exact audit, including across lines', () => {
  const literals = [
    'Date.UTC(2026)', 'Date.UTC(2026, 0, 1)', 'Date.UTC(1999, 0, 1)', 'new Date(2_026, 0, 1)', 'Date.UTC(\n  2026, 0, 1)',
    'new Date(2026, 0, 1)', 'new Date(\n  2026, 0, 1)',
    'new Date(1795312800000)', 'timestamp: 1795312800',
    'ts: "1795312800"', 'reset: 1_795_312_800_000',
    'timestamp: 1.7953128e12', 'ts: 946684800', 'ts: 4102444800000',
    '"16/01/2026, 21:00:00 IST"', '"2026/01/16"',
    '"Fri, 16 Jan 2026 19:00:00 GMT"', '"January 16, 2026"',
  ];
  for (const text of literals) {
    const file = { path: 'tests/synthetic.ts', text: `// fixture\n${text}` };
    expect(dateViolations([file], []), text).toHaveLength(1);
    expect(dateViolations([file], [
      { path: file.path, sha256: digest(file.text), classification: 'TTL-exempt fixture', reason: 'Guard input only' },
    ]), text).toEqual([]);
    expect(dateViolations([file], [
      { path: file.path, sha256: digest(file.text + 'changed'), classification: 'TTL-exempt fixture', reason: 'Guard input only' },
    ]), text).toHaveLength(1);
  }
});

test('relative clocks, durations, sentinel epochs and out-of-range numbers stay unflagged', () => {
  const text = `Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    new Date(Date.now() - 30 * 86400000); new Date(0);
    const ms = 60000, large = 9007199254740991;
    const hash = 'a1795312800000b';`;
  expect(dateViolations([{ path: 'tests/relative.ts', text }], [])).toEqual([]);
});
