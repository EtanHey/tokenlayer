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
    s.policy = { exceptions: {}, desired: {
      a: {priority: 100, excluded_models: [...list]}, b: {priority: 50, excluded_models: null},
    }};
  }
  return { s, hub, api, parser, run, rest };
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

test("only widen a saved full exclusion, even when a fresh plan would narrow", async () => {
  const {s, hub, run, rest} = setup(models, true);
  rest([models[0]]);
  await run();
  expect(hub.calls).toEqual([{id:"a", fields:{excluded_models:null}}]);
  expect(s.applied).not.toBe("ON");
  rest([]);
  expect([await run(), await run()]).toEqual([0,0]);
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

for (const kind of ["unknown", "partial", "foreign", "unreadable", "changed"]) {
  test(`no empty catalog repair for ${kind} evidence`, async () => {
    const {s, hub, parser, run} = setup(models, true);
    if (kind === "unknown") delete s.policy;
    if (kind === "partial") s.policy!.desired.a.excluded_models = models.slice(1);
    if (kind === "foreign") hub.obs[0].excluded_models = ["*"];
    if (kind === "unreadable") parser.request = async <T>() => ({} as T);
    if (kind === "changed") hub.obs[1].auth_index = "different";
    await expect(run()).rejects.toThrow();
    expect(hub.calls).toHaveLength(0);
  });
}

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
