import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

// Source mutations run only in a newly created scratch copy; no working source is ever edited.
const root = resolve(import.meta.dir, '..');
const out = resolve(process.argv[2] ?? 'docs.local/meter-mutations.json');
const tests = ['tests/dashboard/meter-proofs.test.ts'];
const vendor = 'src/dashboard/overview.js', claude = 'src/usage/claude-meter.ts';
const mutants: [string, string, string, string][] = [
 ['vendor-reset-boundary', vendor, 'const reset = ms(w.resets_at);\n    if (Number.isFinite(reset) && reset <= now)', 'const reset = ms(w.resets_at);\n    if (Number.isFinite(reset) && reset < now)'],
 ['vendor-one-window-only', vendor, 'reset + (Math.floor((now - reset) / length) + 1) * length', 'reset + length'],
 ['vendor-roll-ceil', vendor, 'Math.floor((now - reset) / length)', 'Math.ceil((now - reset) / length)'],
 ['vendor-week-for-every-window', vendor, 'const next = length > 0 ?', 'const next = (length = 7 * D) > 0 ?'],
 ['vendor-no-refill', vendor, 'return { pct: 0, state: "inferred-full"', 'return { pct: 100, state: "inferred-full"'],
 ['vendor-stale-before-reset', vendor, 'const reset = ms(w.resets_at);\n    if (Number.isFinite(reset) && reset <= now)', 'const reset = ms(w.resets_at);\n    if (!lab.stale && Number.isFinite(reset) && reset <= now)'],
 ['vendor-unclamped', vendor, 'Math.max(0, Math.min(100, w.pct))', 'w.pct'],
 ['vendor-unknown-guessed-week', vendor, ': { weekly: 7 * D, daily: D }[w.window] || (w.kind === "weekly" ? 7 * D : null)', ': 7 * D'],
 ['vendor-allowance-old-reset', vendor, 'pct: m.pct, reset_at: m.state === "inferred-full" ? m.reset_at : w.resets_at ?? null', 'pct: m.pct, reset_at: w.resets_at ?? null'],
 ['vendor-inference-labelled-measured', vendor, 'state: "inferred-full", basis: "inferred"', 'state: "inferred-full", basis: "measured"'],
 ['vendor-inferred-binds', vendor, 'const measured = limits.filter((l) => l.m.state === "fresh" && l.m.basis === "measured");', 'const measured = limits;'],
 ['vendor-future-inferred', vendor, 'Number.isFinite(observed) && observed > now + MIN', 'false'],
 ['vendor-future-no-skew', vendor, 'observed > now + MIN) return', 'observed > now) return'],
 ['claude-reset-boundary', claude, 'selected.reset <= now', 'selected.reset < now'],
 ['claude-drop-week-roll', claude, '(Math.floor((now-selected.reset!)/WEEK)+1)*WEEK', 'Math.floor((now-selected.reset!)/WEEK)*WEEK'],
 ['claude-one-week-only', claude, '(Math.floor((now-selected.reset!)/WEEK)+1)*WEEK', 'WEEK'],
 ['claude-no-refill', claude, 'utilization:inferred ? 0 : selected.utilization', 'utilization:selected.utilization'],
 ['recovery-older-wins', claude, 'r.observedAt > header.observedAt', 'r.observedAt < header.observedAt'],
 ['recovery-tie-wins', claude, 'r.observedAt > header.observedAt', 'r.observedAt >= header.observedAt'],
 ['recovery-ignored', claude, 'const r = recoveryMeter(raw, now);', 'const r = null;'],
 ['recovery-future-accepted', claude, 'r.observedAt <= now', 'true'],
 ['summary-disabled-counted', claude, 'accounts.filter(a => a.disabled !== true)', 'accounts'],
 ['summary-inferred-counted-stale', claude, "a.basis !== 'inferred' && a.stale === true", "a.basis === 'inferred' || a.stale === true"],
 ['summary-first-only', claude, 'known.reduce((n,a)=>n+a.left_pct!,0)', 'known[0]!.left_pct!'],
 ['summary-full-count-reversed', claude, 'known.filter(a=>a.left_pct===100)', 'known.filter(a=>a.left_pct===0)'],
];
const hash = (p: string) => createHash('sha256').update(readFileSync(join(root, p))).digest('hex');
const pins = Object.fromEntries([vendor, claude, ...tests].map(p => [p, hash(p)]));
const scratchParent = join(root, 'docs.local', 'meter-mutation-scratch');
mkdirSync(scratchParent, { recursive: true });
const scratch = mkdtempSync(join(scratchParent, 'run-'));
const receipt: any = { schema: 'tokenlayer.meter-mutations.v1', scope: 'isolated source copies; synthetic focused tests; not live proof',
 source_sha256: pins, tests, dispatchPool: 'NOT_RUN: w5 PR A not on main at lane admission; track after merge', results: [], complete: false };
