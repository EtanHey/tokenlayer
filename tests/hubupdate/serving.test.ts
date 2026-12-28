import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as updater from "../../src/hubupdate/run";
import { broken, flat, seed, setup, state } from "./world";

for (const phase of ["upgrade", "recovery"]) {
  for (const change of ["gone", "wrong keg", "restart", "churn", "gap", "listener timeout", "exe timeout", "retry", "late", "unreadable", "exhausted", "hidden churn"]) {
    test(`${phase}: listener ${change} as a successful probe returns`, async () => {
      const { dir, w, target } = await setup();
      try {
        const recovering = phase === "recovery";
        const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
        if (recovering) seed(dir, { journal: {
          id: "resume", step: "rolling_back", from: w.linked, to: w.stable,
          startedAt: new Date(w.clock).toISOString(), configSha: hash(target.configPath), plistSha: hash(target.plistPath),
          configMode: statSync(target.configPath).mode & 0o7777, plistMode: statSync(target.plistPath).mode & 0o7777,
        } });
        const dispatch = w.dispatch.bind(w);
        let probes = 0, missed = false;
        const times: number[] = [];
        w.dispatch = args => {
          if (probes === 1 && (recovering || w.linked === w.stable) && (!missed || change === "unreadable") &&
              (args.includes("-sTCP:LISTEN") && ["listener timeout", "unreadable"].includes(change) ||
               args.includes("txt") && ["exe timeout", "hidden churn"].includes(change))) {
            missed = true;
            if (change === "hidden churn") w.respawn();
            throw Object.assign(Error("timeout"), { code: "ETIMEDOUT" });
          }
          if (change === "gap" && probes === 1 && w.clock - times[0] >= 1000 && !w.running) {
            w.running = { pid: 222, version: w.linked! };
          }
          const output = dispatch(args);
          if (args[0] === "probe" && (recovering || w.running?.version === w.stable)) {
            probes++;
            times.push(w.clock);
            if (change === "retry" && probes === 2) return broken;
            if (change === "exhausted" && probes > 1) return broken;
            if (change === "late") {
              if (probes < 3) return broken;
              w.clock += 9_999;
              w.respawn();
            }
            if (change === "gone" || change === "gap" && probes === 1) w.running = null;
            else if (change === "wrong keg") w.running!.version = "8.0.1";
            else if (change === "churn" || probes === 1 && ["restart", "retry", "exhausted", "hidden churn"].includes(change)) w.respawn();
          }
          return output;
        };
        const result = await updater.run(w.deps(), target);
        expect(probes).toBeGreaterThan(0);
        const failure = new Map([["gone", "no_listener"], ["wrong keg", "wrong_version"], ["churn", "second_restart"], ["hidden churn", "second_restart"],
          ["late", "deadline"], ["unreadable", "unreadable"], ["exhausted", "confirmation_failed"]]).get(change);
        if (!failure) {
          expect(result.decision).toBe(recovering ? "recovered" : "upgraded");
          expect(probes).toBe(change === "retry" ? 3 : change.endsWith("timeout") ? 1 : 2);
          if (change === "retry") expect(times[2] - times[1]).toBe(25_000);
          if (change.endsWith("timeout") || change === "gap") expect(w.clock - times[0]).toBe(1000);
          expect(state(dir).journal).toBeUndefined();
        } else {
          expect(result.decision).toBe(recovering ? "rollback_failed" : "rolled_back");
          expect(state(dir).lastSuccess).toBeUndefined();
          if (recovering) expect(state(dir).journal.step).toBe("rolling_back");
          expect(probes).toBe(["late", "exhausted"].includes(change) ? 3 : change === "churn" ? 2 : 1);
          const report = recovering ? result.upgrade?.rollbackProbe : result.upgrade?.probe;
          expect(report).toMatchObject({ verificationFailure: failure });
        }
      } finally { rmSync(dir, { recursive: true }); }
    });
  }
}

test("a config rewrite during a successful probe still halts when the listener dies", async () => {
  const { dir, w, target } = await setup();
  try {
    const dispatch = w.dispatch.bind(w);
    w.dispatch = args => {
      const output = dispatch(args);
      if (args[0] === "probe" && w.running?.version === w.stable) {
        writeFileSync(target.configPath, "changed");
        w.running = null;
      }
      return output;
    };
    expect(await updater.run(w.deps(), target)).toMatchObject({ decision: "rolled_back", reason: "config_changed",
      halted: { reason: "config_changed" } });
  } finally { rmSync(dir, { recursive: true }); }
});

test("dry run refreshes metadata and distinguishes the linked keg from the listener", async () => {
  const { dir, w, target } = await setup(false);
  try {
    w.stable = w.linked!;
    const decide = () => updater.run(w.deps(), target);
    expect((await decide()).decision).toBe("up_to_date");
    expect(flat(w).slice(0, 3)).toEqual(["lsof", "brew update", "brew info"]);
    w.running = null;
    expect(await decide()).toMatchObject({ decision: "running_mismatch", reason: "no_listener" });
    w.running = { pid: 101, version: "8.0.1" };
    expect(await decide()).toMatchObject({ decision: "running_mismatch", reason: "running_is_not_linked_keg" });
    w.fail.add("lsof -nP");
    expect((await decide()).decision).toBe("busy_unknown");
    expect(w.mutations()).toEqual([]);
    expect(flat(w)).not.toContain("probe");
  } finally { rmSync(dir, { recursive: true }); }
});

test("every documented exit 1 decision is loud, including a disabled interrupted run", async () => {
  const { dir, w, target } = await setup(false);
  try {
    seed(dir, { journal: { step: "upgrading" } });
    const result = await updater.run(w.deps(), target);
    expect(result.decision).toBe("interrupted_run_pending");
    expect(w.calls).toEqual([]);
    expect(updater.LOUD).toContain(result.decision);
    const readme = readFileSync("src/hubupdate/README.md", "utf8");
    const words = readme.split("**Exit 1**")[1].split("\n\n")[0];
    expect([...words.matchAll(/`(\w+)`/g)].map(m => m[1]).sort()).toEqual([...updater.LOUD].sort());
  } finally { rmSync(dir, { recursive: true }); }
});
