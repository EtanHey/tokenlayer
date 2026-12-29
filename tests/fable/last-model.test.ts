import { expect, test } from "bun:test";
import { executeDrain } from "../../src/fable/drain";
import { Hub } from "../../src/fable/io";
import { restoreOff } from "../../src/fable/off";
import { fakeHub, models, state } from "./fixtures";

function setup(list = models, stuck = false) {
  const s = state(), hub = fakeHub();
  s.mode = "partition";
  for (const c of hub.obs) {
    s.baseline[c.id].models = [...list];
    c.priority = c.id === "a" ? 100 : 50;
    c.quota!.signals!["Anthropic-Ratelimit-Unified-7d-Reset"] =
      String(Math.floor(Date.now()/1000) + (c.id === "a" ? 3600 : 7200));
  }
  // Exercise the real parser, including its rejection of empty lists.
  const parser = new Hub("", "");
  parser.request = async <T>(_: string, path: string) => {
    const id = path.split("=")[1];
    return { models: s.baseline[id].models.filter(m => !hub.rules[id].includes(m)).map(id => ({id})) } as T;
  };
  const api = { ...hub, catalog: parser.catalog.bind(parser), reloadBindings: async () => {} };
  const run = async () => {
    const before = hub.calls.length;
    await executeDrain(s, api, () => {});
    return hub.calls.length - before;
  };
  function rest(names: string[]) {
    hub.obs[0].cooldowns = names.map(model_key => ({scope: "model", model_key, remaining_seconds: 60}));
  }
  if (stuck) {
    hub.rules.a = [...list];
    // The old writer journaled the shrink, then readback failed before it could save the plan.
    s.reload = {from:"a", to:"b", retryAt:0, failures:0};
    s.applied = "DEGRADED";
    s.reason = "catalog unreadable or empty";
  }
  return { s, hub, api, run, rest };
}

for (const size of [1,3]) for (const refused of [false,true]) {
  test(`${size} models, Fable refused=${refused}: hand over once, then restore once`, async () => {
    const list = models.slice(0,size);
    const {s, hub, run, rest} = setup(list);
    const signals = hub.obs[0].quota!.signals!;
    if (refused) signals["Anthropic-Ratelimit-Unified-7d_oi-Status"] = "rejected";
    rest(list.slice(refused ? 1 : 0));
    const results = [await run().catch(e => e.message)];
    const top = s.drainTop;
    rest([]);
    signals["Anthropic-Ratelimit-Unified-7d_oi-Status"] = "allowed";
    results.push(await run().catch(e => e.message), await run().catch(e => e.message));
    expect(results).toEqual([2,2,0]);
    expect([top,s.drainTop]).toEqual(["b","a"]);
    expect(hub.calls.every(c => c.fields.excluded_models === null)).toBe(true);
  });
}

test("an old empty catalog with a journal but no saved plan stops the pass without writes", async () => {
  const {s, hub, run} = setup(models, true);
  expect(s.policy).toBeUndefined();
  await expect(run()).rejects.toThrow("catalog unreadable or empty");
  expect(hub.calls).toHaveLength(0);
  expect(s.applied).toBe("DEGRADED");
  expect(s.reason).toBe("catalog unreadable or empty");
  expect(s.reload).toEqual({from:"a", to:"b", retryAt:0, failures:0});
});

test("keep the uncovered model and skip exclusions when the peer is out", async () => {
  const {s, hub, run, rest} = setup();
  rest(models.slice(0,2));
  expect(await run()).toBe(1);
  expect(hub.rules.a).toEqual(models.slice(0,2));
  s.baseline.b.models = models.slice(0,2);
  rest(models);
  expect(await run()).toBe(0);
  hub.obs[1].unavailable = true;
  expect(await run()).toBe(1);
  expect([hub.rules.a, s.drainTop]).toEqual([[], "a"]);
});

test("untimed split without Fable keeps both lists open", async () => {
  const {s, hub, run} = setup(models.slice(1));
  s.fableSplit = "fable-on-a";
  expect([await run(), hub.rules.a, s.drainTop]).toEqual([2, [], "b"]);
});

test("fixed split without Fable releases sessions once when b returns", async () => {
  const {s, hub, api, run} = setup(models.slice(1));
  s.fableSplit = "fable-on-a";
  let releases = 0;
  api.reloadBindings = async () => { releases++; };
  hub.obs[1].unavailable = true;
  await run();
  expect(s.drainTop).toBe("a");
  hub.obs[1].unavailable = false;
  expect([await run(), await run(), s.drainTop]).toEqual([2,0,"b"]);
  expect(releases).toBe(1);
});

test("OFF retries a failed clear even when no catalog lists Fable", async () => {
  const { s, hub, api } = setup(models.slice(1));
  api.registry = async () => models.slice(1);
  delete hub.obs[1].priority;
  hub.rules.b = ["claude-fable-*"];
  api.patch = async (id, fields) => {
    if (id === "b") throw Error("write failed");
    await hub.patch(id, fields);
  };
  let saved = structuredClone(s);
  const restore = () => restoreOff(structuredClone(saved), api, "clear", state => { saved = structuredClone(state); }, () => {});
  await expect(restore()).rejects.toThrow("OFF");
  expect(saved.applied).toBe("UNKNOWN");
  expect(saved.pending?.op).toBe("clear");
  expect(hub.rules.b).toEqual(["claude-fable-*"]);
  api.patch = hub.patch;
  await restore();
  expect(saved.applied).toBe("OFF");
  expect(hub.rules.b).toEqual([]);
});

test("OFF clears the rules and ON converges after a lost second write", async () => {
  const {s, hub, api, run, rest} = setup(models, true);
  await restoreOff(s, api, "off", () => {}, () => {});
  expect(s.applied).toBe("OFF");
  expect(hub.calls).toHaveLength(2);
  s.mode = "partition";
  rest(models);
  api.patch = async (id, fields) => { if (id === "b") await hub.patch(id, fields); };
  await expect(run()).rejects.toThrow("unconfirmed");
  api.patch = hub.patch;
  expect([await run(), await run(), s.drainTop]).toEqual([1,0,"b"]);
});
