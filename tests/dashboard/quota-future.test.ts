import { expect, test } from "bun:test";
import { quota } from "../../src/dashboard/server";

// R-255b #1: the controller's planner rejects a quota observation more than 60 s in the future (#254, src/fable/core.ts),
// so the page must not treat one as a current reading either (it would name a blocker and a reset the planner ignored).
test("a quota reading more than 60 s in the future is stale; up to 60 s of clock skew is not", () => {
  const at = (ms: number) => ({ observed_at: new Date(Date.now() + ms).toISOString(),
    signals: { "anthropic-ratelimit-unified-7d-utilization": "1", "anthropic-ratelimit-unified-7d-status": "rejected" } }) as any;
  expect(quota(at(2 * 60_000), "7d").stale).toBe(true);
  expect(quota(at(30_000), "7d").stale).toBe(false);
  expect(quota(at(-60_000), "7d").stale).toBe(false);
});
