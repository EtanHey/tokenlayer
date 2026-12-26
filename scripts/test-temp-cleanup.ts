import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statfsSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

type Options = { command?: string[]; parent?: string; minimum?: number; quiet?: boolean; cwd?: string; onStderr?: (text: string) => void };
/** One suite run, outside Bun's test runner: no nested full-suite load. */
export async function auditSuite(options: Options = {}) {
  const parent = options.parent ?? (process.env.CI && process.platform === 'linux' ? '/tmp' : resolve('docs.local/temp-cleanup'));
  mkdirSync(parent, { recursive: true });
  const scratch = mkdtempSync(join(parent, 'tl-'));
  try {
    const child = Bun.spawn(options.command ?? [process.execPath, 'test'], {
      cwd: options.cwd,
      env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch },
      stdout: options.quiet ? 'ignore' : 'inherit', stderr: 'pipe',
    });
    let stderr = '';
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr) {
      stderr += decoder.decode(chunk, { stream: true });
      options.onStderr?.(stderr);
    }
    stderr += decoder.decode();
    const code = await child.exited;
    if (!options.quiet) process.stderr.write(stderr);
    const entries = readdirSync(scratch);
    const passed = Number([...stderr.matchAll(/^ *(\d+) pass\b/gm)].at(-1)?.[1] ?? 0);
    if (code !== 0 || child.signalCode || passed < (options.minimum ?? 1000) || entries.length) {
      throw Error(`TMPDIR audit: exit=${code}, passed=${passed}, leftover=${JSON.stringify(entries)}\n${stderr}`);
    }
    return { passed };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

function reportedFiles(report: string) {
  const xml = readFileSync(report, 'utf8');
  if (!/<testsuites\b[^>]*>[\s\S]*<testcase\b[\s\S]*<\/testsuites>\s*$/.test(xml)) throw Error('incomplete JUnit report');
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  const files: string[] = [];
  // Nested describe blocks repeat their parent file. Only outer suites count.
  let depth = 0;
  for (const [tag] of xml.matchAll(/<\/?testsuite\b[^>]*>/g)) {
    if (tag.startsWith('</')) { depth--; continue; }
    if (!depth) {
      const file = tag.match(/\sfile="([^"]+)"/)?.[1];
      if (!file) throw Error('JUnit suite without a file');
      files.push(file.replace(/&(amp|lt|gt|quot|apos|#\d+);/g, (_, key) =>
        entities[key] ?? String.fromCodePoint(Number(key.slice(1)))));
    }
    if (!tag.endsWith('/>')) depth++;
  }
  if (depth || !files.length) throw Error('missing JUnit suites');
  return files;
}

type Part = Options & { label: string; report: string; command: string[] };
export async function auditParts(expected: string[], parts: Part[], minimum: number, running = new Map<string, string>()) {
  if (!expected.length) throw Error('empty test phase');
  const results = await Promise.allSettled(parts.map(async part => {
    try {
      running.set(part.label, '');
      const { passed } = await auditSuite({ ...part, minimum: 1, onStderr: text => running.set(part.label, text) });
      return { passed, files: reportedFiles(part.report) };
    } catch (error) { throw Error(`${part.label}: ${error}`); }
    finally { running.delete(part.label); }
  }));
  const failures = results.filter(result => result.status === 'rejected');
  if (failures.length) throw Error(failures.map(result => result.reason).join('\n'));
  const remaining = new Set(expected);
  let total = 0;
  for (const result of results) {
    if (result.status !== 'fulfilled') continue;
    total += result.value.passed;
    for (const file of result.value.files) {
      if (!remaining.delete(file)) throw Error(`duplicate or unexpected file: ${file}`);
    }
  }
  if (remaining.size) throw Error(`missing files: ${[...remaining].join(', ')}`);
  if (total < minimum) throw Error(`${total} passed, minimum ${minimum}`);
  return total;
}

export function checkScratch(peak: number, free: number, running: Map<string, string>) {
  // Limit actual RAM separately from the capacity seen by ClickHouse's space checks.
  if (peak >= 4 * 1024 ** 3 || free < 128 * 1024 ** 2) {
    try {
      writeFileSync(2, 'Test tmpfs reached its 4 GiB usage limit or has less than 128 MiB free. Stopping the job.\n');
      for (const [label, text] of running) {
        const tail = text.trimEnd().split('\n').slice(-40).join('\n');
        writeFileSync(2, `${label}\n${tail}\n`);
      }
    } finally { process.exit(1); }
  }
}

