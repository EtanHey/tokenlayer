import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Env = Record<string, unknown>;
type Step = { uses?: string; with?: Record<string, string>; env?: Env; run?: string };

/** Every step of a workflow, with the `env` that GitHub gives it: the step's own over its job's over the workflow's. */
function steps(name: string, yaml = readFileSync(`.github/workflows/${name}.yml`, "utf8")) {
  const { env, jobs } = Bun.YAML.parse(yaml) as { env?: Env; jobs: Record<string, { env?: Env; steps?: Step[] }> };
  return { file: `${name}.yml`, steps: Object.values(jobs).flatMap((job) => {
    const inherited: Env = { ...env, ...job.env };
    return (job.steps ?? []).map((step) => {
      const own: Env = { ...inherited, ...step.env };
      const { run = "" } = step;
      // A name that a script may have changed counts as not set: in the script itself, and through $GITHUB_ENV after it.
      for (const name of Object.keys(own)) if (changes(run, name)) delete own[name];
      if (/GITHUB_ENV|github\.env/.test(run)) {
        for (const name of Object.keys(inherited)) if (new RegExp(`\\b${name}\\b`).test(run)) delete inherited[name];
      }
      return { ...step, env: own };
    });
  }) };
}

/** Whether a command of the script has the name without a `$`, as `NAME=4`, `export NAME=4` and `read NAME` do. Printing it is no change. */
function changes(run: string, name: string) {
  return run.replaceAll("\\\n", " ").split(/\n|;|&&|\|\|/).some((command) =>
    !/^\s*(?:(?:then|else|do|\{)\s+)*(?:#|echo\b|printf\b(?!\s+-v))/.test(command) && new RegExp(`(?<![\\w$]|\\$\\{)${name}\\b`).test(command));
}

/** The shell puts no value into a text in single quotes; the first half takes such a text whole, without a name. */
const shellName = /'[^']*'|\$\{(\w+)\}/g;
const contextName = /\$\{\{\s*env\.(\w+)\s*\}\}/g;
/** Every expression but the ones that cannot stand for a version. A name that is not set is still one after `fill`. */
const openExpression = /\$\{\{(?!\s*(?:(?:runner|github)\.[\w.]+|hashFiles\([^)]*\))\s*\}\}).*/;

/** Puts the values of `env` into a text. A name that is not set, or is empty, stays as it is written. */
function fill(text: string, names: RegExp, env: Env = {}) {
  return text.replace(names, (written, name) => String(env[name] ?? "") || written);
}

const workflows = ["ci", "test"].map((name) => steps(name));

function sameVersion(pins: { file: string; version?: string }[]) {
  const details = pins.map(({ file, version }) => `${file}: ${version}`).join("\n");
  expect(new Set(pins.map((pin) => pin.version)).size, details).toBe(1);
  return pins[0].version;
}

test("ci and test pin the same Bun release", () => {
  const pins = workflows.flatMap(({ file, steps }) => {
    const setups = steps.filter((step) => step.uses?.startsWith("oven-sh/setup-bun@"));
    expect(setups.length).toBeGreaterThan(0);
    return setups.map((step) => ({ file, version: step.with?.["bun-version"] }));
  });
  expect(sameVersion(pins)).toMatch(/^\d+\.\d+\.\d+$/);
});

const texts = Object.fromEntries(readdirSync(".github/workflows").filter((file) => /\.ya?ml$/.test(file))
  .map((file) => [file, readFileSync(join(".github/workflows", file), "utf8")]));

/** The jobs that run the unit suite of the pushed tree, with their phase; "+ leftovers" when the folder check is on. */
function suiteRuns(files: Record<string, string>, event: "pull_request" | "push") {
  type SuiteJob = { env?: Record<string, string>; steps?: Step[] };
  return Object.entries(files).flatMap(([file, yaml]) => {
    const { on, jobs } = Bun.YAML.parse(yaml) as { on: string | string[] | Record<string, unknown>; jobs: Record<string, SuiteJob> };
    if (!(typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on)).includes(event)) return [];
    return Object.entries(jobs).flatMap(([job, { env, steps = [] }]) => steps.flatMap(({ run = "" }) => {
      const found: string[] = [];
      const check = run.match(/test-temp-cleanup\.ts(?: (\w+))?/);
      if (check) found.push(`${check[1] ?? "whole"} + leftovers`);
      if (/^\s*(?:\w+=\S+ )*bun (?:run )?test\s*$/m.test(run)) found.push("whole");
      // The jobs with SIDE base run main's suite, to compare with.
      if (/ci-unit-suite\.mjs" "\$phase"/.test(run) && env?.SIDE !== "base") found.push(env?.PHASE ?? "whole");
      return found.map((phase) => `${file} ${job}: ${phase}`);
    }));
  }).sort();
}

const once = ["ci.yml suite-pr-browser: browser", "ci.yml suite-pr-parallel: parallel", "ci.yml suite-pr-serial: serial-rest"];
const withCheck = ["test.yml test-parallel: parallel + leftovers", "test.yml test-serial: serial + leftovers"];

test("a push of a PR runs its unit suite once", () => {
  expect(suiteRuns(texts, "pull_request")).toEqual(once);
});

/** The keys of a job or its last step that could skip, excuse, redirect or cancel it. */
function looseKeys(yaml: string) {
  const { jobs } = Bun.YAML.parse(yaml) as { jobs: Record<string, { steps: Step[] }> };
  const parts = Object.values(jobs).flatMap((job) => [job, job.steps.at(-1)!]);
  return ["if", "needs", "continue-on-error", "defaults", "shell", "working-directory", "concurrency"].filter((key) => parts.some((part) => key in part));
}

test("a push to main also runs the whole suite with the check for leftover folders, and nothing cancels it", () => {
  expect(suiteRuns(texts, "push")).toEqual([...once, ...withCheck]);
  const { on, concurrency, defaults, jobs } = Bun.YAML.parse(texts["test.yml"]!) as Record<string, unknown> & { jobs: Record<string, { steps: Step[] }> };
  expect(on).toEqual({ push: { branches: ["main"] } });
  expect(concurrency).toBeUndefined();
  // Nothing may skip, excuse or redirect the check.
  expect(defaults).toBeUndefined();
  expect(looseKeys(texts["test.yml"]!)).toEqual([]);
  const cancelled = texts["test.yml"]!.replace("  test-serial:\n", "  test-serial:\n    concurrency: { group: test, cancel-in-progress: true }\n");
  expect(looseKeys(cancelled)).toEqual(["concurrency"]);
  expect(Object.values(jobs).map((job) => job.steps.at(-1))).toEqual([
    { run: "bun scripts/test-temp-cleanup.ts parallel" }, { run: "bun scripts/test-temp-cleanup.ts serial" }]);
});

test("a second run of the suite on a PR is seen, whichever way it comes back", () => {
  const main = "on:\n  push:\n    branches: [main]\n";
  expect(texts["test.yml"]!.split(main)).toHaveLength(2);
  const both = { ...texts, "test.yml": texts["test.yml"]!.replace(main, "on:\n  pull_request:\n  push:\n    branches: [main]\n") };
  expect(suiteRuns(both, "pull_request")).toEqual([...once, ...withCheck]);
  for (const [run, phase] of [["bun test", "whole"], ["N=1 bun run test", "whole"], ["bun scripts/test-temp-cleanup.ts", "whole + leftovers"]] as const) {
    const extra = Bun.YAML.stringify({ on: ["pull_request"], jobs: { again: { steps: [{ run }] } } });
    expect(suiteRuns({ ...texts, "zz.yml": extra }, "pull_request"), run).toEqual([...once, `zz.yml again: ${phase}`]);
  }
});

test("ci and test download, verify and cache the same ClickHouse release", () => {
  checkClickHouse(workflows);
});

function checkClickHouse(workflows: ReturnType<typeof steps>[]) {
  const versions = workflows.flatMap(({ file, steps }) => {
    const pins: string[] = [];
    for (const step of steps) {
      const lines = step.run?.split("\n").map((line) => line.trim().replace(/^(curl(?: -fsSLO)?) --retry \d+ /, "$1 "))
        .map((line) => fill(line, shellName, step.env)) ?? [];
      const assignments = lines.filter((line) => line.startsWith("pkg="));
      if (!assignments.length) continue;
      for (const pkg of assignments) {
        const match = pkg.match(/^pkg=(["']?)clickhouse-common-static-(\d+\.\d+\.\d+\.\d+)-amd64\.tgz\1$/);
        expect(match, `${file}: one whole ClickHouse version in ${pkg}`).not.toBeNull();
        pins.push(match![2]);
      }
      const member = `clickhouse-common-static-${pins.at(-1)}/usr/bin/clickhouse`;
      const commands = lines.filter((line) => /^(pkg=|curl\s|sha512sum\s|tar\s)/.test(line))
        .map((line) => line.replace('"${pkg%-amd64.tgz}/usr/bin/clickhouse"', member));
      expect(commands, `${file}: verify the download and extract the matching ClickHouse archive member`).toEqual([
        ...assignments,
        'curl -fsSLO "https://packages.clickhouse.com/tgz/stable/$pkg"',
        'curl -fsSLO "https://packages.clickhouse.com/tgz/stable/$pkg.sha512"',
        'sha512sum -c "$pkg.sha512"',
        `tar -xzf "$pkg" --strip-components=3 ${member}`,
      ]);
    }
    expect(pins.length).toBeGreaterThan(0);
    return pins.map((version) => ({ file, version }));
  });
  const version = sameVersion(versions);
  for (const { file, steps } of workflows) {
    const caches = steps.filter((step) => /^actions\/cache(?:\/(?:restore|save))?@/.test(step.uses ?? ""))
      .map((step) => [...["key", "restore-keys", "path"].map((input) => fill(String(step.with?.[input] ?? ""), contextName, step.env)), step.uses!])
      .filter((inputs) => inputs.some((input) => /-ch-|clickhouse/.test(input)));
    const restored = caches.filter(([, , , uses]) => !uses!.startsWith("actions/cache/save@"));
    if (file === "ci.yml") expect(restored.length, `${file}: restored ClickHouse caches`).toBeGreaterThan(0);
    for (const [key, restoreKeys, path] of caches) {
      // GitHub takes the newest cache whose key starts with a fallback key, so each of them names the whole version too.
      const fallbacks = restoreKeys!.split("\n").map((line) => line.trim()).filter(Boolean);
      for (const each of [key, ...fallbacks]) expect(each, `${file}: cache key`).toContain(`-ch-${version}-`);
      for (const [found] of path!.matchAll(/\d+(?:\.\d+){2,}/g)) expect(found, `${file}: cache path`).toBe(version!);
      expect([key, restoreKeys, path].join("\n").match(openExpression), `${file}: a name that is not set, or an unknown expression`).toBeNull();
    }
  }
}

for (const shared of [false, true]) {
  test(`ClickHouse rejects a stale archive member in a ${shared ? "shared" : "single"} install step`, () => {
    const good = [1, 2, 3, 5].join(".");
    const stale = [1, 2, 3, 4].join(".");
    const yaml = `jobs:
  property:
    steps:
      - uses: actions/cache@v4
        with: { key: linux-ch-${good}-tools }
      - ${shared ? "&install" : ""}
        run: |
          pkg=clickhouse-common-static-${good}-amd64.tgz
          curl -fsSLO "https://packages.clickhouse.com/tgz/stable/$pkg"
          curl -fsSLO "https://packages.clickhouse.com/tgz/stable/$pkg.sha512"
          sha512sum -c "$pkg.sha512"
          tar -xzf "$pkg" --strip-components=3 clickhouse-common-static-${good}/usr/bin/clickhouse
${shared ? "  suite:\n    steps: [*install]" : ""}`;
    const other = steps("test", yaml);
    checkClickHouse([steps("ci", yaml), other]);
    const mismatched = yaml.replace(`${good}/usr`, `${stale}/usr`);
    expect(() => checkClickHouse([steps("ci", mismatched), other])).toThrow(/archive member/);
  });
}

/** Two jobs share a ClickHouse cache and install step by alias; the version stands at the top, or is written out. */
const release = [1, 2, 3].join(".");
const pin = "${{ env.CH_RELEASE }}.${{env.CH_BUILD}}";
const topEnv = `env: { CH_RELEASE: '${release}', CH_BUILD: 5 }\n`;
const topPins = `${topEnv}jobs:
  suite:
    steps:
      - &tools
        uses: actions/cache@v4
        with:
          path: ~/clickhouse-${pin}.tgz
          key: linux-ch-${pin}-tools
          restore-keys: |
            linux-ch-${pin}-tools-
            linux-ch-${pin}-
      - &install
        run: |
          pkg="clickhouse-common-static-\${CH_RELEASE}.\${CH_BUILD}-amd64.tgz"
          curl -fsSLO "https://packages.clickhouse.com/tgz/stable/$pkg"
          curl -fsSLO "https://packages.clickhouse.com/tgz/stable/$pkg.sha512"
          sha512sum -c "$pkg.sha512"
          tar -xzf "$pkg" --strip-components=3 "\${pkg%-amd64.tgz}/usr/bin/clickhouse"
  again:
    steps:
      - *tools
      - *install
`;
const writtenOut = topPins.replace(topEnv, "").replaceAll(pin, `${release}.5`).replace("${CH_RELEASE}.${CH_BUILD}", `${release}.5`);

function edit(yaml: string, from: string, to: string) {
  expect(yaml).toContain(from);
  return yaml.replace(from, () => to);
}

test("ClickHouse accepts one version, at the top of a workflow, in its jobs or written out", () => {
  const jobPins = edit(edit(topPins, topEnv, ""), "  suite:\n", `  suite:\n    ${topEnv}`).replace("  again:\n", `  again:\n    ${topEnv}`);
  const forms = [topPins, jobPins, writtenOut];
  for (const ci of forms) for (const other of forms) checkClickHouse([steps("ci", ci), steps("test", other)]);
  // A version raised in both files is no drift.
  const raised = edit(topPins, "CH_BUILD: 5", "CH_BUILD: 6");
  checkClickHouse([steps("ci", raised), steps("test", raised)]);
});

const install = "- &install\n";
const tools = "- &tools\n";
const pkgLine = 'pkg="clickhouse-common-static-${CH_RELEASE}.${CH_BUILD}-amd64.tgz"';
const before = (script: string): [from: string, to: string] => [tools, `- run: |\n          ${script}\n      ${tools}`];
const inInstall = (script: string): [from: string, to: string] => [pkgLine, `${script}\n          ${pkgLine}`];
const save = (key: string): [from: string, to: string] => [install,
  `- uses: actions/cache/save@v4\n        with: { path: ~/bin, key: "${key}" }\n      ${install}`];

const accepted: [name: string, yaml: string, from: string, to: string][] = [
  ["a whole version in single quotes", writtenOut, `"clickhouse-common-static-${release}.5-amd64.tgz"`, `'clickhouse-common-static-${release}.5-amd64.tgz'`],
  ["a script that only prints a pin", topPins, ...inInstall('echo "CH_BUILD=$CH_BUILD"')],
  ["a pin written for steps after the last use", topPins, "  again:\n", '      - run: echo "CH_BUILD=4" >> "$GITHUB_ENV"\n  again:\n'],
  ["another name written for later steps", topPins, ...before('echo "OTHER=4" >> "$GITHUB_ENV"')],
  ["a pin changed inside an earlier step only", topPins, ...before("CH_BUILD=4")],
  ["the right version in a saved cache", topPins, ...save(`linux-ch-${pin}-tools`)],
  ["the system and a file hash in the key", topPins, "-tools\n", "-tools-${{ runner.os }}-${{ hashFiles('bun.lock') }}\n"],
  ["a runner folder in the path", topPins, "path: ~/", "path: ${{ runner.temp }}/"],
];

for (const [name, yaml, from, to] of accepted) {
  test(`ClickHouse accepts ${name}`, () => {
    const right = edit(yaml, from, to);
    checkClickHouse([steps("ci", right), steps("test", right)]);
  });
}

test("ClickHouse rejects a ci.yml that only saves the cache and never restores it", () => {
  const broken = edit(topPins, "actions/cache@", "actions/cache/save@");
  expect(() => checkClickHouse([steps("ci", broken), steps("test", topPins)])).toThrow(/ci\.yml/);
});

const refused: [name: string, yaml: string, from: string, to: string][] = [
  ["an old release at the top", topPins, release, [1, 2, 2].join(".")],
  ["an old build at the top", topPins, "CH_BUILD: 5", "CH_BUILD: 4"],
  ["no pins at the top", topPins, topEnv, ""],
  ["half a pin at the top", topPins, ", CH_BUILD: 5", ""],
  ["an empty build at the top", topPins, "CH_BUILD: 5", "CH_BUILD: ''"],
  ["an old build in the job of the aliases", topPins, "  again:\n", "  again:\n    env: { CH_BUILD: 4 }\n"],
  ["an old build in the install step", topPins, install, `${install}        env: { CH_BUILD: 4 }\n`],
  ["an old build in the cache step", topPins, tools, `${tools}        env: { CH_BUILD: 4 }\n`],
  ["an empty build in the cache step", topPins, tools, `${tools}        env: { CH_BUILD: }\n`],
  ["an old build from an earlier step", topPins, tools, `- run: echo "CH_BUILD=4" >> "$GITHUB_ENV"\n      ${tools}`],
  ["pin names in single quotes", topPins, pkgLine, pkgLine.replaceAll('"', "'")],
  ["a pin printed into GITHUB_ENV by an earlier step", topPins, ...before(`printf '%s=%s\\n' CH_BUILD 4 >> "$GITHUB_ENV"`)],
  ["a pin written to the github.env file by an earlier step", topPins, ...before('echo "CH_BUILD=4" >> "${{ github.env }}"')],
  ["a pin set inside the install script", topPins, ...inInstall("CH_BUILD=4")],
  ["a pin exported inside the install script", topPins, ...inInstall("set -e; export CH_BUILD=4")],
  ["a pin read inside the install script", topPins, ...inInstall("read -r CH_BUILD <<< 4")],
  ["a pin of the install step that its script sets", topPins, `${install}        run: |\n`,
    `${install}        env: { CH_BUILD: 5 }\n        run: |\n          CH_BUILD=4\n`],
  ["an old version in a saved cache", topPins, ...save(`linux-ch-${release}.4-tools`)],
  ["another expression for the version in the path", topPins, `path: ~/clickhouse-${pin}`, "path: ~/clickhouse-${{ vars.CH_VERSION }}"],
  ["another expression for the version in the key", topPins, `key: linux-ch-${pin}`, "key: linux-ch-${{ vars.CH_VERSION }}"],
  ["an unset name beside a whole version", topPins, "${CH_BUILD}-amd64", "${CH_BUILD}${CH_PATCH}-amd64"],
  ["an unset name in the key", topPins, "-tools\n", "-tools-${{ env.CH_PATCH }}\n"],
  ["another expression in the key", topPins, `key: linux-ch-${pin}`, "key: linux-ch-${{ env.CH_RELEASE }}.${{ env.CH_BUILD || 5 }}"],
  ["an unset name in the path", topPins, `path: ~/clickhouse-${pin}`, "path: ~/clickhouse-${{ env.CH_PATCH }}"],
  ["an old version in the path", topPins, `path: ~/clickhouse-${pin}`, `path: ~/clickhouse-${release}.4`],
  ["an old version in the key", writtenOut, `key: linux-ch-${release}.5`, `key: linux-ch-${release}.4`],
  ["an old package", writtenOut, `static-${release}.5`, `static-${release}.4`],
  ["no checksum", writtenOut, 'sha512sum -c "$pkg.sha512"', "true"],
  ...[topPins, writtenOut].flatMap((yaml): typeof refused => {
    const last = `            linux-ch-${yaml === topPins ? pin : `${release}.5`}-\n`;
    const form = yaml === topPins ? "top pins" : "written out";
    return [
      [`an old fallback key (${form})`, yaml, last, `            linux-ch-${release}.4-\n`],
      [`a fallback key without a version (${form})`, yaml, last, "            linux-ch-\n"],
      [`a fallback key without the cache's mark (${form})`, yaml, last, "            linux-\n"],
      [`a fallback key that also fits longer builds (${form})`, yaml, last, last.replace("-\n", "\n")],
    ];
  }),
];

for (const [name, yaml, from, to] of refused) {
  test(`ClickHouse rejects ${name}`, () => {
    const broken = edit(yaml, from, to);
    expect(() => checkClickHouse([steps("ci", yaml), steps("test", broken)])).toThrow(/test\.yml/);
    expect(() => checkClickHouse([steps("ci", broken), steps("test", yaml)])).toThrow(/ci\.yml/);
  });
}

test("ClickHouse rejects a version that is missing in both files", () => {
  for (const [from, to] of [[topEnv, ""], [", CH_BUILD: 5", ""]] as const) {
    const broken = edit(topPins, from, to);
    expect(() => checkClickHouse([steps("ci", broken), steps("test", broken)])).toThrow(/ci\.yml/);
  }
});
