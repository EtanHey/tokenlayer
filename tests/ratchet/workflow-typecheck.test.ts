import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

type Step = { run?: string; uses?: string; with?: { ref?: string }; if?: string; id?: string };
type Job = { steps: Step[]; env?: { SIDE: string }; needs?: string[] };
const command = "bun run typecheck";
const guard = "github.job == 'suite-pr-serial'";

function workflow(name: string) {
  return readFileSync(`.github/workflows/${name}.yml`, "utf8");
}

function placement(yaml: string, target: string) {
  const { jobs } = Bun.YAML.parse(yaml) as { jobs: Record<string, Job> };
  const effective: string[] = [];
  for (const [id, job] of Object.entries(jobs)) {
    for (const step of job.steps) {
      if (!step.run?.includes(command)) continue;
      // Only this exact predicate can exclude an alias of the shared step.
      if (step.if === guard && id !== "suite-pr-serial") continue;
      effective.push(id);
      const ci = target === "suite-pr-serial";
      expect(step).toEqual(ci ? { if: guard, run: command } : { run: command });
      expect(job).not.toHaveProperty("if");
      expect(job).not.toHaveProperty("continue-on-error");
      const checkout = job.steps.filter(s => s.uses?.startsWith("actions/checkout@"));
      expect(checkout).toHaveLength(1);
      if (ci) {
        expect(job.env?.SIDE).toBe("candidate");
        expect(checkout[0].with?.ref).toBe("${{ env.SIDE == 'base' && steps.main.outputs.sha || '' }}");
        expect(jobs.ci.needs).toContain(target);
      } else {
        expect(checkout[0].with?.ref).toBeUndefined();
      }
      const install = job.steps.findIndex(s => s.run === "bun install --frozen-lockfile");
      const check = job.steps.indexOf(step);
      const boundary = job.steps.findIndex(s => ci ? s.id === "suite" : s.run?.includes("TEST_SCRATCH="));
      expect(job.steps.indexOf(checkout[0])).toBeLessThan(install);
      expect(install).toBeLessThan(check);
      expect(check).toBeLessThan(boundary);
    }
  }
  expect(effective).toEqual([target]);
}

for (const [name, target] of [["ci", "suite-pr-serial"], ["test", "test-parallel"]] as const) {
  test(`${name} typechecks the candidate once on ${target} before suite fallback or scratch setup`, () => {
    placement(workflow(name), target);
  });

  test(`${name} rejects missing, duplicated, nonblocking or misrouted typechecks`, () => {
    const yaml = workflow(name);
    const run = `run: ${command}`;
    for (const mutation of [
      yaml.replace(run, "run: echo missing"),
      yaml.replace(run, `${run}\n      - ${run}`),
      yaml.replace(run, `${run}\n        continue-on-error: true`),
      name === "ci" ? yaml.replace(guard, "github.job == 'suite-main-serial'") : yaml.replace("test-parallel:", "wrong:"),
    ]) {
      expect(() => placement(mutation, target)).toThrow();
    }
  });
}