/** Keep the scratch monitor and the suite on the same live shard map. */
export async function auditMonitoredParts(files: string[], parts: Part[], minimum: number,
  sample?: (running: Map<string, string>) => void) {
  const running = new Map<string, string>();
  const monitor = sample ? setInterval(() => sample(running), 250) : undefined;
  try { return await auditParts(files, parts, minimum, running); }
  finally { clearInterval(monitor); }
}

async function auditPhase(phase: 'parallel' | 'serial') {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const memory = process.env.CI && process.platform === 'linux' && process.env.TEST_SCRATCH;
  const root = memory || resolve('.local');
  mkdirSync(root, { recursive: true });
  let peak = 0;
  const sample = (running: Map<string, string>) => {
    const { blocks, bsize, bavail } = statfsSync(root);
    peak = Math.max(peak, (blocks - bavail) * bsize);
    checkScratch(peak, bavail * bsize, running);
    return blocks * bsize;
  };
  if (memory) console.log('/dev/shm capacity (bytes)', sample(new Map()));
  const scratch = mkdtempSync(join(root, 'cleanup-'));
  const timing = join(scratch, 'starts.jsonl');
  if (memory) process.env.TOKENLAYER_CH_TIMING_FILE = timing;
  const checkout = (name: string) => {
    const cwd = join(scratch, name);
    execFileSync('git', ['clone', '--quiet', '--template=', '--shared', '--no-tags', '--no-checkout', process.cwd(), cwd]);
    execFileSync('git', ['-C', cwd, 'checkout', '--quiet', '--detach', head]);
    symlinkSync(resolve('node_modules'), join(cwd, 'node_modules'), 'dir');
    return cwd;
  };
  try {
    const inventory = join(scratch, 'inventory.json');
    const cwd = checkout('inventory');
    execFileSync(process.execPath, ['test', '--no-orphans', '--test-name-pattern=(?!)', '--pass-with-no-tests',
      `--timings=${inventory}`, '--update-timings'], { cwd, stdio: 'inherit' });
    const discovered = JSON.parse(readFileSync(inventory, 'utf8'));
    if (discovered.version !== 1 || !discovered.files) throw Error('missing Bun inventory');
    const serial = JSON.parse(readFileSync('ratchet/ci-unit-serial-files.json', 'utf8'));
    const files = Object.keys(discovered.files).filter(file => Object.hasOwn(serial, file) === (phase === 'serial'));
    const parts = Array.from({ length: phase === 'parallel' ? 4 : 1 }, (_, index) => {
      const report = join(scratch, `${index}.xml`);
      const shard = phase === 'parallel' ? [`--shard=${index + 1}/4`, `--timings=${resolve('tests/fixtures/ci-unit-timings.json')}`] : [];
      // Keep auditSuite's private /tmp directories. Git stops at a tmpfs boundary
      // with a different diagnostic, which the outside-repository guard rejects.
      return { label: phase === 'parallel' ? `shard ${index + 1}` : phase, cwd: checkout(String(index)), report,
        command: [process.execPath, 'test', '--no-orphans', '--reporter=junit', `--reporter-outfile=${report}`,
          ...shard, ...files.map(file => './' + file)] };
    });
    // Keep the old floor on the large group alone. The serial files have over 150 test declarations.
    const total = await auditMonitoredParts(files, parts, phase === 'parallel' ? 1000 : 100, memory ? sample : undefined);
    console.log(`${phase}: ${total} pass across ${files.length} files`);
  } finally {
    if (memory) console.log('/dev/shm sampled peak used (bytes)', peak);
    if (existsSync(timing)) {
      const starts = readFileSync(timing, 'utf8').trim().split('\n').flatMap(line => {
        try { const row = JSON.parse(line); return row.phase === 'ready' ? [row.ms] : []; }
        catch { return []; }
      }).sort((a, b) => a - b);
      console.log('ClickHouse starts', starts.length, 'median ms', starts[Math.floor(starts.length / 2)]);
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const phase = process.argv[2];
    if (!phase) await auditSuite();
    else if (phase === 'parallel' || phase === 'serial') await auditPhase(phase);
    else throw Error(`unknown phase: ${phase}`);
  }
  catch (error) { process.stderr.write(String(error) + '\n'); process.exitCode = 1; }
}
