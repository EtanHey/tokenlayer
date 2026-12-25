import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

type Step = { uses?: string; with?: Record<string, string>; env?: Record<string, string>; run?: string };

function steps(name: string) {
  const yaml = readFileSync(`.github/workflows/${name}.yml`, "utf8");
  const { jobs } = Bun.YAML.parse(yaml) as { jobs: Record<string, { steps: Step[] }> };
  return jobs[name]!.steps;
}

const workflows = ["ci", "test"].map(steps);

test("ci and test pin the same Bun release", () => {
  const versions = workflows.map((steps) =>
    steps.find((step) => step.uses?.startsWith("oven-sh/setup-bun@"))?.with?.["bun-version"]);
  expect(versions[0]).toMatch(/^\d+\.\d+\.\d+$/);
  expect(versions[1]).toBe(versions[0]);
});

test("ci and test pin the same ClickHouse package", () => {
  const packages = workflows.map((steps) => {
    const step = steps.find((step) => step.run?.includes("clickhouse-common-static"));
    const pkg = step?.run?.match(/^pkg="?([^"\s]+)"?$/m)?.[1];
    return pkg?.replace(/\$\{(\w+)\}/g, (_, key) => step?.env?.[key] ?? "");
  });
  expect(packages[0]).toMatch(/^clickhouse-common-static-\d+\.\d+\.\d+\.\d+-amd64\.tgz$/);
  expect(packages[1]).toBe(packages[0]);
});
