import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

export type DateSource = { path: string; text: string };
export type DateExemption = { path: string; sha256: string; classification: string; reason: string };

export const digest = (text: string) => createHash('sha256').update(text).digest('hex');

// Scan source text (including JSON, SQL and embedded fixtures), rather than just JS expressions.
// Epoch-sized constants are deliberately conservative candidates: their use must be audited
// even if their name does not say "timestamp". Non-time constants get an exact pinned reason.
export function fixedDateIndex(text: string): number {
  const calendar = /(?:20[0-9]{2}|2100)[-/][0-9]{1,2}[-/][0-9]{1,2}|[0-9]{1,2}[/-][0-9]{1,2}[/-](?:20[0-9]{2}|2100)|\bDate\s*\.\s*UTC\s*\(\s*[+-]?[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?\s*[,)]|\bnew\s+Date\s*\(\s*[+-]?[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?\s*,|\b[0-9]{1,2}\s+[A-Za-z]{3,9}\s+(?:20[0-9]{2}|2100)\b|\b[A-Za-z]{3,9}\s+[0-9]{1,2},?\s+(?:20[0-9]{2}|2100)\b/;
  const indexes = [text.search(calendar)].filter(index => index >= 0);
  // Include separators, fractions and scientific notation, plus quoted numeric epochs.
  for (const match of text.matchAll(/(?<![\w.])[0-9](?:[0-9_]*)(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?(?![\w.])/g)) {
    const value = Number(match[0].replaceAll('_', ''));
    if ((value >= 946684800 && value <= 4102444800) ||
        (value >= 946684800000 && value <= 4102444800000)) indexes.push(match.index);
  }
  return indexes.length ? Math.min(...indexes) : -1;
}

// Exact source pins require a new audit if a previously exempt file changes its data flow.
// An exemption is never a directory glob or a timestamp-based grace period.
export function dateViolations(files: DateSource[], exemptions: DateExemption[]) {
  return files.flatMap(file => {
    const index = fixedDateIndex(file.text);
    if (index < 0) return [];
    const entry = exemptions.find(entry => entry.path === file.path);
    if (!entry || !entry.reason || entry.sha256 !== digest(file.text)) {
      return [`${file.path}:${file.text.slice(0, index).split('\n').length}: unaudited fixed date; use a relative fixture or document and pin its TTL exemption`];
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
