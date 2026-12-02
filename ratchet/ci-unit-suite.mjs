// The same Bun discovery and filters apply to every shard. Each gets an
// independent checkout because some tests check the contents of .local.
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const SHARDS = 4;
const SHARD_TIMEOUT_MS = 220_000;
const timings = fileURLToPath(new URL('../tests/fixtures/ci-unit-timings.json', import.meta.url));
const unitOutput = process.env.RATCHET_UNIT_OUTPUT;
const unitJunit = process.env.RATCHET_UNIT_JUNIT;
const repo = process.cwd();
const local = resolve('.local');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const exec = promisify(execFile);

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
    await exec('bun', ['test', '--no-orphans', '--test-name-pattern=(?!)', '--pass-with-no-tests',
      `--timings=${report}`, '--update-timings'], { cwd, timeout: SHARD_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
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

function verifyCoverage(shards, expected) {
  const actual = new Set();
  for (const { suites } of shards) {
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
    throw Error(`unit shard file coverage mismatch (missing: ${missing.join(', ') || 'none'} | unexpected: ${unexpected.join(', ') || 'none'})`);
  }
}

async function runShard(cwd, number, report) {
  const started = Date.now();
  try {
    const { stderr } = await exec('bun', ['test', '--no-orphans', `--shard=${number}/${SHARDS}`, `--timings=${timings}`,
      '--reporter=junit', `--reporter-outfile=${report}`], { cwd, timeout: SHARD_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
    const pass = Number([...stderr.matchAll(/^ *(\d+) pass$/gm)].at(-1)?.[1]);
    const suites = readFileSync(report, 'utf8').match(/^<testsuites\b[^>]*>([\s\S]*)<\/testsuites>\s*$/m)?.[1];
    if (!Number.isSafeInteger(pass) || pass < 1 || !suites?.includes('<testcase ')) throw Error('missing test cases or passing count');
    recordTiming(number, started, pass);
    return { pass, suites };
  } catch (error) {
    recordTiming(number, started, 'MISSING');
    process.stderr.write(error.stdout ?? '');
    process.stderr.write(error.stderr ?? '');
    throw Error(`unit shard ${number} failed: ${error.signal ?? error.code ?? error.message}`);
  }
}

function recordTiming(number, started, count) {
  const elapsed = Date.now() - started;
  console.error(`unit shard ${number}/${SHARDS}: ${(elapsed / 1000).toFixed(1)}s, ${count} pass`);
  const { TOKENLAYER_TEST_TIMING_FILE: trace, TOKENLAYER_CH_TIMING_LABEL: side } = process.env;
  if (trace && (side === 'base' || side === 'candidate')) {
    try { appendFileSync(trace, `${side} unit-shard-${number} ${elapsed}ms ${count}pass\n`); }
    catch { /* Timing diagnostics do not decide the test verdict. */ }
  }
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
    const expected = await discoverFiles(checkout(join(scratch, 'inventory'), head), join(scratch, 'inventory.json'));
    const trees = Array.from({ length: SHARDS }, (_, index) => ({
      cwd: checkout(join(scratch, String(index + 1)), head),
      number: index + 1,
      report: join(scratch, `shard-${index + 1}.xml`),
    }));
    const settled = await Promise.allSettled(trees.map(({ cwd, number, report }) => runShard(cwd, number, report)));
    const shards = settled.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    verifyCoverage(shards, expected);
    const pass = shards.reduce((sum, shard) => sum + shard.pass, 0);
    writeFileSync(unitJunit, `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test">${shards.map(shard => shard.suites).join('')}</testsuites>\n`);
    writeFileSync(unitOutput, `${pass} pass\n`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
