import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";

// `bun test` (the unit suite) sees only bunfig's root, minus its ignored patterns. Any other test file runs only if a
// workflow names it, directly or through a package script. Only commands that surely run count: anything this file
// cannot decide simply is "not run", so a mistake here is a loud failure and never a silent pass.
const bunfig = Bun.TOML.parse(readFileSync("bunfig.toml", "utf8")) as { test: { root: string; pathIgnorePatterns: string[] } };
const root = `${bunfig.test.root.replace(/^\.\//, "")}/`;
const ignored = (file: string) => bunfig.test.pathIgnorePatterns.some((pattern) => new Bun.Glob(pattern).match(file));
const workflows = readdirSync(".github/workflows").map((name) => readFileSync(`.github/workflows/${name}`, "utf8"));
const packageScripts: Record<string, string> = JSON.parse(readFileSync("package.json", "utf8")).scripts;

/** The commands of a script from its start up to the first one that is not plain, such as `||`, `if`, `exit` or quoted text. */
function plainCommands(script: string) {
  const found: string[] = [];
  for (const line of script.replace(/\\\n/g, " ").split("\n")) {
    const code = line.replace(/(^|\s)#.*/, "");
    if (code.includes("||")) return found;
    for (const part of code.split(/&&|[;|]/)) {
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

function notRun(files: string[], ci = workflows, scripts = packageScripts) {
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
  return files.filter((file) => !named.has(file) && (!file.startsWith(root) || ignored(file)));
}

test("CI runs every tracked test file", () => {
  const listed = Bun.spawnSync(["git", "ls-files"]);
  expect(listed.exitCode).toBe(0);
  const files = listed.stdout.toString().split("\n").filter((file) => /[._](test|spec)\.[cm]?[jt]sx?$/.test(file));
  expect(files).toContain("tests/ratchet/test-files-run.test.ts");
  expect(workflows.flatMap(workflowCommands), "the step that runs all of bunfig's root").toContain("bun scripts/test-temp-cleanup.ts");
  expect(notRun(files), "move these under tests/, or name them as `bun test ./file` in a plain workflow step").toEqual([]);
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
for (const [name, ci] of Object.entries({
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
