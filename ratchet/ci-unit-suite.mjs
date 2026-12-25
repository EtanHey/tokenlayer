import { bunPath } from './bun-path.mjs';
// Discover in an independent checkout, then run the parallel shards and the
// serial phase in separate checkouts so each owns its .local files.
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const SHARDS = 4;
const PHASE_TIMEOUT_MS = 320_000;
const timings = fileURLToPath(new URL('../tests/fixtures/ci-unit-timings.json', import.meta.url));
const serialReasons = JSON.parse(readFileSync(new URL('./ci-unit-serial-files.json', import.meta.url), 'utf8'));
const unitOutput = process.env.RATCHET_UNIT_OUTPUT;
const unitJunit = process.env.RATCHET_UNIT_JUNIT;
const repo = process.cwd();
const local = resolve('.local');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const exec = promisify(execFile);
const measuredTimes = report => report.replace(/\.xml$/, '.weights.json');

function checkout(cwd, head) {
  git('clone', '--quiet', '--template=', '--shared', '--no-tags', '--no-checkout', repo, cwd);
  git('-C', cwd, 'checkout', '--quiet', '--detach', head);
  if (existsSync(join(repo, 'node_modules'))) symlinkSync(join(repo, 'node_modules'), join(cwd, 'node_modules'), 'dir');
  return cwd;
}

