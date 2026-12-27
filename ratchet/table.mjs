import { bunPath } from './bun-path.mjs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, appendFileSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRows } from './run-rows.mjs';
import { checkRows } from './guard.mjs';
import { pairedSamples } from './paired.mjs';
// [<rows file>]                       measure every CI row on both trees, then judge them
// measure <record file> [<rows file>] only measure the rows that need nothing from the suites; the values go to the file
// With that record in RATCHET_ROWS_RECORD the judge takes its values and measures only the suites' own rows.
// A record that is missing or does not fit stops the judge: it is no red main, and nothing is measured again.
const SUITE_ROWS = ['unit-tests-pass', 'unit-tests-count', 'integration-tests-ran'];
// The first step of `ci` holds this record and the four suite records in one variable, and Linux takes 128 KiB there.
const RECORD_LIMIT = 16_000;
const isIngest = r => r.id === 'ship-ingest-rows-s' && r.runner === 'ci' && r.command === 'bun ratchet/r1.ts ship-ingest-rows-s';
export function budget(row, baseline) {
  if (row.growth !== undefined || row.allowance !== undefined) {
    if (!Number.isFinite(baseline)) return NaN;
    return baseline + Math.min(baseline * (row.growth ?? Infinity), row.allowance ?? Infinity);
  }
  return row.direction === 'min' && baseline !== undefined
    ? Math.max(row.ceiling, baseline * (1 - (row.maxRegression ?? 0)))
    : row.direction === 'max' && baseline !== undefined ? Math.min(row.ceiling, baseline) : row.ceiling;
}
export function evaluate(row, value, baseline) {
  if (row.direction === 'pass') return value === true;
  if (!Number.isFinite(value) || (baseline !== undefined && !Number.isFinite(baseline))) return false;
  return row.direction === 'min' ? value >= budget(row, baseline) : value <= budget(row, baseline);
}
/**
 * One row's verdict. A `pass` row is judged on the candidate alone: a base-side failure stays visible
 * as `mainRed` (and main's own push run still fails on it) but cannot block the PR that fixes it.
 * A count row that main's run skipped because main's suite failed (`skippedOnMain`, the producer's
 * receipt) is judged as at bootstrap: finite on the PR and within its ceiling, flagged main red.
 * Every other numeric row, including a count that failed on its own, still needs a finite base,
 * because its budget is computed from it. `inBase`: the row exists in main's policy.
 */
