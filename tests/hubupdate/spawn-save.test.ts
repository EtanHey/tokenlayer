import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { runner, type Runner } from "../../src/hubupdate/probe";
import { run } from "../../src/hubupdate/run";
import { setup } from "./world";

// Replace the rename destination only for the write under test.
function blockSave(dir: string) {
  const path = dir + "/state.json";
  renameSync(path, path + ".saved");
  mkdirSync(path);
  return () => { rmdirSync(path); renameSync(path + ".saved", path); };
}

for (const phase of ["start", "clear"] as const) for (const timeout of [true, false]) {
  test(`${phase} save fails during ${timeout ? "timed out" : "successful"} upgrade`, async () => {
    const { dir, w, target } = await setup();
    let restore: (() => void) | undefined, exited = false;
    const logs: string[] = [];
    const execute: Runner = async (args, limit, env, spawn) => {
      if (args[0] === "ps" && args.at(-1) === "123") return "started";
      if (args[1] !== "upgrade") return w.run(args, limit, env, spawn);
      spawn!(123);
      if (phase === "start") restore = blockSave(target.stateDir);
      await new Promise<void>(resolve => setImmediate(resolve));
      if (restore) { restore(); restore = undefined; }
      if (phase === "clear") restore = blockSave(target.stateDir);
      exited = true;
      if (timeout) throw Object.assign(Error(), { code: "ETIMEDOUT" });
      return "";
    };
    try {
      const result = await run(w.deps({ run: execute, log: (line: string) => {
        logs.push(line);
        if (exited && restore) { restore(); restore = undefined; }
      } }), target);
      expect(exited).toBe(true);
      expect(result.reason).toBe("upgrade_failed");
      expect(result.decision).toBe("rolled_back");
      if (timeout) expect(result.upgrade?.commandError).toEqual({ step: "brew_upgrade", kind: "timed_out" });
      expect(logs.map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({
        event: "save_failed", operation: phase, cmd: "brew_upgrade",
      }));
    } finally { rmSync(dir, { recursive: true }); }
  });
}

test("failed backup removal keeps the ditto failure", async () => {
  const { dir, w, target } = await setup();
  const backups = target.stateDir + "/backups";
  const execute: Runner = async (args, limit, env, spawn) => {
    if (args[0] === "ditto") { chmodSync(backups, 0o500); throw Error(); }
    return w.run(args, limit, env, spawn);
  };
  try {
    const result = await run(w.deps({ run: execute }), target);
    expect(result.upgrade?.commandError).toEqual({ step: "ditto", kind: "nonzero" });
  } finally { chmodSync(backups, 0o700); rmSync(dir, { recursive: true }); }
});

for (const phase of ["put_back", "halt"] as const) test(`failed ${phase} save retains the unlink failure`, async () => {
  const { dir, w, target } = await setup();
  w.afterUpgrade = () => { throw Error(); };
  let restore: (() => void) | undefined;
  const logs: string[] = [];
  const execute: Runner = async (args, limit, env, spawn) => {
    if (args[1] === "unlink") {
      if (phase === "put_back") restore = blockSave(target.stateDir);
      throw Error();
    }
    if (args[0] === "readlink" && phase === "halt") blockSave(target.stateDir);
    return w.run(args, limit, env, spawn);
  };
  try {
    const result = run(w.deps({ run: execute, log: (line: string) => {
      logs.push(line);
      if (restore) { restore(); restore = undefined; }
    } }), target);
    const commandError = { step: "brew_unlink", kind: "nonzero" } as const;
    if (phase === "halt") await expect(result).rejects.toThrow();
    else expect((await result).halted?.commandError).toEqual(commandError);
    expect(logs.map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({ event: "rollback_failed", commandError }));
  } finally { rmSync(dir, { recursive: true }); }
});

test("unlock failure cannot replace a failed state write", async () => {
  const { dir, w, target } = await setup();
  try {
    const lock = () => () => { throw Error("unlock"); };
    w.afterUpgrade = () => { blockSave(target.stateDir); };
    await expect(run(w.deps({ lock }), target)).rejects.toThrow(/rename/);
  } finally { rmSync(dir, { recursive: true }); }
});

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
