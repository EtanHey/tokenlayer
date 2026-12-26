import { expect, test } from "bun:test";
import { executeDrain } from "../../src/fable/drain";
import { execute, observe } from "../../src/fable/io";
import { plan } from "../../src/fable/core";
import { status } from "../../src/fable/status";
import { fakeHub, state } from "./fixtures";

const hour = 3600000;

for (const mode of ["partition", "drain"] as const) {
  test(`${mode} status confirms the writer's plan even when idle history favors the other account`, async () => {
    const s = state();
    s.mode = mode;
    let reads = 0;
    const hub = { ...fakeHub(), lastWeekly: async () => {
      reads++;
      return { u: 0.2, reset: Date.now() + hour, status: "allowed", observed_at: new Date().toISOString() };
    } };
    hub.obs[1].quota = null;
    hub.obs[1].model_quotas = {};
    await executeDrain(s, hub, () => {});
    expect(s.applied).toBe("ON");
    const result = await status(structuredClone(s), hub);
    expect(result.applied).toBe("ON");
    expect(result.policy?.desired).toEqual(s.policy?.desired);
    expect(reads).toBe(0);

    hub.obs[0].priority = 0;
    const drift = await status(structuredClone(s), hub);
    expect(drift.applied).toBe("UNKNOWN");
    expect(drift.reason).toBe("routing not confirmed");
  });
}

test("manual status still uses a past reset to estimate an idle account's new window", async () => {
  const s = state();
  const hub = fakeHub();
  hub.obs[1].quota = null;
  hub.obs[1].model_quotas = {};
  const history = { ...hub, lastWeekly: async () => ({
    u: 0.95, reset: Date.now() - hour, status: "allowed", observed_at: new Date(Date.now() - 2 * hour).toISOString(),
  }) };
  await execute(s, plan(s, await observe(s, history)), history, "test", () => {}, () => {});
  // Migration defaults legacy states to drain. Select manual after migration.
  const manual = (next: typeof s) => { next.mode = "manual"; };
  expect((await status(structuredClone(s), history, manual)).applied).toBe("ON");
  expect((await status(structuredClone(s), hub, manual)).applied).toBe("UNKNOWN");
});
