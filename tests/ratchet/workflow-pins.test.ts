import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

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

test("the test workflow runs once per push of a PR, and a newer push cancels the older run", () => {
  const { on, concurrency } = Bun.YAML.parse(readFileSync(".github/workflows/test.yml", "utf8")) as Record<string, unknown>;
  expect(on).toEqual({ pull_request: null, push: { branches: ["main"] } });
  expect(concurrency).toEqual({ group: "test-${{ github.event.pull_request.number || github.run_id }}", "cancel-in-progress": true });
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
