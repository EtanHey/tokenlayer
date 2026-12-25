import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const runner = resolve("ratchet/ci-unit-suite.mjs");

test("the slowest GitHub machine seen keeps a quarter of the phase limit, and the outer limits hold two full phases and two full suites", () => {
  const seconds = (file: string, pattern: RegExp) => Number(readFileSync(file, "utf8").match(pattern)?.[1]?.replace("_", ""));
  const phase = seconds(runner, /^const PHASE_TIMEOUT_MS = ([\d_]+);/m) / 1000;
  const suite = seconds("ratchet/rows.json", /"id": "unit-tests-pass"[^}]*"timeout_s": (\d+)/);
  const job = seconds(".github/workflows/ci.yml", /^    timeout-minutes: (\d+)/m) * 60;
  // Run 51802487915, attempt 2: a serial phase took 217 s, and main's was stopped at 220 s.
  expect(phase * 0.75).toBeGreaterThanOrEqual(220);
  // Shards, then serial, after about 10 s of listing. A stopped phase must report itself before the row is killed.
  expect(suite).toBeGreaterThanOrEqual(2 * phase + 15);
  // Main's suite, then the PR's, and about 150 s of other steps on that machine.
  expect(job).toBeGreaterThanOrEqual(2 * suite + 150);
});

