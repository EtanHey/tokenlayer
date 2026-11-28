import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

export type DateSource = { path: string; text: string };
export type DateExemption = { path: string; sha256: string; classification: string; reason: string };

export const datePattern = /20[0-9]{2}-[0-9]{2}-[0-9]{2}/;
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');

// Exact source pins require a new audit if a previously exempt file changes its data flow.
// An exemption is never a directory glob or a timestamp-based grace period.
// Conservative text signals: even mock SQL or an imported helper disqualifies a file.
// shipOnce is the ship pipeline entry point; parser-only helpers remain exemptible.
const ttlReach = /\b(?:session_events|session_first_ingest|ship_heartbeat|startLocalClickHouse|shipOnce)\b|\bship\/(?:ship|main)\b/;
const frozenBenchmark = 'ratchet/r1.ts';

export function dateViolations(files: DateSource[], exemptions: DateExemption[]) {
  return files.flatMap(file => {
    const entry = exemptions.find(entry => entry.path === file.path);
    if (entry && ttlReach.test(file.text) && !(file.path === frozenBenchmark
      && /ALTER TABLE tokenlayer\.session_events REMOVE TTL/.test(file.text))) {
      return [`${file.path}: cannot exempt a TTL table, local ClickHouse or ship pipeline source; use relative fixtures`];
    }
    if (!datePattern.test(file.text)) return [];
    if (!entry || !entry.reason || entry.sha256 !== digest(file.text)) {
      return [`${file.path}:${file.text.split('\n').findIndex(line => datePattern.test(line)) + 1}: unaudited fixed date; use a relative fixture or document and pin its TTL exemption`];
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
