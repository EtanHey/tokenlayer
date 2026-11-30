import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

export type DateSource = { path: string; text: string };
export type DateExemption = { path: string; sha256: string; classification: string; reason: string };

// Scan source text (including JSON, SQL and embedded fixtures), rather than just JS expressions.
// Epoch-sized constants are deliberately conservative candidates: their use must be audited
// even if their name does not say "timestamp". Non-time constants get an exact pinned reason.
export function fixedDateIndex(text: string): number {
  const calendar = /(?:20[0-9]{2}|2100)[-/][0-9]{1,2}[-/][0-9]{1,2}|[0-9]{1,2}[/-][0-9]{1,2}[/-](?:20[0-9]{2}|2100)|\bDate\s*\.\s*UTC\s*\(\s*[+-]?[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?\s*[,)]|\bnew\s+Date\s*\(\s*[+-]?[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?\s*,|\b[0-9]{1,2}\s+[A-Za-z]{3,9}\s+(?:20[0-9]{2}|2100)\b|\b[A-Za-z]{3,9}\s+[0-9]{1,2},?\s+(?:20[0-9]{2}|2100)\b/;
  const epochStart = Date.parse(['2000', '01', '01'].join('-'));
  const epochEnd = Date.parse(['2100', '01', '01'].join('-'));
  const indexes = [text.search(calendar)].filter(index => index >= 0);
  // Include separators, fractions and scientific notation, plus quoted numeric epochs.
  for (const match of text.matchAll(/(?<![\w.])[0-9](?:[0-9_]*)(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?(?![\w.])/g)) {
    const value = Number(match[0].replaceAll('_', ''));
    if ((value >= epochStart / 1000 && value <= epochEnd / 1000) ||
        (value >= epochStart && value <= epochEnd)) indexes.push(match.index);
  }
  return indexes.length ? Math.min(...indexes) : -1;
}
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');

// Exact source pins require a new audit if a previously exempt file changes its data flow.
// An exemption is never a directory glob or a timestamp-based grace period.
// Derive TTL roots and their read/copy dependents from the repository's SQL DDL.
// This recognizes our schema's unquoted tokenlayer identifiers, not arbitrary SQL.
export function schemaTTLNames(sqlFiles: string[]): string[] {
  const statements = sqlFiles.flatMap(sql => sql.replace(/--[^\n]*/g, '').split(';'));
  const names = new Set<string>();
  const dependencies = new Map<string, Set<string>>();
  for (const sql of statements) {
    const object = sql.match(/\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+)?(?:TABLE|VIEW)|ALTER\s+TABLE)\s+(?:IF\s+NOT\s+EXISTS\s+)?tokenlayer\.(\w+)/i)?.[1];
    if (!object) continue;
    if (/\bTTL\b/i.test(sql)) names.add(object);
    const refs = dependencies.get(object) ?? new Set<string>();
    for (const match of sql.matchAll(/\btokenlayer\.(\w+)/g)) {
      if (match[1] !== object) refs.add(match[1]);
    }
    dependencies.set(object, refs);
  }
  let previousSize: number;
  do {
    previousSize = names.size;
    for (const [object, refs] of dependencies) {
      if ([...refs].some(ref => names.has(ref))) names.add(object);
    }
  } while (names.size !== previousSize);
  return [...names].sort();
}
const schemaDir = resolve(import.meta.dir, '../schema');
export const ttlSchemaNames = schemaTTLNames(readdirSync(schemaDir).filter(path => path.endsWith('.sql'))
  .map(path => readFileSync(resolve(schemaDir, path), 'utf8')));
// Runtime copies are outside schema/*.sql: validation copies the TTL; repartition
// copies 004 + 011 and renames the live table. Include the rollback name too.
const runtimeCopies = ['archaeology_sample', 'session_events_daily_next', 'session_events_monthly', 'session_events_daily_backed_out'];
const ttlNames = new RegExp(`\\b(?:${[...ttlSchemaNames, ...runtimeCopies].join('|')})\\b`);
// Conservative signals, even in comments/mocks. This is not an import-closure proof.
const ttlEntryPoints = /\b(?:startLocalClickHouse|shipOnce|validatedDryRun|registerRewriteTests|vendorHistory|vendorCollector|readVendorsWithHistory|startVendorCollection)\b|\b(?:ship\/(?:ship|main|heartbeat)|support\/ship-rewrites|dashboard\/vendor-history|archaeology\/validation|lib\/local-clickhouse|scripts\/history\/(?:run|stream))\b/;

function ttlReach(text: string): boolean {
  // Fold literal concatenation and literal-array join without executing source.
  // Variable-built/computed names and arbitrary helper aliases still require review.
  let folded = text.replace(/\[((?:\s*(['"])[\w/.-]*\2\s*,?)+)\]\s*\.\s*join\(\s*(['"])([\w/.-]*)\3\s*\)/g,
    (_match, parts: string, _quote: string, _joinQuote: string, separator: string) =>
      [...parts.matchAll(/(['"])([\w/.-]*)\1/g)].map(match => match[2]).join(separator));
  let previous: string;
  do {
    previous = folded;
    folded = folded.replace(/(['"])([\w/.-]*)\1\s*\+\s*(['"])([\w/.-]*)\3/g,
      (_match, quote: string, left: string, _rightQuote: string, right: string) => `${quote}${left}${right}${quote}`);
  } while (folded !== previous);
  // Also join adjacent concatenated literals whatever they contain (SQL text split across '+').
  // Over-joining only makes the check stricter.
  const joined = text.replace(/(['"`])\s*\+\s*\1/g, '');
  if (ttlNames.test(joined) || ttlEntryPoints.test(joined)) return true;
  return ttlNames.test(text) || ttlEntryPoints.test(text) || ttlNames.test(folded) || ttlEntryPoints.test(folded);
}
const frozenBenchmark = 'ratchet/r1.ts';

export function dateViolations(files: DateSource[], exemptions: DateExemption[]) {
  return files.flatMap(file => {
    const entry = exemptions.find(entry => entry.path === file.path);
    if (entry && ttlReach(file.text) && !(file.path === frozenBenchmark
      && /ALTER TABLE tokenlayer\.session_events REMOVE TTL/.test(file.text))) {
      return [`${file.path}: cannot exempt a TTL table, local ClickHouse or ship pipeline source; use relative fixtures`];
    }
    const index = fixedDateIndex(file.text);
    if (index < 0) return [];
    if (!entry || !entry.reason || entry.sha256 !== digest(file.text)) {
      return [`${file.path}:${file.text.slice(0, index).split('\n').length}: unaudited fixed date; use a relative fixture or document and pin its TTL exemption`];
    }
    return [];
  });
}

export function sourceFiles(root = process.cwd(), exemptPaths: string[] = []) {
  const listed = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'src', 'tests', 'ratchet', 'scripts', 'formal'], { encoding: 'utf8' });
  if (listed.status !== 0) throw Error('date audit requires the source Git index');
  return [...new Set([...listed.stdout.split('\0').filter(Boolean), ...exemptPaths])].sort().map(path => ({ path, text: readFileSync(resolve(root, path), 'utf8') }));
}

// Isolate each test file: its fake timers and module state cannot reset another file's clock.
export function futureExemptionViolations(exemptions: DateExemption[], root = process.cwd()) {
  const future = new Date();
  future.setUTCFullYear(future.getUTCFullYear() + 5);
  const errors: string[] = [];
  for (const entry of exemptions.filter(entry => entry.path.endsWith('.test.ts'))) {
    const text = readFileSync(resolve(root, entry.path), 'utf8');
    const staticErrors = dateViolations([{ path: entry.path, text }], [entry]);
    if (staticErrors.length) { errors.push(...staticErrors); continue; }
    const run = spawnSync(process.execPath, ['test', '--preload', resolve(root, 'tests/support/future-clock.ts'),
      `./${entry.path}`], {
      cwd: root, env: { ...process.env, TOKENLAYER_AUDIT_FUTURE_MS: String(future.getTime()), TOKENLAYER_AUDIT_CLOCK_PROBE: '1',
        BUN_OPTIONS: [process.env.BUN_OPTIONS, `--preload=${resolve(root, 'tests/support/future-clock.ts')}`].filter(Boolean).join(' ') },
      encoding: 'utf8', timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
    });
    const output = (run.stdout ?? '') + (run.stderr ?? '');
    if (run.status !== 0 || !output.includes(`FUTURE_CLOCK_PROBE=${future.getTime()}`)
      || !/\b[1-9]\d* pass\b/.test(output) || /\b[1-9]\d* skip\b/.test(output)) {
      errors.push(`${entry.path}: exemption failed at +5 years (exit ${run.status}):\n${output}`);
    }
  }
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const entries = JSON.parse(readFileSync('scripts/session-date-exemptions.json', 'utf8'));
  const errors = dateViolations(sourceFiles(process.cwd(), entries.map((entry: DateExemption) => entry.path)), entries);
  if (!errors.length) errors.push(...futureExemptionViolations(entries));
  if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
  else console.log('PASS: every fixed-date source has an exact audited non-session or TTL-exempt use');
}
