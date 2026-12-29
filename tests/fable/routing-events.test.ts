import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyRouting } from "../../src/fable/routing";
import { fakeHub, state } from "./fixtures";

test("owed partition history never blocks routing while the log stays dead", async () => {
  const dir = mkdtempSync(join(tmpdir(), "routing-events-"));
  const path = join(dir, "state"), events = join(dir, "events");
  const hub = { ...fakeHub(), reloadBindings: async () => {} };
  const load = () => JSON.parse(readFileSync(path, "utf8"));
  try {
    await applyRouting(state(), "partition", hub, { path, events });
    let writes = 0;
    await applyRouting(load(), "partition", hub, { path, get events() { return ++writes === 1 ? events : dir; } });
    const counts = [];
    for (const account of hub.obs) {
      account.quota!.signals!["Anthropic-Ratelimit-Unified-7d-Utilization"] = "1";
      hub.calls.length = 0;
      await expect(applyRouting(load(), "run", hub, { path, events: dir })).rejects.toThrow(/EISDIR/);
      counts.push(hub.calls.length);
    }
    expect(counts).toEqual([2, 1]);
    await applyRouting(load(), "run", hub, { path, events });
    const lines = readFileSync(events, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(lines).toHaveLength(4);
    expect(lines[3]).toMatchObject({ op: lines[2].op, status: "readback" });
  } finally { rmSync(dir, { recursive: true }); }
});

for (const stop of ["failed append", "before append", "after append", "missing final LF"]) {
  test(`owed OFF history survives ${stop} exactly once`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "routing-events-"));
    const path = join(dir, "state"), events = join(dir, "events");
    const hub = fakeHub();
    const load = () => JSON.parse(readFileSync(path, "utf8"));
    const shipped: string[] = [];
    const ch = { async insert(_: string, rows: readonly unknown[]) {
      shipped.push(...rows.map(row => (row as { payload: string }).payload));
    } };
    let writes = 0, snapshot = "";
    try {
      await applyRouting(state(), "off", hub, {
        path, who: "dashboard",
        get events() {
          if (++writes <= hub.obs.length) return events;
          snapshot = readFileSync(path, "utf8");
          return stop === "after append" || stop === "missing final LF" ? events : dir;
        },
      });
      const restart = stop === "failed append" ? load() : JSON.parse(snapshot);
      expect(restart.applied).toBe("OFF");
      const owed = restart.pendingReadbacks[0];
      if (stop === "missing final LF") {
        const log = readFileSync(events);
        expect(log.toString().endsWith(JSON.stringify(owed) + "\n")).toBe(true);
        truncateSync(events, log.length - 1);
        writeFileSync(path, snapshot);
      }
      if (stop === "failed append") await applyRouting(restart, "run", hub, { path, events: dir });
      await applyRouting(stop === "failed append" ? load() : restart, "run", hub, { path, events, ch });
      await applyRouting(load(), "run", hub, { path, events, ch });
      const log = readFileSync(events, "utf8");
      expect(shipped).toHaveLength(3);
      expect(shipped[2]).toBe(JSON.stringify(owed));
      expect(log).toBe(shipped.join("\n") + "\n");
      const lines = log.trim().split("\n").map(line => JSON.parse(line));
      expect(lines).toHaveLength(3);
      expect(lines[2]).toEqual(owed);
      expect(load().pendingReadbacks).toBeUndefined();
      expect(lines[2]).toMatchObject({ op: lines[0].op, stage: "off", status: "readback", who: "dashboard" });
      expect(hub.calls).toHaveLength(2);
    } finally { rmSync(dir, { recursive: true }); }
  });
}

for (const mode of ["partition", "off"] as const) {
  test(`run reports the history error after saving confirmed ${mode}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "routing-events-"));
    const path = join(dir, "state"), events = join(dir, "events");
    const hub = { ...fakeHub(), reloadBindings: async () => {} };
    const initial = state();
    initial.mode = initial.requested.mode = mode;
    initial.applied = mode === "partition" ? "OFF" : "ON";
    initial.partitionReadbackLogged = true;
    const intents = mode === "partition" ? 1 : hub.obs.length;
    let writes = 0;
    try {
      await expect(applyRouting(initial, "run", hub, {
        path,
        get events() { return ++writes === intents + 1 ? dir : events; },
      })).rejects.toThrow(/EISDIR/);
      expect(writes).toBe(intents + 1);
      const saved = JSON.parse(readFileSync(path, "utf8"));
      expect(saved.applied).toBe(mode === "partition" ? "ON" : "OFF");
      expect(saved.pending).toBeUndefined();
      if (mode === "partition") expect(saved.partitionReadbackLogged).toBe(false);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test(`${mode} keeps confirmation when only the history readback fails`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "routing-events-"));
    const path = join(dir, "state"), events = join(dir, "events");
    const hub = { ...fakeHub(), reloadBindings: async () => {} };
    const initial = state();
    initial.partitionReadbackLogged = true;
    const intents = mode === "partition" ? 1 : hub.obs.length;
    let writes = 0;
    try {
      const result = await applyRouting(initial, mode, hub, {
        path, who: "dashboard",
        // A directory rejects the append, leaving the intent log readable.
        get events() { return ++writes === intents + 1 ? dir : events; },
      });
      expect(writes).toBe(intents + 1);
      expect(hub.calls.length).toBeGreaterThan(0);
      expect(result.applied).toBe(mode === "partition" ? "ON" : "OFF");
      expect(result).toMatchObject({ historyWriteFailed: true });
      expect(result.reason).toContain("could not write");
      const saved = JSON.parse(readFileSync(path, "utf8"));
      expect(saved.applied).toBe(result.applied);
      expect(saved.pending).toBeUndefined();
      expect(saved.partitionReadbackLogged).toBeFalsy();
      expect(readFileSync(events, "utf8")).not.toContain("readback");
      if (mode === "partition") {
        await applyRouting(saved, "run", hub, { path, events });
        expect(readFileSync(events, "utf8")).toContain('"status":"readback"');
      }
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test(`${mode} refuses a failed history intent and an unconfirmed patch`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "routing-events-"));
    const path = join(dir, "state");
    const hub = { ...fakeHub(), reloadBindings: async () => {} };
    try {
      await expect(applyRouting(state(), mode, hub, { path, events: dir })).rejects.toThrow();
      expect(hub.calls).toHaveLength(0);
      hub.obs[0].priority = 42;
      hub.patch = async () => {};
      await expect(applyRouting(state(), mode, hub, { path, events: join(dir, "events") }))
        .rejects.toThrow(/unconfirmed/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
}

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
