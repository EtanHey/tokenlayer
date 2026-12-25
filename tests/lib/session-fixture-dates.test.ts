import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { dateViolations, digest, sourceFiles, schemaTTLNames, ttlSchemaNames, futureExemptionViolations, type DateExemption } from '../../scripts/session-date-audit';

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


test('schema TTL closure includes every current reader and follows transitive copies', () => {
  expect(ttlSchemaNames).toEqual([
    'mv_session_first_ingest', 'mv_session_folder_days', 'session_events', 'session_first_ingest', 'session_folder_days',
    'ship_heartbeat',
    'v_provider_usage_compare', 'v_session_events_context', 'v_session_events_meta', 'v_sessions_daily',
    'vendor_usage',
  ]);
  expect(schemaTTLNames([
    'CREATE VIEW tokenlayer.third AS SELECT * FROM tokenlayer.second;',
    'CREATE TABLE tokenlayer.second AS tokenlayer.first;',
    'CREATE TABLE tokenlayer.first (ts DateTime) ENGINE=MergeTree ORDER BY ts TTL ts + INTERVAL 1 DAY;',
    'CREATE VIEW tokenlayer.unrelated AS SELECT * FROM tokenlayer.proxy_usage;',
  ])).toEqual(['first', 'second', 'third']);
});

// Schema inventory: 005/006/007/009 views, 010a first-ingest and 016 folder-days MVs/tables, 011/012/013 TTLs.
// Runtime copies: archaeology/validation and lib/session-repartition.
const ttlSignals = [
  'session_events', 'session_first_ingest', 'session_folder_days', 'mv_session_folder_days', 'ship_heartbeat', 'vendor_usage',
  'vendorHistory', 'vendorCollector', 'readVendorsWithHistory', 'startVendorCollection',
  'src/dashboard/vendor-history',
  'v_session_events_meta', 'v_session_events_context', 'v_sessions_daily',
  'v_provider_usage_compare', 'mv_session_first_ingest',
  'session_events_daily_next', 'session_events_monthly', 'session_events_daily_backed_out',
  'archaeology_sample', 'startLocalClickHouse', 'shipOnce',
  'validatedDryRun', 'registerRewriteTests', 'tests/support/ship-rewrites',
  'src/archaeology/validation', 'src/lib/local-clickhouse',
  'src/ship/main.ts', 'src/ship/ship.ts', 'src/ship/heartbeat',
  'scripts/history/run.ts', 'scripts/history/stream.ts',
  "['session','events'].join('_')", "'session' + '_events'",
  "L['start' + 'LocalClickHouse']()",
  "'SELECT day FROM tokenlayer.v_sessions' + '_daily WHERE day = x'",
];
for (const signal of ttlSignals) {
  test(`TTL reach refuses a pinned scratch exemption: ${signal}`, () => {
    mkdirSync('.local', { recursive: true });
    const dir = mkdtempSync('.local/date-reach-');
    const path = join(dir, 'unsafe.test.ts');
    const text = `const stamp = '${['2026', '01', '01'].join('-')}'; ${signal}(stamp);`;
    try {
      writeFileSync(path, text);
      const entry = { path, sha256: digest(text), classification: 'TTL-exempt fixture', reason: 'negative control' };
      expect(dateViolations([{ path, text: readFileSync(path, 'utf8') }], [entry]), signal).toEqual([
        `${path}: cannot exempt a TTL table, local ClickHouse or ship pipeline source; use relative fixtures`,
      ]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}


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
    expect(futureExemptionViolations([{ ...entry, sha256: digest(readFileSync(path, 'utf8')) }])).toEqual([]);
    writeFileSync(path, `throw Error('must never execute a rejected exemption'); // session_events`);
    expect(futureExemptionViolations([{ ...entry, sha256: digest(readFileSync(path, 'utf8')) }])).toEqual([
      `${path}: cannot exempt a TTL table, local ClickHouse or ship pipeline source; use relative fixtures`,
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 10_000);

test('non-ISO calendar and epoch literals require an exact audit, including across lines', () => {
  // Build the scanner's fixed-date inputs without exempting this executable guard.
  const literals = [
    ['Date.UTC(', '2026', ')'], ['Date.UTC(', '2026', ', 0, 1)'],
    ['Date.UTC(', '1999', ', 0, 1)'], ['new Date(', '2_026', ', 0, 1)'],
    ['Date.UTC(\n', '  2026', ', 0, 1)'], ['new Date(', '2026', ', 0, 1)'],
    ['new Date(\n', '  2026', ', 0, 1)'], ['new Date(', '179', '5312800000', ')'],
    ['timestamp: ', '179', '5312800'], ['ts: "', '179', '5312800', '"'],
    ['reset: ', '1_795', '_312_800_000'], ['timestamp: ', '1.795', '3128e12'],
    ['ts: ', '946', '684800'], ['ts: ', '410', '244', '4800000'],
    ['"16/01/', '2026', ', 21:00:00 IST"'], ['"2026', '/01/16"'],
    ['"Fri, 16 Jan ', '2026', ' 19:00:00 GMT"'], ['"January 16, ', '2026', '"'],
  ].map(parts => parts.join(''));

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
    const hash = 'a${['179', '5312800000'].join('')}b';`;
  expect(dateViolations([{ path: 'tests/relative.ts', text }], [])).toEqual([]);
});
