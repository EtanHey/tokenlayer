import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const runner = resolve("ratchet/ci-unit-suite.mjs");

test("shards preserve Bun's test inventory, isolate working files, and propagate failures", () => {
  const root = mkdtempSync(join(tmpdir(), "tokenlayer-shard-test-"));
  const cwd = join(root, "repo"), unitOutput = join(root, "unit.txt"), unitJunit = join(root, "unit.xml");
  mkdirSync(cwd);
  const run = (args: string[]) => Bun.spawnSync(args, {
    cwd, env: { ...process.env, RATCHET_UNIT_OUTPUT: unitOutput, RATCHET_UNIT_JUNIT: unitJunit },
  });
  const git = (...args: string[]) => expect(run(["git", ...args]).exitCode).toBe(0);
  const commit = () => {
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "test fixture");
  };
  try {
    git("init", "-q", "--template=");
    writeFileSync(join(cwd, "bunfig.toml"), '[test]\npathIgnorePatterns = ["**/*.property.test.ts"]\n');
    for (const index of [0, 1, 2])
      writeFileSync(join(cwd, `${index}.test.ts`), `import { test } from "bun:test";
        test("case ${index}", () => Bun.write("marker-${index}", "ok"));
        test.skip("optional ${index}", () => {});`);
    writeFileSync(join(cwd, "excluded.property.test.ts"), "throw Error('excluded property file ran');\n");
    commit();
    const serialReport = join(root, "serial.xml");
    expect(run(["bun", "test", "--reporter=junit", `--reporter-outfile=${serialReport}`]).exitCode).toBe(0);
    for (const index of [0, 1, 2]) rmSync(join(cwd, `marker-${index}`));

    const sharded = run(["node", runner]);
    expect(sharded.exitCode, sharded.stderr.toString()).toBe(0);
    expect(readFileSync(unitOutput, "utf8")).toContain("3 pass");
    const cases = (file: string) => [...readFileSync(file, "utf8").matchAll(/<testcase name="([^"]*)"/g)].map(match => match[1]).sort();
    expect(cases(unitJunit)).toEqual(cases(serialReport));
    for (const index of [0, 1, 2]) expect(existsSync(join(cwd, `marker-${index}`))).toBe(false);

    writeFileSync(join(cwd, "0.test.ts"), 'import { test } from "bun:test"; test("failure", () => { throw Error("shard fixture failure"); });\n');
    commit();
    const failed = run(["node", runner]);
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr.toString()).toContain("shard fixture failure");
    expect(existsSync(unitJunit)).toBe(false);
    expect(readFileSync(unitOutput, "utf8")).not.toMatch(/\b\d+ pass\b/);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);
