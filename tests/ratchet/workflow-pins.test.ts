import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Step = { uses?: string; with?: Record<string, string>; env?: Record<string, string>; run?: string };

function steps(name: string, yaml = readFileSync(`.github/workflows/${name}.yml`, "utf8")) {
  const { jobs } = Bun.YAML.parse(yaml) as { jobs: Record<string, { steps: Step[] }> };
  return { file: `${name}.yml`, steps: Object.values(jobs).flatMap((job) => job.steps ?? []) };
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
      const lines = step.run?.split("\n").map((line) => line.trim().replace(/^(curl(?: -fsSLO)?) --retry \d+ /, "$1 ")) ?? [];
      const assignments = lines.filter((line) => line.startsWith("pkg="));
      if (!assignments.length) continue;
      for (const line of assignments) {
        const pkg = line.replace(/\$\{(\w+)\}/g, (_, key) => step.env?.[key] ?? "");
        const match = pkg.match(/^pkg=(["']?)clickhouse-common-static-(\d+\.\d+\.\d+\.\d+)-amd64\.tgz\1$/);
        expect(match).not.toBeNull();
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
    const caches = steps.filter((step) =>
      /^actions\/cache(?:\/restore)?@/.test(step.uses ?? "") && step.with?.key?.includes("-ch-"));
    if (file === "ci.yml") expect(caches.length).toBeGreaterThan(0);
    for (const cache of caches) expect(cache.with?.key, file).toContain(`-ch-${version}-`);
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
