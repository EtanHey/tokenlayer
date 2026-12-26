import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `bun test` (the unit suite) sees only bunfig's root, minus its ignored patterns. Any other test file runs only if a
// workflow names it, directly or through a package script. Only commands that surely run count: anything this file
// cannot decide simply is "not run", so a mistake here is a loud failure and never a silent pass.
const bunfig = Bun.TOML.parse(readFileSync("bunfig.toml", "utf8")) as { test: { root: string; pathIgnorePatterns: string[] } };
const root = `${bunfig.test.root.replace(/^\.\//, "")}/`;
const ignored = (file: string) => bunfig.test.pathIgnorePatterns.some((pattern) => new Bun.Glob(pattern).match(file));
function readWorkflows(dir: string) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
    .map((entry) => readFileSync(join(dir, entry.name), "utf8"));
}
const workflows = readWorkflows(".github/workflows");
const packageScripts: Record<string, string> = JSON.parse(readFileSync("package.json", "utf8")).scripts;

/** The commands of a script from its start up to the first one that is not plain, such as `||`, `if`, `exit` or quoted text. */
function plainCommands(script: string) {
  const found: string[] = [];
  const lines = script.replace(/\\\n/g, " ").split("\n").map((line) => line.replace(/(^|\s)#.*/, "").trim()).filter(Boolean);
  for (const [index, code] of lines.entries()) {
    // A failed left side skips the test. Only a final, standalone && chain must return that failure.
    if (code.includes("|") || (code.includes("&&") && (code.includes(";") || index !== lines.length - 1))) return found;
    for (const part of code.split(/&&|;/)) {
      const command = part.trim().replace(/\s+/g, " ").replace(/^(\w+=[\w./-]* )+/, "");
      if (command && !/^(bun|node|python3|echo|mkdir)( ([\w@.,:=/*-]+|"[\w@.,:=/*-]+"))*$/.test(command)) return found;
      if (command) found.push(command);
    }
  }
  return found;
}

/** What a pull request runs: `run` steps, unless their job or step has a key that can skip, excuse or redirect them. */
function workflowCommands(yaml: string) {
  type Part = Record<string, unknown> & { steps?: Part[]; run?: unknown };
  const { on, defaults, jobs } = Bun.YAML.parse(yaml) as { on: unknown; defaults?: unknown; jobs: Record<string, Part> };
  const triggers = typeof on === "string" ? { [on]: null } : Array.isArray(on) ? Object.fromEntries(on.map((name) => [name, null])) : on as object;
  if (defaults || !("pull_request" in triggers)) return [];
  const { types = ["synchronize"], ...filters } = (triggers.pull_request ?? {}) as { types?: string[] };
  if (!types.includes("synchronize") || Object.keys(filters).length) return [];
  const sure = (part: Part) => !["if", "needs", "continue-on-error", "defaults", "shell", "working-directory"].some((key) => key in part);
  return Object.values(jobs).filter(sure).flatMap((job) => job.steps ?? []).filter(sure).flatMap((step) => plainCommands(String(step.run ?? "")));
}

function notRun(files: string[], ci = workflows, scripts = packageScripts, serial: string[] = []) {
  const named = new Set<string>(), followed = new Set<string>();
  const follow = (command: string) => {
    const script = command.match(/^bun run ([\w:-]+)$/)?.[1];
    if (script && !followed.has(script)) {
      followed.add(script);
      plainCommands(scripts[script] ?? "").forEach(follow);
    }
    // Without `./` Bun filters inside its root; without the flag it still ignores bunfig's patterns.
    const call = command.match(/^bun test( --path-ignore-patterns "\*\*\/node_modules\/\*\*")?((?: \.\/[\w./-]+)+)$/);
    for (const word of call?.[2]!.trim().split(" ") ?? []) if (call![1] || !ignored(word.slice(2))) named.add(word.slice(2));
  };
  ci.flatMap(workflowCommands).forEach(follow);
  const missed = files.filter((file) => !named.has(file) && (!file.startsWith(root) || ignored(file)));
  return missed.concat(serial.filter((file) => !files.includes(file) || !file.startsWith(root) || ignored(file)));
}

function trackedTests(cwd: string) {
  const listed = Bun.spawnSync(["git", "ls-files", "-z"], { cwd, env: process.env });
  expect(listed.exitCode).toBe(0);
  return listed.stdout.toString().split("\0").filter((file) => /[._](test|spec)\.[cm]?[jt]sx?$/.test(file));
}

test("a stale serial test is reported by name", () => {
  expect(notRun(["tests/new.test.ts"], [], {}, ["tests/old.test.ts"])).toEqual(["tests/old.test.ts"]);
});

test("CI runs every tracked test file", () => {
  const files = trackedTests(process.cwd());
  expect(files).toContain("tests/ratchet/test-files-run.test.ts");
  expect(workflows.flatMap(workflowCommands)).toEqual(expect.arrayContaining(["bun scripts/test-temp-cleanup.ts parallel", "bun scripts/test-temp-cleanup.ts serial"]));
  const serial = Object.keys(JSON.parse(readFileSync("ratchet/ci-unit-serial-files.json", "utf8")));
  expect(notRun(files, workflows, packageScripts, serial), "Check stale serial entries and tests missing from CI.").toEqual([]);
});

const property = "tests/property/ship.property.test.ts", outside = "ratchet/new.test.ts";
const workflow = (step: object, job: object = {}, on: unknown = ["pull_request"]) => [Bun.YAML.stringify({ on, jobs: { ci: { ...job, steps: [step] } } }, null, 2)];

test("a file outside the root and an ignored one count as run only when a workflow names them", () => {
  expect(notRun(["tests/new.test.ts", property])).toEqual([]);
  expect(notRun([outside, "tests/new.property.test.ts"])).toEqual([outside, "tests/new.property.test.ts"]);
  for (const run of [`bun test ./${outside}`, `echo a # b\nbun test ./${outside} # c`, `mkdir -p x && bun test ./${outside}`, `N=1 bun test ./tests/a.test.ts \\\n  ./${outside}`])
    expect(notRun([outside], workflow({ run })), run).toEqual([]);
  const chain = { a: "bun run b", b: `bun run a; bun test ./${outside}` };
  expect(notRun([outside], workflow({ run: "bun run a" }), chain)).toEqual([]);
});

const run = `bun test ./${outside}`;
test("inventory keeps test paths that Git quotes", () => {
  const dir = mkdtempSync(join(tmpdir(), "inventory-"));
  try {
    const file = "שלום.test.ts";
    writeFileSync(join(dir, file), "");
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: dir, env: process.env });
    expect(git("init", "--quiet").exitCode).toBe(0);
    expect(git("config", "core.quotePath", "true").exitCode).toBe(0);
    expect(git("add", "--", file).exitCode).toBe(0);
    expect(notRun(trackedTests(dir), [])).toEqual([file]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("inventory ignores a retired workflow and reads both YAML extensions", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflows-"));
  try {
    writeFileSync(join(dir, "old.yml.bak"), workflow({ run })[0]);
    writeFileSync(join(dir, "a.yml"), workflow({ run: "bun test ./a.test.ts" })[0]);
    writeFileSync(join(dir, "b.yaml"), workflow({ run: "bun test ./b.test.ts" })[0]);
    expect(notRun([outside, "a.test.ts", "b.test.ts"], readWorkflows(dir))).toEqual([outside]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

for (const [name, ci] of Object.entries({
  "a failed && chain followed by a successful line": workflow({ run: `node missing.js && ${run}\necho done` }),
  "a failed && chain followed by a semicolon": workflow({ run: `node missing.js && ${run}; echo done` }),
  "a YAML comment at the end of a line": [`on: pull_request\njobs:\n  ci:\n    steps:\n      - run: true # ${run}\n`],
  "a shell comment at the end of a line": workflow({ run: `echo a # ${run} \necho b` }),
  "an echo": workflow({ run: `echo ${run}` }),
  "a step's name": workflow({ name: run, run: "echo a" }),
  "a step that is switched off": workflow({ if: false, run }),
  "a job that is switched off": workflow({ run }, { if: false }),
  "a job that waits for another": workflow({ run }, { needs: "other" }),
  "a step that may fail": workflow({ run, "continue-on-error": true }),
  "a workflow that pull requests do not start": workflow({ run }, {}, { workflow_dispatch: null }),
  "a workflow for some paths only": workflow({ run }, {}, { pull_request: { paths: ["src/**"] } }),
  "a workflow that a push to the pull request does not start": workflow({ run }, {}, { pull_request: { types: ["closed"] } }),
  "a command after ||": workflow({ run: `echo a || ${run}` }),
  "a branch not taken": workflow({ run: `if false; then\n${run}\nfi` }),
  "a line after exit": workflow({ run: `exit 0\n${run}` }),
  "quoted text": workflow({ run: `echo "a\n${run}\n"` }),
  "a run filtered by test name": workflow({ run: `bun test -t nothing ./${outside}` }),
  "a path without ./": workflow({ run: `bun test ${outside}` }),
})) test(`${name} does not count as run`, () => expect(notRun([outside], ci)).toEqual([outside]));

test("an ignored file named without the flag that un-ignores it does not count as run", () => {
  expect(notRun([property], workflow({ run: `bun test ./${property}` }))).toEqual([property]);
});
