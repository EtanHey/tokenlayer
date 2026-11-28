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
export function dateViolations(files: DateSource[], exemptions: DateExemption[]) {
  return files.filter(file => datePattern.test(file.text)).flatMap(file => {
    const entry = exemptions.find(entry => entry.path === file.path);
    if (!entry || !entry.reason || entry.sha256 !== digest(file.text)) {
      return [`${file.path}:${file.text.split('\n').findIndex(line => datePattern.test(line)) + 1}: unaudited fixed date; use a relative fixture or document and pin its TTL exemption`];
    }
    return [];
  });
}

export function sourceFiles(root = process.cwd()) {
  const listed = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'src', 'tests', 'ratchet', 'scripts', 'formal'], { encoding: 'utf8' });
  if (listed.status !== 0) throw Error('date audit requires the source Git index');
  return [...new Set(listed.stdout.split('\0').filter(Boolean))].sort().map(path => ({ path, text: readFileSync(resolve(root, path), 'utf8') }));
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const entries = JSON.parse(readFileSync('scripts/session-date-exemptions.json', 'utf8'));
  const errors = dateViolations(sourceFiles(), entries);
  if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
  else console.log('PASS: every fixed-date source has an exact audited non-session or TTL-exempt use');
}
