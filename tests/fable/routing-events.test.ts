import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyRouting } from "../../src/fable/routing";
import { fakeHub, state } from "./fixtures";

test.each(["OFF", "ON"] as const)("daemon run records partition once when it starts from %s without a recorded ON", async (applied) => {
  const dir = mkdtempSync(join(tmpdir(), "routing-events-"));
  const options = { path: join(dir, "state"), events: join(dir, "events") };
  const readEvents = () => existsSync(options.events)
    ? readFileSync(options.events, "utf8").trim().split("\n").map(line => JSON.parse(line))
    : [];
  const hub = { ...fakeHub(), reloadBindings: async () => {} };
  const initial = state();
  initial.mode = initial.requested.mode = "partition";
  initial.applied = applied;
  if (applied === "ON") {
    hub.obs[0].priority = 100;
    hub.obs[1].priority = 50;
    hub.rules.a = initial.baseline.a.models.slice(1);
  }
  try {
    const active = await applyRouting(initial, "run", hub, options);
    expect(active.applied).toBe("ON");
    const events = readEvents();
    expect(events.map(({ stage, status }) => [stage, status])).toEqual([
      ["partition", "intent"], ["partition", "readback"],
    ]);
    expect(events[0].op).toBe(events[1].op);
    expect(events[1].observed === true).toBe(applied === "ON");
    if (applied === "ON") expect(hub.calls).toEqual([]);
    await applyRouting(JSON.parse(readFileSync(options.path, "utf8")), "run", hub, options);
    expect(readEvents()).toEqual(events);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
