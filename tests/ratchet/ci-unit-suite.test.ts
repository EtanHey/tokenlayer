import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const runner = resolve("ratchet/ci-unit-suite.mjs");

test("shards preserve Bun's test inventory, isolate working files, and propagate failures", () => {
  const root = mkdtempSync(join(tmpdir(), "tokenlayer-shard-test-"));
  const cwd = join(root, "repo"), unitOutput = join(root, "unit.txt"), unitJunit = join(root, "unit.xml");
  const bin = join(root, "bin");
  const indices = Array.from({ length: 8 }, (_, index) => index);
  mkdirSync(join(cwd, "tests"), { recursive: true });
  mkdirSync(bin);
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
    writeFileSync(join(cwd, "tests", "excluded.property.test.ts"), "throw Error('excluded property file ran');\n");
    writeFileSync(join(cwd, "outside.test.ts"), "throw Error('file outside test root ran');\n");
    commit();
    const serialReport = join(root, "serial.xml");
    expect(run(["bun", "test", "--reporter=junit", `--reporter-outfile=${serialReport}`]).exitCode).toBe(0);
    for (const index of indices) rmSync(join(cwd, `marker-${index}`));

    const sharded = run(["node", runner]);
    expect(sharded.exitCode, sharded.stderr.toString()).toBe(0);
    expect(readFileSync(unitOutput, "utf8")).toContain("8 pass");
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