async function discoverFiles(cwd, report) {
  // Bun has no list-files flag. Starting with an empty timings table records
  // every discovered file, even empty files or files containing only skips.
  // The impossible name filter keeps test bodies out of this unsharded scan.
  try {
    await exec(bunPath(), ['test', '--no-orphans', '--test-name-pattern=(?!)', '--pass-with-no-tests',
      `--timings=${report}`, '--update-timings'], { cwd, timeout: PHASE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    throw Error(`unit file discovery failed: ${error.stderr || error.message}`);
  }
  const inventory = JSON.parse(readFileSync(report, 'utf8'));
  if (inventory.version !== 1 || !inventory.files || !Object.keys(inventory.files).length) {
    throw Error('missing Bun test file inventory');
  }
  return new Set(Object.keys(inventory.files));
}

const xmlEntities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function verifyCoverage(phase, reports, expected) {
  const actual = new Set();
  for (const { suites } of reports) {
    const files = new Set();
    for (const [, file] of suites.matchAll(/<testsuite\s[^>]*?\sfile="([^"]+)"/g)) {
      files.add(file.replace(/&(amp|lt|gt|quot|apos|#\d+);/g, (_, entity) =>
        xmlEntities[entity] ?? String.fromCodePoint(Number(entity.slice(1)))));
    }
    for (const file of files) {
      if (actual.has(file)) throw Error(`duplicate test file across unit shards: ${file}`);
      actual.add(file);
    }
  }
  const missing = [...expected].filter(file => !actual.has(file)).sort();
  const unexpected = [...actual].filter(file => !expected.has(file)).sort();
  if (missing.length || unexpected.length) {
    throw Error(`unit ${phase} file coverage mismatch (missing: ${missing.join(', ') || 'none'} | unexpected: ${unexpected.join(', ') || 'none'})`);
  }
}

async function runPhase(cwd, label, traceName, report, args) {
  const started = Date.now();
  try {
    // Bun writes this phase's file times to the first table; a shard also reads the weights from a second one.
    const { stderr } = await exec(bunPath(), ['test', '--no-orphans', '--reporter=junit', `--reporter-outfile=${report}`,
      `--timings=${measuredTimes(report)}`, '--update-timings', ...args],
      { cwd, timeout: PHASE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
    const pass = Number([...stderr.matchAll(/^ *(\d+) pass$/gm)].at(-1)?.[1]);
    const suites = readFileSync(report, 'utf8').match(/^<testsuites\b[^>]*>([\s\S]*)<\/testsuites>\s*$/m)?.[1];
    if (!Number.isSafeInteger(pass) || pass < 1 || !suites?.includes('<testcase ')) throw Error('missing test cases or passing count');
    recordTiming(label, traceName, started, pass);
    return { pass, suites };
  } catch (error) {
    recordTiming(label, traceName, started, 'MISSING');
    process.stderr.write(error.stdout ?? '');
    process.stderr.write(error.stderr ?? '');
    throw Error(`unit ${label} failed: ${error.signal ?? error.code ?? error.message}`);
  }
}

function recordTiming(label, traceName, started, count) {
  const elapsed = Date.now() - started;
  console.error(`unit ${label}: ${(elapsed / 1000).toFixed(1)}s, ${count} pass`);
  recordTrace(`${traceName} ${elapsed}ms ${count}pass`);
  if (elapsed > 0.75 * PHASE_TIMEOUT_MS) recordTrace(`warning ${label} took ${(elapsed / 1000).toFixed(1)}s of its ${PHASE_TIMEOUT_MS / 1000}s limit`);
}

function recordTrace(line) {
  const { TOKENLAYER_TEST_TIMING_FILE: trace, TOKENLAYER_CH_TIMING_LABEL: side } = process.env;
  if (trace && (side === 'base' || side === 'candidate')) {
    try { appendFileSync(trace, `${side} ${line}\n`); }
    catch { /* Timing diagnostics do not decide the test verdict. */ }
  }
}

// The table in tests/fixtures ages: Bun gives a file without a weight the median time, so new slow
// files pile up in one shard. Say so, and hand over the times that would refresh the table.
function recordWeights(reports, parallelFiles) {
  try {
    const known = JSON.parse(readFileSync(timings, 'utf8')).files;
    const unknown = [...parallelFiles].filter(file => !Object.hasOwn(known, file)).length;
    if (unknown > 0.1 * parallelFiles.size) recordTrace(`warning ${unknown} of ${parallelFiles.size} parallel test files have no weight in tests/fixtures/ci-unit-timings.json; refresh it from "unit file weights" in this log`);
    const measured = reports.map(report => JSON.parse(readFileSync(measuredTimes(report), 'utf8')).files);
    recordTrace(`weights ${JSON.stringify(Object.assign({}, ...measured))}`);
  } catch { /* Timing diagnostics do not decide the test verdict. */ }
}
async function main() {
  if (!unitOutput || !unitJunit || !existsSync(timings)) throw Error('suite requires output, JUnit and timing paths');
  rmSync(unitJunit, { force: true });
  // A pre-sharding judge can still read this path without retrying the suite
  // after a failed shard. This marker deliberately has no count to parse.
  writeFileSync(unitOutput, 'sharded Bun suite did not complete\n');
  mkdirSync(local, { recursive: true });
  const scratch = mkdtempSync(join(local, 'unit-shards-'));
  try {
    const head = git('rev-parse', 'HEAD');
    const discovered = await discoverFiles(checkout(join(scratch, 'inventory'), head), join(scratch, 'inventory.json'));
    // Intersect with discovery because the base and candidate can have
    // different files. Explicit relative paths retain Bun's exact inventory.
    const serialFiles = new Set([...discovered].filter(file => Object.hasOwn(serialReasons, file)));
    const parallelFiles = new Set([...discovered].filter(file => !serialFiles.has(file)));
    const parallelArgs = [...parallelFiles].map(file => `./${file}`);
    const trees = Array.from({ length: SHARDS }, (_, index) => ({
      cwd: checkout(join(scratch, String(index + 1)), head),
      number: index + 1,
      report: join(scratch, `shard-${index + 1}.xml`),
    }));
    const settled = await Promise.allSettled(trees.map(({ cwd, number, report }) =>
      runPhase(cwd, `shard ${number}/${SHARDS}`, `unit-shard-${number}`, report,
        [`--shard=${number}/${SHARDS}`, `--timings=${timings}`, ...parallelArgs])));
    const serial = serialFiles.size ? [await runPhase(checkout(join(scratch, 'serial'), head),
      'serial', 'unit-serial', join(scratch, 'serial.xml'), [...serialFiles].map(file => `./${file}`))] : [];
    const shards = settled.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    verifyCoverage('parallel', shards, parallelFiles);
    verifyCoverage('serial', serial, serialFiles);
    const reports = [...shards, ...serial];
    const pass = reports.reduce((sum, report) => sum + report.pass, 0);
    writeFileSync(unitJunit, `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test">${reports.map(report => report.suites).join('')}</testsuites>\n`);
    writeFileSync(unitOutput, `${pass} pass\n`);
    recordWeights([...trees.map(tree => tree.report), ...(serialFiles.size ? [join(scratch, 'serial.xml')] : [])], parallelFiles);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
