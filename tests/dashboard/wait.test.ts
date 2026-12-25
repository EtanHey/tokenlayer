import { expect, test } from "bun:test";

test("a wait that runs out fails the test that waited, and never the one after it", () => {
  // From the fixtures folder, so the nested Bun does not load this repo's preload (it can start a ClickHouse).
  const run = Bun.spawnSync([process.execPath, "test", "./wait-cases.ts"], { cwd: import.meta.dir + "/fixtures", env: process.env });
  const output = run.stderr.toString();
  expect([...output.matchAll(/^\(fail\) (.*?) \[/gm)].map((m) => m[1])).toEqual([
    "hits its time limit while it still waits", "passes, but its wait ran out", "fails by itself after a wait that ran out"]);
  expect(output).toMatch(/^ 1 pass$/m);
  // The passing test's failure names its own wait, a failing one keeps its own error, and the late waits are dropped.
  for (const said of ["on the blank page", "on the page before the fault", "the test's own fault"]) expect(output).toContain(said);
  for (const late of ["on the late wait", "on a wait begun after the time limit"]) expect(output).not.toContain(late);
}, 20_000);