function checkSpace() {
 const s = statfsSync(scratch);
 if (s.bavail * s.bsize < 20 * 1024 ** 3) throw Error('STOP: less than 20 GiB free');
}
async function run() {
 checkSpace();
 const child = Bun.spawn([process.execPath, 'test', ...tests], { cwd: scratch, env: { ...process.env, TZ: 'UTC' }, stdout: 'pipe', stderr: 'pipe' });
 const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
 try {
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const text = stdout + stderr, pass = Number(/\b(\d+) pass\b/.exec(text)?.[1] ?? 0), fail = Number(/\b(\d+) fail\b/.exec(text)?.[1] ?? 0);
  // A syntax/import/crash/timeout is an error, not a killed semantic mutant.
  const errors = /SyntaxError|ReferenceError|TypeError:|Cannot find|Failed to resolve|Timed out|SIGKILL/.test(text);
  return { exit, pass, fail, errors, text, failed_tests: [...text.matchAll(/\(fail\) (.*)/g)].map(m => m[1]!.replace(/ \[.*$/, '')) };
 } finally { clearTimeout(timer); }
}
try {
 cpSync(join(root, 'src'), join(scratch, 'src'), { recursive: true });
 for (const p of tests) { mkdirSync(dirname(join(scratch, p)), { recursive: true }); cpSync(join(root, p), join(scratch, p)); }
 writeFileSync(join(scratch, 'package.json'), '{"type":"module"}\n');
 writeFileSync(join(scratch, 'bunfig.toml'), '[test]\nroot="./tests"\n');
 const baseline = await run();
 receipt.baseline = { exit: baseline.exit, pass: baseline.pass, fail: baseline.fail };
 if (baseline.exit !== 0 || baseline.pass < 3) throw Error('focused baseline failed: ' + baseline.text);
 for (const [id, path, before, after] of mutants) {
  const original = readFileSync(join(scratch, path), 'utf8');
  if (original.split(before).length !== 2) throw Error('mutation anchor must match exactly once: ' + id);
  // One mutation at a time, restoring even if the test invocation fails.
  try {
   // Assignment to a const would test a crash, so explicitly make this one binding mutable in the isolated copy.
   const source = id === 'vendor-week-for-every-window' ? original.replace('const length = n ?', 'let length = n ?') : original;
   writeFileSync(join(scratch, path), source.replace(before, after));
   const r = await run();
   const status = r.errors || r.pass + r.fail !== baseline.pass ? 'ERROR' : r.exit !== 0 && r.fail > 0 ? 'KILLED' : r.exit === 0 ? 'SURVIVED' : 'ERROR';
   receipt.results.push({ id, path, status, exit: r.exit, pass: r.pass, fail: r.fail, failed_tests: r.failed_tests });
   console.log(`${id}: ${status}`);
   if (status === 'ERROR') throw Error('invalid mutation execution: ' + id + '\n' + r.text);
  } finally { writeFileSync(join(scratch, path), original); }
 }
 receipt.killed = receipt.results.filter((r: any) => r.status === 'KILLED').length;
 receipt.survived = receipt.results.filter((r: any) => r.status === 'SURVIVED').length;
 receipt.kill_rate = receipt.killed / mutants.length;
 receipt.complete = true;
} catch (error) { receipt.error = String(error); }
finally {
 receipt.source_unchanged = Object.entries(pins).every(([p, h]) => hash(p) === h);
 mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify(receipt, null, 2) + '\n');
 rmSync(scratch, { recursive: true, force: true }); // only the scratch directory this invocation created
}
console.log(JSON.stringify({ complete: receipt.complete, killed: receipt.killed, survived: receipt.survived, kill_rate: receipt.kill_rate, source_unchanged: receipt.source_unchanged }));
process.exitCode = receipt.complete && receipt.source_unchanged && receipt.survived === 0 ? 0 : 1;
