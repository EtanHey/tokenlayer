import { expect, test } from "bun:test";
import { existsSync, mkdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { runner, type Runner } from "../../src/hubupdate/probe";
import { run } from "../../src/hubupdate/run";
import { setup } from "./world";

test("a failed PID save waits for upgrade exit before rejection, rollback and unlock", async () => {
  const { dir, w, target } = await setup();
  const journal = target.stateDir + "/state.json", gate = dir + "/go", finished = dir + "/finished";
  const child = `
    const fs = require("node:fs");
    while (!fs.existsSync(process.argv[1])) await Bun.sleep(5);
    fs.writeFileSync(process.argv[2], "done");
  `;
  let pid = 0, saveError: unknown, rejection: unknown;
  const alive = () => {
    if (!pid) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const events: [string, boolean][] = [];
  const execute: Runner = async (args, timeout, env, onSpawn) => {
    if (args[0] !== "brew" || args[1] !== "upgrade") return w.run(args, timeout, env, onSpawn);
    try {
      return await runner([process.execPath, "-e", child, gate, finished], 3000, {}, id => {
        pid = id;
        // Make just this atomic rename fail, then restore the journal for rollback.
        renameSync(journal, journal + ".saved");
        mkdirSync(journal);
        try { onSpawn!(id); }
        catch (error) { saveError = error; throw error; }
        finally {
          rmdirSync(journal);
          renameSync(journal + ".saved", journal);
          setImmediate(() => writeFileSync(gate, ""));
        }
      });
    } catch (error) {
      rejection = error;
      events.push(["reject", alive()]);
      throw error;
    }
  };
  try {
    const result = await run(w.deps({
      run: execute,
      log: (line: string) => {
        if (JSON.parse(line).reason === "upgrade_failed" && JSON.parse(line).event === "failure")
          events.push(["rollback", alive()]);
      },
      lock: () => () => events.push(["unlock", alive()]),
    }), target);
    expect(events).toEqual([["reject", false], ["rollback", false], ["unlock", false]]);
    expect(existsSync(finished)).toBe(true);
    expect(saveError).toBeDefined();
    expect(rejection).toBe(saveError);
    expect(result.decision).toBe("rolled_back");
  } finally {
    while (alive()) await Bun.sleep(5);
    rmSync(dir, { recursive: true });
  }
});
