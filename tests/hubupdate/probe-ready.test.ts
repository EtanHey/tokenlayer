import { expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { runner, type Runner } from "../../src/hubupdate/probe";
import { hubTarget, loadTarget } from "../../src/hubupdate/target";
import { ACCESS, MGMT, broken, setup, state } from "./world";

const runMod = () => import("../../src/hubupdate/run");
const restarts = (calls: string[][]) => calls.filter(a => a[0] === "launchctl" && a[1] === "kickstart");

test("readiness: a new hub whose first probe fails upgrades on its second probe", async () => {
  const { run } = await runMod();
  const { dir, w, target } = await setup();
  const attempts: number[] = [];
  const dispatch = w.dispatch.bind(w);
  w.dispatch = args => {
    if (args[0] === "probe" && w.running?.version === w.stable) {
      attempts.push(w.clock);
      if (attempts.length === 1) return broken;
    }
    return dispatch(args);
  };

  try {
    const out = await run(w.deps(), target);
    expect(out.decision).toBe("upgraded");
    expect(restarts(w.calls)).toHaveLength(1);
    expect(w.running?.version).toBe(w.stable);
    expect(state(dir).failed).toBeUndefined();
    expect(attempts).toHaveLength(2);
    expect(attempts[1] - attempts[0]).toBe(25_000);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("readiness: rollback gives the restarted old hub a second probe", async () => {
  const { run } = await runMod();
  const { dir, w, target } = await setup();
  const dispatch = w.dispatch.bind(w);
  let restoredAttempts = 0;
  w.dispatch = args => {
    if (args[0] === "probe" && w.running?.pid !== 100) {
      if (w.running?.version === w.stable || ++restoredAttempts === 1) return broken;
    }
    return dispatch(args);
  };

  try {
    expect((await run(w.deps(), target)).decision).toBe("rolled_back");
    expect(restoredAttempts).toBe(2);
    expect(restarts(w.calls)).toHaveLength(2);
    expect(w.running?.version).toBe("8.0.64");
    expect(state(dir).halted).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("readiness: exhausted rollback names its failed check and records each probe in the halt and log", async () => {
  const { run } = await runMod();
  const { dir, w, target } = await setup();
  const dispatch = w.dispatch.bind(w);
  const lines: string[] = [];
  let restoredAttempts = 0;
  w.dispatch = args => {
    if (args[0] === "probe" && w.running?.pid !== 100) {
      if (w.running?.version === w.stable) return broken;
      if (++restoredAttempts === 1) return "invalid JSON";
      if (restoredAttempts === 2) throw Object.assign(Error("probe timeout"), { code: "ETIMEDOUT" });
      throw Error("probe exited");
    }
    return dispatch(args);
  };

  try {
    const out = await run(w.deps({ log: (line: string) => lines.push(line) }), target);
    expect(out.decision).toBe("rollback_failed");
    const expected = {
      step: "rollback_probe_failed", kind: "check_failed", probe: {
        tries: 3, attempts: [{ kind: "unparsable" }, { kind: "timed_out" }, { kind: "nonzero" }],
      },
    };
    expect(state(dir).halted.commandError).toMatchObject(expected);
    const records = lines.map(line => JSON.parse(line));
    expect(records.find(record => record.event === "rollback_failed")?.commandError).toMatchObject(expected);
    expect(out.upgrade?.probe).toMatchObject({
      tries: 3, attempts: Array.from({ length: 3 }, () => ({ kind: "result", subtype: "success", is_error: true })),
    });
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("readiness: probe records redact secrets before truncating diagnostic text", async () => {
  const { run } = await runMod();
  const { dir, w, target } = await setup();
  const dispatch = w.dispatch.bind(w);
  const lines: string[] = [];
  const synthetic = ["sk-ant-", "SYNTHETIC", "0123456789"].join("");
  w.dispatch = args => args[0] === "probe" && w.running?.version === w.stable
    ? JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true,
      errors: [`Upstream refused ${ACCESS} ${MGMT} ${"x".repeat(222)} ${synthetic} ${"z".repeat(300)}`] })
    : dispatch(args);

  try {
    const out = await run(w.deps({ log: (line: string) => lines.push(line) }), target);
    expect(out.decision).toBe("rolled_back");
    const raw = readFileSync(dir + "/state/state.json", "utf8");
    const log = lines.join("\n");
    for (const secret of [ACCESS, MGMT, synthetic, synthetic.slice(0, 11)]) {
      expect(raw.includes(secret)).toBe(false);
      expect(log.includes(secret)).toBe(false);
    }
    const attempts = state(dir).last.upgrade.probe?.attempts;
    expect(attempts).toHaveLength(3);
    expect(attempts[0].error.length).toBe(300);
    expect(attempts[0].error).toContain("Upstream refused [redacted] [redacted]");
    expect(attempts[0].error).toContain("x [redacted] z");
    expect(log).toContain("Upstream refused [redacted] [redacted]");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("readiness: a nonzero child can still supply a structured probe error", async () => {
  const { run } = await runMod();
  const { dir, w, target } = await setup();
  const child: Runner = (args, timeout, env, onSpawn, onFailureOutput) => {
    if (args[0] !== "probe" || w.running?.version !== w.stable) return w.run(args, timeout, env, onSpawn);
    const response = JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "upstream unavailable" });
    return runner(["/bin/sh", "-c", 'printf "%s" "$1"; exit 1', "probe-fixture", response], timeout, env, onSpawn, onFailureOutput);
  };

  try {
    const out = await run(w.deps({ run: child }), target);
    expect(out.decision).toBe("rolled_back");
    expect(out.upgrade?.probe?.attempts).toEqual(Array.from({ length: 3 }, () => ({ kind: "nonzero", error: "upstream unavailable" })));
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("readiness: the baseline keeps its timeout and three slow attempts share one minute", async () => {
  const { run } = await runMod();
  const { dir, w, target } = await setup();
  w.slow = args => args[0] === "probe" && w.running?.version === w.stable;

  try {
    expect((await run(w.deps(), target)).decision).toBe("rolled_back");
    const limits = w.limits.filter((_, i) => w.calls[i][0] === "probe");
    expect(limits).toEqual([240_000, 25_000, 25_000, 10_000, 25_000]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("readiness: a rollback listener failure is distinguishable from an exhausted probe", async () => {
  const { run } = await runMod();
  const { dir, w, target } = await setup();
  w.probeBroken.add(w.stable);
  const dispatch = w.dispatch.bind(w);
  w.dispatch = args => {
    if (args[0] === "launchctl" && args[1] === "kickstart" && w.linked !== w.stable) w.fail.add("nostart");
    return dispatch(args);
  };

  try {
    expect((await run(w.deps(), target)).decision).toBe("rollback_failed");
    expect(state(dir).halted.commandError).toEqual({ step: "rollback_not_running", kind: "check_failed" });
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("readiness: the target validates the attempt count and cadence against the window", async () => {
  const { dir } = await setup(false);
  const path = dir + "/target.json";
  try {
    expect(hubTarget()).toMatchObject({ probeReadyAttempts: 3, probeReadyIntervalMs: 25_000, probeReadyWindowMs: 60_000 });
    for (const overrides of [
      { probeReadyAttempts: 0 }, { probeReadyAttempts: 4 }, { probeReadyAttempts: 1.5 },
      { probeReadyIntervalMs: 0 }, { probeReadyIntervalMs: 30_000 }, { probeReadyWindowMs: 50_000 }, { probeReadyWindowMs: 60_001 },
    ]) {
      writeFileSync(path, JSON.stringify(overrides));
      expect(() => loadTarget(path)).toThrow("target_invalid");
    }
    const valid = { probeReadyAttempts: 2, probeReadyIntervalMs: 50, probeReadyWindowMs: 100 };
    writeFileSync(path, JSON.stringify(valid));
    expect(loadTarget(path)).toMatchObject(valid);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
