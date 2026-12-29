import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { run } from "../../src/hubupdate/run";
import { setup } from "./world";

for (const [replyMs, decision] of [
  [6_999, "upgraded"],
  [7_000, "upgraded"],
  [7_001, "aborted_busy"],
] as const) {
  test(`idle recheck with a 7000 ms deadline and final zero at ${replyMs} ms`, async () => {
    const { dir, w, target } = await setup();
    try {
      w.afterUpgrade = () => {
        // Busy at 0, zero at 2 and 4 s. The final poll starts at 6 s.
        let polls = 0;
        w.inflight = () => {
          polls++;
          if (polls === 4) w.clock += replyMs - 6_000;
          return { status: 200, body: JSON.stringify({ in_flight: polls === 1 ? 3 : 0, by_provider: {} }) };
        };
      };
      const out = await run(w.deps(), { ...target, pollMs: 2_000, recheckConfirmMs: 4_000, recheckWaitMs: 7_000 });
      expect(out.decision).toBe(decision);
      expect(out.recheck).toMatchObject({
        verdict: decision === "upgraded" ? "idle" : "busy", signal: "in_flight",
        polls: 4, nonZeroPolls: 1, maxInFlight: 3, waitedMs: replyMs,
      });
      expect(w.calls.some(a => a[1] === "kickstart")).toBe(decision === "upgraded");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
}
