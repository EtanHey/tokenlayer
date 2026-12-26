import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

type Step = { id?: string; uses?: string; with?: Record<string, string>; env?: Record<string, string>; run?: string };

function steps(name: string) {
  const yaml = readFileSync(`.github/workflows/${name}.yml`, "utf8");
  const { jobs } = Bun.YAML.parse(yaml) as { jobs: Record<string, { steps: Step[] }> };
  return Object.values(jobs).flatMap((job) => job.steps ?? []);
}

const workflows = ["ci", "test"].map(steps);

test("ci and test pin the same Bun release", () => {
  const versions = workflows.flatMap((steps) => {
    const setups = steps.filter((step) => step.uses?.startsWith("oven-sh/setup-bun@"));
    expect(setups.length).toBeGreaterThan(0);
    return setups.map((step) => step.with?.["bun-version"]);
  });
  expect(versions[0]).toMatch(/^\d+\.\d+\.\d+$/);
  expect(new Set(versions).size).toBe(1);
});

test("ci and test download, verify and cache the same ClickHouse release", () => {
  const versions = workflows.flatMap((steps) => {
    const pins: string[] = [];
    for (const step of steps) {
      const lines = step.run?.split("\n").map((line) => line.trim()) ?? [];
      const assignments = lines.filter((line) => line.startsWith("pkg="));
      if (!assignments.length) continue;
      for (const line of assignments) {
        const pkg = line.replace(/\$\{(\w+)\}/g, (_, key) => step.env?.[key] ?? "");
        const match = pkg.match(/^pkg=(["']?)clickhouse-common-static-(\d+\.\d+\.\d+\.\d+)-amd64\.tgz\1$/);
        expect(match).not.toBeNull();
        pins.push(match![2]);
      }
      expect(lines.filter((line) => /^(pkg=|curl\s|sha512sum\s)/.test(line))).toEqual([
        ...assignments,
        'curl -fsSLO "https://packages.clickhouse.com/tgz/stable/$pkg"',
        'curl -fsSLO "https://packages.clickhouse.com/tgz/stable/$pkg.sha512"',
        'sha512sum -c "$pkg.sha512"',
      ]);
    }
    expect(pins.length).toBeGreaterThan(0);
    return pins;
  });
  expect(new Set(versions).size).toBe(1);
  const caches = workflows[0].filter((step) => step.uses?.startsWith("actions/cache@") && step.id === "tools");
  expect(caches.length).toBeGreaterThan(0);
  for (const cache of caches) expect(cache.with?.key).toContain(`-ch-${versions[0]}-`);
});
