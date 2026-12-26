import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const runner = resolve("ratchet/ci-unit-suite.mjs");

test("the slowest GitHub machine seen keeps a quarter of the phase limit, and the outer limits hold two full phases and two full suites", () => {
  const seconds = (file: string, pattern: RegExp) => Number(readFileSync(file, "utf8").match(pattern)?.[1]?.replace("_", ""));
  const phase = seconds(runner, /^const PHASE_TIMEOUT_MS = ([\d_]+);/m) / 1000;
  const suite = seconds("ratchet/rows.json", /"id": "unit-tests-pass"[^}]*"timeout_s": (\d+)/);
  const { jobs } = Bun.YAML.parse(readFileSync(".github/workflows/ci.yml", "utf8")) as { jobs: Record<string, { "timeout-minutes": number }> };
  const job = jobs.ci!["timeout-minutes"] * 60;
  // Run 51802487915, attempt 2: a serial phase took 217 s, and main's was stopped at 220 s.
  expect(phase * 0.75).toBeGreaterThanOrEqual(220);
  // Shards, then serial, after about 10 s of listing. A stopped phase must report itself before the row is killed.
  expect(suite).toBeGreaterThanOrEqual(2 * phase + 15);
  // The judge of an older base still runs main's suite, then the PR's, and about 150 s of other steps on its machine.
  expect(job).toBeGreaterThanOrEqual(2 * suite + 150);
  // A job with one phase: that phase, and the same allowance.
  for (const name of ["suite-main-parallel", "suite-main-serial", "suite-pr-parallel", "suite-pr-serial"])
    expect(jobs[name]!["timeout-minutes"] * 60).toBeGreaterThanOrEqual(phase + 150);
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

test("the phases of two machines give the judge the same counts as one machine, and a result that does not fit gives none", () => {
  const root = mkdtempSync(join(tmpdir(), "tokenlayer-phase-test-"));
  const cwd = join(root, "repo"), unitOutput = join(root, "unit.txt"), unitJunit = join(root, "unit.xml"), ran = join(root, "ran");
  const node = (args: string[], env: Record<string, string> = {}) => Bun.spawnSync(["node", ...args], {
    cwd, env: { ...process.env, TOKENLAYER_TEST_TIMING_FILE: "", RATCHET_UNIT_OUTPUT: unitOutput, RATCHET_UNIT_JUNIT: unitJunit, TOKENLAYER_CH_TIMING_LABEL: "candidate", RAN: ran, ...env },
  });
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", ...args], { cwd });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    return run.stdout.toString().trim();
  };
  const commit = (message: string) => {
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  const serial = "tests/integration/ttl-drop.it.test.ts", parallel = "tests/archaeology/a.it.test.ts", skipping = "tests/skip&ping.test.ts";
  // Four shards need four files.
  const plain = { "tests/one.test.ts": [1, 0], "tests/two.test.ts": [1, 0] };
  const cases = (name: string, more = "") => `import { appendFileSync } from "node:fs";
    import { describe, test } from "bun:test";
    describe("in & out", () => { test("${name}", () => appendFileSync(process.env.RAN!, "${name}\\n")); });
    test("plain", () => {}); ${more}`;
  // Fresh measurements of the judge's three suite rows from whatever the runner left behind.
  const counts = () => ["unit", "integration"].map((mode) => {
    const run = node([resolve("ratchet/measure.mjs"), mode]);
    return run.exitCode === 0 ? Number(run.stdout.toString()) : null;
  });
  try {
    for (const dir of ["tests/integration", "tests/archaeology"]) mkdirSync(join(cwd, dir), { recursive: true });
    git("init", "-q", "--template=");
    writeFileSync(join(cwd, "bunfig.toml"), '[test]\nroot = "./tests"\n');
    writeFileSync(join(cwd, ".gitignore"), ".local/\n");
    writeFileSync(join(cwd, serial), cases("serial", 'test.todo("later");'));
    writeFileSync(join(cwd, parallel), cases("parallel"));
    writeFileSync(join(cwd, skipping), cases("skipping", 'test.skip("not here", () => {});'));
    for (const file of Object.keys(plain)) writeFileSync(join(cwd, file), 'import { test } from "bun:test"; test("one", () => {});');
    const other = commit("main");
    // Only the PR has this one: each tree has its own list of files.
    writeFileSync(join(cwd, "tests/new.test.ts"), 'import { test } from "bun:test"; test("new", () => {});');
    const head = commit("the PR"), added = { "tests/new.test.ts": [1, 0] };

    const here = node([runner]);
    expect(here.exitCode, here.stderr.toString()).toBe(0);
    const expected = counts();
    expect(expected).toEqual([9, 4]);
    expect(readFileSync(ran, "utf8").trim().split("\n").sort()).toEqual(["parallel", "serial", "skipping"]);

    const records: Record<string, string> = {};
    for (const phase of ["parallel", "serial"]) {
      const file = join(root, `${phase}.json`), run = node([runner, phase, file]);
      expect(run.exitCode, run.stderr.toString()).toBe(0);
      records[phase] = readFileSync(file, "utf8");
    }
    const about = { version: 1, side: "candidate", commit: head };
    const ofMain = { ...plain, [parallel]: [2, 0], [skipping]: [2, 1] };
    expect(JSON.parse(records.parallel!)).toEqual({ ...about, phase: "parallel", pass: 7, files: { ...ofMain, ...added } });
    expect(JSON.parse(records.serial!)).toEqual({ ...about, phase: "serial", pass: 2, files: { [serial]: [2, 0] } });

    const handed = { RATCHET_SUITE_CANDIDATE_PARALLEL: records.parallel!, RATCHET_SUITE_CANDIDATE_SERIAL: records.serial! };
    const base = (phase: string, result: object) => JSON.stringify({ version: 1, side: "base", phase, commit: other, ...result });
    const main = { RATCHET_MEASURE_REF: other, RATCHET_SUITE_BASE_PARALLEL: base("parallel", { pass: 6, files: ofMain }),
      RATCHET_SUITE_BASE_SERIAL: base("serial", { pass: 2, files: { [serial]: [2, 0] } }) };
    rmSync(ran);
    const taken = node([runner], handed), checked = node([runner, "check"], { ...handed, ...main });
    expect(taken.exitCode, taken.stderr.toString()).toBe(0);
    expect(checked.exitCode, checked.stderr.toString()).toBe(0);
    expect(counts()).toEqual(expected);
    expect(existsSync(ran), "a test ran although its result was handed over").toBe(false);

    const change = (patch: object, record = records.parallel!) => JSON.stringify({ ...JSON.parse(record), ...patch });
    const refused = {
      nothing: "",
      "no JSON": "{",
      "the serial result": records.serial!,
      "main's result": change({ side: "base" }),
      "another commit": change({ commit: other }),
      "another format": change({ version: 2 }),
      "a count that is text": change({ pass: "7" }),
      "no count": change({ pass: undefined }),
      "a total that is not the sum of its files": change({ pass: 8 }),
      "tests without files": change({ files: {} }),
      "a negative count": change({ pass: 4, files: { ...ofMain, ...added, [parallel]: [-1, 0] } }),
      "an empty failure": change({ failed: "" }),
    };
    // The PR's tree itself says which files had to run, so these only fail once the judge asks.
    const judged = {
      "a failed phase": JSON.stringify({ ...about, phase: "parallel", failed: "unit shard 1/4 failed: 1" }),
      "a file that did not run": change({ pass: 6, files: ofMain }),
      "a file that is not there": change({ pass: 8, files: { ...ofMain, ...added, "tests/no.test.ts": [1, 0] } }),
    };
    // A red suite on main does not block a PR. A green one that lacks a file of main would be excused in the same way
    // by the judge, so it has to stop here.
    const { [skipping]: _, ...lacking } = ofMain;
    for (const [name, record, exit] of [
      ["a red suite", base("parallel", { failed: "unit shard 1/4 failed: 1" }), 0],
      ["a file of main that did not run", base("parallel", { pass: 4, files: lacking }), 1],
      ["a file that only the PR has", base("parallel", { pass: 7, files: { ...ofMain, ...added } }), 1],
      ["no file at all", base("parallel", { pass: 0, files: {} }), 1],
    ] as const) expect(node([runner, "check"], { ...handed, ...main, RATCHET_SUITE_BASE_PARALLEL: record }).exitCode, `main: ${name}`).toBe(exit);
    for (const [name, record] of Object.entries({ ...refused, ...judged })) {
      const env = { ...handed, RATCHET_SUITE_CANDIDATE_PARALLEL: record };
      expect(node([runner], env).exitCode, name).toBe(1);
      expect(existsSync(unitJunit), name).toBe(false);
      expect(readFileSync(unitOutput, "utf8"), name).not.toMatch(/\b\d+ pass\b/);
      expect(node([runner, "check"], { ...env, ...main }).exitCode, name).toBe(name in refused ? 1 : 0);
    }

    writeFileSync(join(cwd, serial), 'import { test } from "bun:test"; test("red", () => { throw Error("serial fixture failure"); });');
    const red = commit("red"), file = join(root, "red.json"), failed = node([runner, "serial", file]);
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr.toString()).toContain("serial fixture failure");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...about, phase: "serial", commit: red, failed: "unit serial failed: 1" });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 60_000);
