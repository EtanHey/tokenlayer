import { bunPath } from './bun-path.mjs';
// Discover in an independent checkout, then run the parallel shards and the
// serial phase in separate checkouts so each owns its .local files.
//
// No argument: run both phases here, one after the other. CI spreads them over six machines instead, three per tree:
//   parallel|browser|serial-rest <record file>   one phase of the tree in the current directory; its result goes to the file
//   check                                        the results handed to this process are whole and about the right commits
// `browser` and `serial-rest` are the two halves of the serial phase. `serial` still runs all of it, for a workflow
// from before the halves.
// With those results in RATCHET_SUITE_<BASE|CANDIDATE>_<PARALLEL|BROWSER|SERIAL_REST>, no argument means: take this
// tree's results instead of running them. A result that is missing or does not fit is never a pass.
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const SHARDS = 4;
const PHASE_TIMEOUT_MS = 320_000;
const SIDES = ['base', 'candidate'];
// Half of the serial group's time, and it grows with every page. It has a machine of its own; every other serial
// file, a new one too, is in the rest.
const BROWSER_FILE = 'tests/dashboard/tools-render.test.ts';
const HALVES = ['browser', 'serial-rest'];
const PHASES = ['parallel', 'serial', ...HALVES];
// Linux takes at most 128 KiB in one environment variable.
const RECORD_LIMIT = 120_000;
const timings = fileURLToPath(new URL('../tests/fixtures/ci-unit-timings.json', import.meta.url));
const serialReasons = JSON.parse(readFileSync(new URL('./ci-unit-serial-files.json', import.meta.url), 'utf8'));
const unitOutput = process.env.RATCHET_UNIT_OUTPUT;
const unitJunit = process.env.RATCHET_UNIT_JUNIT;
const side = process.env.TOKENLAYER_CH_TIMING_LABEL;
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
const fromXml = text => text.replace(/&(amp|lt|gt|quot|apos|#\d+);/g, (_, entity) =>
  xmlEntities[entity] ?? String.fromCodePoint(Number(entity.slice(1))));
const toXml = text => text.replace(/[&<>"']/g, char => `&#${char.codePointAt(0)};`);

// Every file in a report with its [passed, skipped] test cases, counted as measure.mjs counts them.
function countCases(suites) {
  const files = {};
  for (const [, file] of suites.matchAll(/<testsuite\s[^>]*?\sfile="([^"]+)"/g)) files[fromXml(file)] ??= [0, 0];
  for (const [, attrs, body] of suites.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const cases = files[fromXml(attrs.match(/\bfile="([^"]*)"/)?.[1] ?? '')];
    if (!cases) throw Error('a test case names no reported file');
    if (!body || !/<(skipped|failure|error)\b/.test(body)) cases[0]++;
    else if (/<skipped\b(?![^>]*\bmessage="TODO")/.test(body)) cases[1]++;
  }
  return files;
}

// The part of a JUnit report that measure.mjs reads, from the counts that another machine handed over.
function reportFrom(files) {
  return Object.entries(files).map(([name, [pass, skip]]) => {
    const file = `file="${toXml(name)}"`;
    return `<testsuite name="${toXml(name)}" ${file}>${`<testcase ${file} />`.repeat(pass)}${`<testcase ${file}><skipped /></testcase>`.repeat(skip)}</testsuite>`;
  }).join('');
}

function verifyCoverage(phase, reports, expected) {
  const actual = new Set();
  for (const { files } of reports) {
    for (const file of Object.keys(files)) {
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

async function runPart(cwd, label, traceName, report, args) {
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
    return { pass, suites, files: countCases(suites), report };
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
  // On the page of the run as well, so that a growing phase is seen before it is cut off.
  if (elapsed >= 0.8 * PHASE_TIMEOUT_MS && process.env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- Unit suite: ${label} on ${side === 'base' ? 'main' : 'the PR'} took ${(elapsed / 1000).toFixed(1)}s, `
        + `${Math.floor(100 * elapsed / PHASE_TIMEOUT_MS)}% of its ${PHASE_TIMEOUT_MS / 1000}s limit. At the limit it is cut off and the run is red.\n`);
    } catch { /* Timing diagnostics do not decide the test verdict. */ }
  }
}

function recordTrace(line) {
  const trace = process.env.TOKENLAYER_TEST_TIMING_FILE;
  if (trace && SIDES.includes(side)) {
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
    const measured = reports.map(({ report }) => JSON.parse(readFileSync(measuredTimes(report), 'utf8')).files);
    recordTrace(`weights ${JSON.stringify(Object.assign({}, ...measured))}`);
  } catch { /* Timing diagnostics do not decide the test verdict. */ }
}

async function discover(scratch, head, prepare = () => {}) {
  const cwd = checkout(join(scratch, 'inventory'), head);
  prepare(cwd, head);
  const discovered = await discoverFiles(cwd, join(scratch, 'inventory.json'));
  // Intersect with discovery because the base and candidate can have
  // different files. Explicit relative paths retain Bun's exact inventory.
  const serial = new Set([...discovered].filter(file => Object.hasOwn(serialReasons, file)));
  const pick = (files, wanted) => new Set([...files].filter(wanted));
  return { parallel: pick(discovered, file => !serial.has(file)), serial,
    browser: pick(serial, file => file === BROWSER_FILE), 'serial-rest': pick(serial, file => file !== BROWSER_FILE) };
}

// Every part of a phase finishes before one failure counts, so a red run names all of them.
async function runPhase(phase, scratch, head, files) {
  const paths = [...files].map(file => `./${file}`);
  const parts = phase === 'parallel'
    ? Array.from({ length: SHARDS }, (_, index) => ({ name: String(index + 1), label: `shard ${index + 1}/${SHARDS}`,
      trace: `unit-shard-${index + 1}`, args: [`--shard=${index + 1}/${SHARDS}`, `--timings=${timings}`, ...paths] }))
    : files.size ? [{ name: phase, label: phase, trace: `unit-${phase}`, args: paths }] : [];
  const trees = parts.map(part => ({ ...part, cwd: checkout(join(scratch, part.name), head) }));
  const settled = await Promise.allSettled(trees.map(({ cwd, name, label, trace, args }) =>
    runPart(cwd, label, trace, join(scratch, `${name}.xml`), args)));
  return () => {
    const reports = settled.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    verifyCoverage(phase, reports, files);
    return reports;
  };
}

const variable = (tree, phase) => `RATCHET_SUITE_${tree}_${phase}`.toUpperCase().replaceAll('-', '_');
// The phases that make up a suite in the results of this run, or none when nothing is handed over. One name of a
// half, even an empty one, on either tree means that both trees owe both halves.
function handedPhases() {
  const named = phase => SIDES.some(tree => variable(tree, phase) in process.env);
  if (HALVES.some(named)) {
    if (named('serial')) throw Error('results of the whole serial phase and of its halves');
    return ['parallel', ...HALVES];
  }
  return ['parallel', 'serial'].some(named) ? ['parallel', 'serial'] : [];
}
const sum =reports => reports.reduce((total, { pass }) => total + pass, 0);

// One phase's result from the job that ran it. Throws unless it is whole and about this commit.
function handedOver(tree, phase, commit) {
  const text = process.env[variable(tree, phase)];
  if (!text) throw Error(`no ${phase} result for ${tree}`);
  const record = JSON.parse(text);
  if (record.version !== 1 || record.side !== tree || record.phase !== phase || record.commit !== commit) {
    throw Error(`the ${phase} result for ${tree} is about ${record.side} ${record.phase} ${record.commit}, not ${commit}`);
  }
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const whole = 'failed' in record ? typeof record.failed === 'string' && record.failed !== ''
    : count(record.pass) && record.files !== null && typeof record.files === 'object'
      && Object.values(record.files).every(cases => Array.isArray(cases) && cases.length === 2 && cases.every(count))
      && record.pass === Object.values(record.files).reduce((total, [pass]) => total + pass, 0)
      && (record.pass > 0) === (Object.keys(record.files).length > 0);
  if (!whole) throw Error(`the ${phase} result for ${tree} is not whole`);
  return record;
}

async function inScratch(work) {
  mkdirSync(local, { recursive: true });
  const scratch = mkdtempSync(join(local, 'unit-shards-'));
  try { return await work(scratch, git('rev-parse', 'HEAD')); }
  finally { rmSync(scratch, { recursive: true, force: true }); }
}

async function runOnePhase(phase, target) {
  if (!target || !SIDES.includes(side) || !existsSync(timings)) throw Error('a phase requires a record file, a side and the timings');
  await inScratch(async (scratch, commit) => {
    const write = result => {
      const text = JSON.stringify({ version: 1, side, phase, commit, ...result });
      if (Buffer.byteLength(text) > RECORD_LIMIT) throw Error(`the ${phase} result is over ${RECORD_LIMIT} bytes`);
      writeFileSync(target, text);
    };
    try {
      const files = (await discover(scratch, commit))[phase];
      const reports = (await runPhase(phase, scratch, commit, files))();
      write({ pass: sum(reports), files: Object.assign({}, ...reports.map(report => report.files)) });
      recordWeights(reports, phase === 'parallel' ? files : new Set());
    } catch (error) {
      write({ failed: error.message.slice(0, 2000) || 'no message' });
      throw error;
    }
  });
}

async function runSuite() {
  if (!unitOutput || !unitJunit || !existsSync(timings)) throw Error('suite requires output, JUnit and timing paths');
  rmSync(unitJunit, { force: true });
  // A pre-sharding judge can still read this path without retrying the suite
  // after a failed shard. This marker deliberately has no count to parse.
  writeFileSync(unitOutput, 'sharded Bun suite did not complete\n');
  await inScratch(async (scratch, head) => {
    const files = await discover(scratch, head);
    const handed = handedPhases();
    let reports;
    if (handed.length) {
      reports = handed.map(phase => {
        const record = handedOver(side, phase, head);
        if (record.failed) throw Error(`unit ${phase} failed on its own machine: ${record.failed}`);
        // Which files had to run is decided here, from the tree itself, not by the job that ran them.
        verifyCoverage(phase, [record], files[phase]);
        console.error(`unit ${phase}: ${record.pass} pass on its own machine`);
        return { pass: record.pass, suites: reportFrom(record.files) };
      });
    } else {
      const parallel = await runPhase('parallel', scratch, head, files.parallel);
      const serial = await runPhase('serial', scratch, head, files.serial);
      reports = [...parallel(), ...serial()];
      recordWeights(reports, files.parallel);
    }
    writeFileSync(unitJunit, `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test">${reports.map(report => report.suites).join('')}</testsuites>\n`);
    writeFileSync(unitOutput, `${sum(reports)} pass\n`);
  });
}

// Loading a test file needs the packages of its own commit; a checkout only links those of the current tree.
function ownPackages(cwd, commit) {
  if (!git('diff', '--name-only', 'HEAD', commit, '--', 'package.json', 'bun.lock')) return;
  rmSync(join(cwd, 'node_modules'), { force: true });
  execFileSync(bunPath(), ['install', '--frozen-lockfile'], { cwd, stdio: 'ignore' });
}

// The judge reads a failed suite on main as "main is red", and that does not block a PR. A result that never
// arrived, or a green one that lacks files of main, must not pass for that, so the workflow asks for this check
// before it starts the judge. A PR's own result with missing files fails later, in the judge's suite row.
async function checkHandedOver() {
  const commits = { base: git('rev-parse', '--verify', `${process.env.RATCHET_MEASURE_REF}^{commit}`), candidate: git('rev-parse', 'HEAD') };
  const phases = handedPhases(), green = [];
  if (!phases.length) throw Error('no result was handed over');
  for (const tree of SIDES) for (const phase of phases) {
    const record = handedOver(tree, phase, commits[tree]);
    if (tree === 'base' && !record.failed) green.push(record);
    console.error(`${tree} ${phase}: ${record.failed ? 'failed' : `${record.pass} pass`} at ${commits[tree]}`);
  }
  if (green.length) await inScratch(async scratch => {
    const files = await discover(scratch, commits.base, ownPackages);
    for (const record of green) verifyCoverage(record.phase, [record], files[record.phase]);
  });
}

const [mode, target] = process.argv.slice(2);
try {
  if (mode === undefined) await runSuite();
  else if (mode === 'check') await checkHandedOver();
  else if (PHASES.includes(mode)) await runOnePhase(mode, target);
  else throw Error(`unknown mode: ${mode}`);
} catch (error) { console.error(error.message); process.exitCode = 1; }
