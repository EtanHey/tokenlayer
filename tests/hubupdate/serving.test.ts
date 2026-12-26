import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, rmSync, statSync } from "node:fs";
import * as updater from "../../src/hubupdate/run";
import { flat, seed, setup, state } from "./world";

for (const phase of ["upgrade", "recovery"]) {
  for (const change of ["gone", "wrong keg", "restart", "churn"]) {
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
        let probes = 0;
        w.dispatch = args => {
          const output = dispatch(args);
          if (args[0] === "probe" && (recovering || w.running?.version === w.stable)) {
            probes++;
            if (change === "gone") w.running = null;
            else if (change === "wrong keg") w.running!.version = "8.0.1";
            else if (change === "churn" || probes === 1) w.respawn();
          }
          return output;
        };
        const result = await updater.run(w.deps(), target);
        expect(probes).toBeGreaterThan(0);
        if (change === "restart") {
          expect(result.decision).toBe(recovering ? "recovered" : "upgraded");
          expect(probes).toBe(2);
          expect(state(dir).journal).toBeUndefined();
        } else {
          expect(result.decision).toBe(recovering ? "rollback_failed" : "rolled_back");
          expect(state(dir).lastSuccess).toBeUndefined();
          if (recovering) expect(state(dir).journal.step).toBe("rolling_back");
          if (change === "churn") expect(probes).toBe(2);
        }
      } finally { rmSync(dir, { recursive: true }); }
    });
  }
}

test("dry run refreshes metadata and distinguishes the linked keg from the listener", async () => {
  const { dir, w, target } = await setup(false);
  try {
    w.stable = w.linked!;
    const decide = () => updater.run(w.deps(), target);
    expect((await decide()).decision).toBe("up_to_date");
    expect(flat(w).slice(0, 2)).toEqual(["brew update", "brew info"]);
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