test("parallel shards and the serial phase preserve Bun's inventory and propagate failures", () => {
  const root = mkdtempSync(join(tmpdir(), "tokenlayer-shard-test-"));
  const cwd = join(root, "repo"), unitOutput = join(root, "unit.txt"), unitJunit = join(root, "unit.xml");
  const bin = join(root, "bin");
  const phaseReceipts = join(root, "phases"), trace = join(root, "trace.txt");
  const indices = Array.from({ length: 8 }, (_, index) => index);
  mkdirSync(join(cwd, "tests"), { recursive: true });
  mkdirSync(bin);
  mkdirSync(phaseReceipts);
  const run = (args: string[], env: Record<string, string> = {}) => Bun.spawnSync(args, {
    cwd, env: { ...process.env, TOKENLAYER_TEST_TIMING_FILE: "", RATCHET_UNIT_OUTPUT: unitOutput, RATCHET_UNIT_JUNIT: unitJunit, ...env },
  });
  const git = (...args: string[]) => expect(run(["git", ...args]).exitCode).toBe(0);
  const commit = () => {
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "test fixture");
  };
  try {
    git("init", "-q", "--template=");
    writeFileSync(join(cwd, "bunfig.toml"), '[test]\nroot = "./tests"\npathIgnorePatterns = ["**/*.property.test.ts"]\n');
    for (const index of indices)
      writeFileSync(join(cwd, "tests", index === 7 ? "7&.test.ts" : `${index}.test.ts`), `import { test } from "bun:test";
        test("case ${index}", () => Bun.write("marker-${index}", "ok"));
        test.skip("optional ${index}", () => {});`);
    // The real suites measure disk space or impose server-startup and decode deadlines.
    const isolatedFiles = [
      "tests/integration/backfill-space.it.test.ts",
      "tests/lib/local-clickhouse-phases.test.ts",
      "tests/metadata/member-pin.test.ts",
    ];
    for (const file of isolatedFiles) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      writeFileSync(join(cwd, file), `import { expect, test } from "bun:test";
        import { existsSync, readdirSync } from "node:fs";
        test("isolated ${file}", () => {
          if (!process.env.PHASE_RECEIPTS) return;
          expect(process.env.BUN_TEST_PHASE).toBe("serial");
          expect(readdirSync(process.env.PHASE_RECEIPTS).sort()).toEqual(["1", "2", "3", "4"]);
          expect(process.cwd()).not.toBe(${JSON.stringify(cwd)});
          expect(existsSync("parallel-phase")).toBe(false);
        });`);
    }
    writeFileSync(join(cwd, "tests", "excluded.property.test.ts"), "throw Error('excluded property file ran');\n");
    writeFileSync(join(cwd, "outside.test.ts"), "throw Error('file outside test root ran');\n");
    commit();
    const serialReport = join(root, "serial.xml");
    expect(run([process.execPath, "test", "--reporter=junit", `--reporter-outfile=${serialReport}`]).exitCode).toBe(0);
    for (const index of indices) rmSync(join(cwd, `marker-${index}`));

    // Mark each shard only after real Bun exits. Each isolated file checks
    // both its phase and that all four parallel subprocesses have finished.
    writeFileSync(join(bin, "bun"), `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    --shard=*)
      export BUN_TEST_PHASE=parallel
      touch parallel-phase || exit "$?"
      "$REAL_BUN" "$@" || exit "$?"
      shard=\${arg#--shard=}
      touch "$PHASE_RECEIPTS/\${shard%/*}"
      exit "$?"
      ;;
  esac
done
export BUN_TEST_PHASE=serial
exec "$REAL_BUN" "$@"
`, { mode: 0o755 });
    const sharded = run(["node", runner], {
      PATH: `${bin}:${process.env.PATH}`, REAL_BUN: process.execPath, PHASE_RECEIPTS: phaseReceipts,
      TOKENLAYER_TEST_TIMING_FILE: trace, TOKENLAYER_CH_TIMING_LABEL: "candidate",
    });
    expect(sharded.exitCode, sharded.stderr.toString()).toBe(0);
    // The run hands over the weights that would refresh its own table, and says that this one is out of date:
    // none of the fixture's eight parallel files is in it.
    const traced = readFileSync(trace, "utf8").trim().split("\n");
    const weights = JSON.parse(traced.find(line => line.startsWith("candidate weights "))?.slice("candidate weights ".length) ?? "{}");
    expect(Object.keys(weights).sort()).toEqual([...indices.map(index => index === 7 ? "tests/7&.test.ts" : `tests/${index}.test.ts`), ...isolatedFiles].sort());
    expect(Object.values(weights).every(Number.isFinite)).toBe(true);
    expect(traced.filter(line => line.startsWith("candidate warning "))).toEqual([expect.stringMatching(/^candidate warning 8 of 8 parallel test files have no weight/)]);
    expect(readFileSync(unitOutput, "utf8")).toContain(`${indices.length + isolatedFiles.length} pass`);
    const cases = (file: string) => [...readFileSync(file, "utf8").matchAll(/<testcase name="([^"]*)"/g)].map(match => match[1]).sort();
    expect(cases(unitJunit)).toEqual(cases(serialReport));
    for (const index of indices) expect(existsSync(join(cwd, `marker-${index}`))).toBe(false);

    // Make the real Bun omit one file only in the scratch shards. Each shard
    // still exits successfully and reports passes, so a count check alone accepts it.
    writeFileSync(join(bin, "bun"), `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    --shard=*) rm tests/0.test.ts; break ;;
  esac
done
exec "$REAL_BUN" "$@"
`, { mode: 0o755 });
    const missing = run(["node", runner], { PATH: `${bin}:${process.env.PATH}`, REAL_BUN: process.execPath });
    expect(missing.exitCode, missing.stderr.toString()).toBe(1);
    expect(missing.stderr.toString()).toContain("missing: tests/0.test.ts");
    expect(existsSync(unitJunit)).toBe(false);
    expect(readFileSync(unitOutput, "utf8")).not.toMatch(/\b\d+ pass\b/);

    writeFileSync(join(cwd, "tests", "0.test.ts"), 'import { test } from "bun:test"; test("failure", () => { throw Error("shard fixture failure"); });\n');
    commit();
    const failed = run(["node", runner]);
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr.toString()).toContain("shard fixture failure");
    expect(existsSync(unitJunit)).toBe(false);
    expect(readFileSync(unitOutput, "utf8")).not.toMatch(/\b\d+ pass\b/);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);
