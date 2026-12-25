import { expect, test } from "bun:test";
import { leavePage } from "./fixtures/wait";

// tools-render.test.ts runs the same step in a real Chrome that loses its answers.
test("a step that leaves the page may lose its answer, and every other error still fails it", async () => {
  const step = (error: string) => leavePage({ evaluate: async () => { throw new Error(error); } }, "a.click()");
  const failed = "CDP Runtime.evaluate failed: ";
  for (const lost of ["Inspected target navigated or closed (-32000)", "Execution context was destroyed. (-32000)"])
    expect(await step(failed + lost)).toBeUndefined();
  for (const fault of ["page threw: TypeError: null is not an object", failed + "Cannot find default execution context (-32000)", failed + "Internal error (-32603)"])
    await expect(step(fault)).rejects.toThrow(fault);
});

test("a wait that runs out fails the test that waited, and never the one after it", () => {
  // From the fixtures folder, so the nested Bun does not load this repo's preload (it can start a ClickHouse).
  const run = Bun.spawnSync([process.execPath, "test", "./wait-cases.ts"], { cwd: import.meta.dir + "/fixtures", env: process.env });
  const output = run.stderr.toString();
  expect([...output.matchAll(/^\(fail\) (.*?) \[/gm)].map((m) => m[1])).toEqual([
    "hits its limit, and its body ends before the next test starts", "hits its limit, and its body ends inside the next test",
    "passes, but its wait ran out", "fails by itself after a wait that ran out"]);
  expect(output).toMatch(/^ 1 pass$/m);
  // What a test does after its limit is dropped. Bun 1.4 counts it as an error between tests if it is thrown; 1.5 never does.
  expect(output.match(/^ \d+ errors?$/m)).toBeNull();
  for (const late of ["late wait", "late fault"]) expect(output.replace(/^ *\d+ \|.*$/gm, "")).not.toContain(late); // not its source lines
  // The limit is our own, the passing test's failure names its own wait, and a failing one keeps its own error.
  for (const said of ["did not end within its 50 ms", "on the blank page", "on the page before the fault", "the test's own fault"]) expect(output).toContain(said);
}, 20_000);