export function rowStatus(row, value, before, hasBase, { inBase = true, skippedOnMain = false } = {}) {
  const derived = row.direction !== 'pass' && hasBase && inBase && skippedOnMain && before == null;
  const mainRed = hasBase && inBase && (row.direction === 'pass' ? before !== true : derived);
  const base = hasBase && !derived;
  const present = row.direction === 'pass' ? typeof value === 'boolean'
    : Number.isFinite(value) && (!base || Number.isFinite(before));
  const pass = present && (row.reportOnly === true || evaluate(row, value, base ? before : undefined));
  return { pass, mainRed };
}
export function parseRows(doc) {
  if (doc.schema !== 1 || !doc.rows?.length) throw Error('expected schema 1 and nonempty rows');
  const seen = new Set();
  for (const r of doc.rows) {
    if (!/^[\w.-]+$/.test(r.id) || seen.has(r.id) || !r.metric || !r.command
      || !['real', 'unit'].includes(r.kind) || !['ci', 'm1'].includes(r.runner)
      || !['pass', 'min', 'max'].includes(r.direction)
      || (r.reportOnly !== undefined && typeof r.reportOnly !== 'boolean')
      || !(Number.isInteger(r.timeout_s) && r.timeout_s > 0)
      || (r.direction === 'pass' ? r.ceiling !== true : !Number.isFinite(r.ceiling))
      || (r.maxRegression !== undefined && (r.direction !== 'min' || !Number.isFinite(r.maxRegression) || r.maxRegression < 0 || r.maxRegression >= 1))
      || ['growth', 'allowance'].some(k => r[k] !== undefined && (r.direction !== 'max' || !Number.isFinite(r[k]) || r[k] < 0))
      || (r.kind === 'real' && ![r.bug_sha, r.fix_sha].every(s => /^[a-f0-9]{7,40}$/.test(s))))
      throw Error(`invalid row ${r.id}`);
    seen.add(r.id);
  }
  return doc.rows;
}
function git(args, options = {}) {
  const p = spawnSync('git', args, { maxBuffer: 32 * 1024 * 1024, ...options });
  if (p.status !== 0) throw Error(`git ${args[0]} failed`);
  return p.stdout;
}
const cell = v => String(v ?? 'MISSING').replaceAll('|', '\\|').replaceAll('\n', ' ');
// Runs `work` with both policies and with main's tree in a scratch of its own.
function withMain(path, work) {
  const text = readFileSync(path, 'utf8');
  const rows = parseRows(JSON.parse(text));
  const baseRef = process.env.RATCHET_BASE_REF || 'origin/main';
  const measureRef = process.env.RATCHET_MEASURE_REF || baseRef;
  git(['rev-parse', '--verify', `${baseRef}^{commit}`]);
  const scratchRoot = resolve('.local');
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(join(scratchRoot, 'tokenlayer-ratchet-'));
  try {
    const measuredCommit = git(['rev-parse', '--verify', `${measureRef}^{commit}`], { encoding: 'utf8' }).trim();
    const sourceRepo = git(['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
    const transport = mkdtempSync(join(scratchRoot, 'tokenlayer-archive-'));
    try {
      const archive = join(transport, 'base.tar');
      git(['archive', `--output=${archive}`, measuredCommit]);
      const extraction = spawnSync('tar', ['-x', '-f', archive, '-C', scratch]);
      if (extraction.error || extraction.status !== 0) throw Error('extract base failed');
    } finally { rmSync(transport, { recursive: true, force: true }); }
    // An archive under ignored .local must not discover the candidate's Git context.
    // Load the exact measured index without checkout, filters, or source-byte edits.
    git(['init', '--quiet', '--template=', scratch]);
    git(['-C', scratch, '-c', 'maintenance.auto=false', 'fetch', '--quiet', '--no-tags', '--depth=1', sourceRepo, measuredCommit]);
    git(['-C', scratch, 'read-tree', measuredCommit]);
    git(['-C', scratch, 'update-ref', 'HEAD', measuredCommit]);
    const policy = git(['show', `${baseRef}:${path}`], { encoding: 'utf8' });
    const baseRows = parseRows(JSON.parse(policy));
    const commit = ref => git(['rev-parse', '--verify', `${ref}^{commit}`], { encoding: 'utf8' }).trim();
    const about = () => ({ base: commit(baseRef), measured: measuredCommit, candidate: commit('HEAD'), rows: createHash('sha256').update(text).digest('hex') });
    return work({ rows, baseRows, scratch, about });
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
// Both trees' values of these rows, one command after another.
function measureRows(rows, baseRows, scratch) {
  const ingest = rows.find(isIngest);
  const regular = rows.filter(r => r !== ingest);
  let baseline = {};
  const skippedOnMain = new Set();
  if (baseRows.some(r => r.runner === 'ci')) {
    const install = spawnSync(bunPath(), ['install', '--frozen-lockfile'], { cwd: scratch, encoding: 'utf8' });
    if (install.status !== 0) throw Error('baseline install failed');
    baseline = runRows(regular.filter(r => r.id !== 'redactor-throughput-mbps'), scratch, skippedOnMain);
  }
  // Timing uses this harness for both source trees, including first adoption.
  // Avoid executing main's historical benchmark floor or sampling policy.
  const timing = rows.find(r => r.id === 'redactor-throughput-mbps');
  if (timing) {
    const run = spawnSync('node', [fileURLToPath(new URL('./measure.mjs', import.meta.url)), 'redactor'], {
      cwd: scratch, encoding: 'utf8', timeout: timing.timeout_s * 1000,
      env: { ...process.env, REDACT_MODULE: join(scratch, 'src/lib/redact.ts') },
    });
    baseline[timing.id] = run.status === 0 ? Number(run.stdout.trim()) : null;
  }
  const values = runRows(regular, process.cwd());
  if (ingest) {
    const sample = { ...ingest, command: 'bun ratchet/r1.ts --ingest-sample' };
    const paired = pairedSamples(side => runRows([sample], side === 'base' ? scratch : process.cwd())[sample.id]);
    baseline[ingest.id] = paired.baseline;
    values[ingest.id] = paired.value;
    console.error(JSON.stringify({ ingest_interleaved: paired.samples }));
  }
  return { baseline, values, skippedOnMain };
}
const measuredApart = rows => rows.filter(r => r.runner === 'ci' && !SUITE_ROWS.includes(r.id));
function measure(target, path) {
  if (!target) throw Error('measuring needs a file for its record');
  withMain(path, ({ rows, baseRows, scratch, about }) => {
    const apart = measuredApart(rows);
    const { baseline, values } = measureRows(apart, baseRows, scratch);
    const text = JSON.stringify({ version: 1, ...about(), values: Object.fromEntries(apart.map(({ id }) => [id, [baseline[id] ?? null, values[id] ?? null]])) });
    if (Buffer.byteLength(text) > RECORD_LIMIT) throw Error(`the record of the measured rows is over ${RECORD_LIMIT} bytes`);
    writeFileSync(target, text);
  });
}
// The values that the job property measured. Throws unless they are whole and about these commits and this rows file.
function handedOver(text, rows, about) {
  const refuse = why => { throw Error(`The record of the measured rows ${why}. The job property makes it; run that job again.`); };
  if (!text) refuse('is missing');
  if (Buffer.byteLength(text) > RECORD_LIMIT) refuse(`is over ${RECORD_LIMIT} bytes`);
  let record;
  try { record = JSON.parse(text); } catch { refuse('is cut short or not JSON'); }
  if (record?.version !== 1) refuse('has another format');
  for (const [key, name] of Object.entries({ base: 'base commit', measured: 'measured commit', candidate: 'commit of the PR', rows: 'rows file' }))
    if (record[key] !== about[key]) refuse(`is about another ${name} (${record[key]}, not ${about[key]})`);
  const { values } = record;
  if (values === null || typeof values !== 'object' || Array.isArray(values)) refuse('has no values');
  const apart = measuredApart(rows);
  const unknown = Object.keys(values).filter(id => !apart.some(r => r.id === id));
  if (unknown.length) refuse(`has rows that nobody asked for: ${unknown.join(', ')}`);
  const missing = apart.filter(r => !Object.hasOwn(values, r.id));
  if (missing.length) refuse(`lacks rows: ${missing.map(r => r.id).join(', ')}`);
  // Only what the measuring can make. null is a row that failed to measure, and the judge says what that means; ingest
  // stops the measuring instead. No upper limit: a false but likely number would pass that too.
  const fits = (row, value) => {
    if (value === null) return !isIngest(row);
    if (row.direction === 'pass') return value === true;
    return Number.isFinite(value) && (isIngest(row) || row.id === 'redactor-throughput-mbps' ? value > 0 : value >= 0);
  };
  const broken = apart.filter(r => !Array.isArray(values[r.id]) || values[r.id].length !== 2 || !values[r.id].every(value => fits(r, value)));
  if (broken.length) refuse(`has impossible values for: ${broken.map(r => r.id).join(', ')}`);
  return values;
}
export function main(path) {
  return withMain(path, ({ rows, baseRows, scratch, about }) => {
    checkRows(baseRows, rows, process.env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')) : {});
    const apart = 'RATCHET_ROWS_RECORD' in process.env ? handedOver(process.env.RATCHET_ROWS_RECORD, rows, about()) : {};
    const { baseline, values, skippedOnMain } = measureRows(rows.filter(r => !Object.hasOwn(apart, r.id)), baseRows, scratch);
    for (const [id, [before, value]] of Object.entries(apart)) { baseline[id] = before; values[id] = value; }
    let ok = true;
    const red = [];
    const baseIds = new Set(baseRows.map(r => r.id));
    const lines = ['| row | metric | main | this PR | budget | delta | status |', '|---|---|---|---|---|---|---|'];
    for (const row of rows.filter(r => r.runner === 'ci')) {
      const hasBase = baseRows.length > 0;
      const before = baseline[row.id];
      const { pass, mainRed } = rowStatus(row, values[row.id], before, hasBase, { inBase: baseIds.has(row.id), skippedOnMain: skippedOnMain.has(row.id) });
      if (mainRed && pass && row.reportOnly !== true && (row.direction !== 'pass' || values[row.id] === true)) red.push(row.id);
      ok &&= pass;
      const limit = budget(row, hasBase && !(mainRed && row.direction !== 'pass') ? before : undefined);
      const delta = Number.isFinite(values[row.id]) && Number.isFinite(before) ? values[row.id] - before : 'n/a';
      // `budget` reads a lost value of main as 0. Then the red line must name the loss, not a limit.
      const lost = before === null && baseIds.has(row.id) && Object.hasOwn(apart, row.id);
      const excess = lost ? NaN : row.direction === 'min' ? limit - values[row.id] : values[row.id] - limit;
      const missing = Object.hasOwn(apart, row.id) ? 'missing measurement. The job property measured this row; run that job again, not only this one.' : 'missing measurement';
      if (!pass) console.error(`${row.id}: ${Number.isFinite(excess) && Number.isFinite(values[row.id]) ? `+${Number(excess.toFixed(3))} ${row.unit ?? 'units'} ${row.direction === 'min' ? 'below floor' : 'over budget'}` : missing}`);
      lines.push(`| ${[row.id, row.metric, hasBase ? (mainRed ? `main red (${before ?? 'MISSING'})` : before) : 'bootstrap', values[row.id], limit, typeof delta === 'number' ? `${delta >= 0 ? '+' : ''}${Number(delta.toFixed(3))}` : delta, !pass ? 'FAIL' : row.reportOnly === true ? 'REPORT ONLY' : 'PASS'].map(cell).join(' | ')} |`);
    }
    for (const row of rows.filter(r => r.runner === 'm1')) lines.push(`| ${[row.id, row.metric, 'pending deploy', 'pending deploy', row.ceiling, 'n/a', 'REPORT ONLY'].map(cell).join(' | ')} |`);
    if (!rows.some(r => r.runner === 'ci')) throw Error('no CI rows');
    if (ok && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `median=${values['redactor-throughput-mbps']}\n`);
    if (red.length) lines.push('', `Main is red on ${red.join(', ')}: this PR passes those rows itself, so they do not block it.`);
    const table = lines.join('\n') + '\n';
    console.log(table);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, table);
    return ok ? 0 : 1;
  });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [first, target, path] = process.argv.slice(2);
  try {
    if (first === 'measure') measure(target, path || 'ratchet/rows.json');
    else process.exitCode = main(first || 'ratchet/rows.json');
  }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}
