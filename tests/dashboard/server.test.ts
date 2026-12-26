import { mkdirSync, mkdtempSync as createTemp, readFileSync, rmSync as removeTemp, writeFileSync } from 'node:fs';
import { tmpdir } from "node:os";
import { afterEach, test, expect } from "bun:test";
import { createHandler } from "../../src/dashboard/server";
import { fakeHub, models, state } from "../fable/fixtures";
// Provider-shaped, so a future redaction regex is exercised too (r5).
const leak = "sk-ant-api03-" + "q".repeat(80);
test("identity, CSRF and safe failures", async () => {
  const handler = createHandler({
    logins: ["owner"],
    origin: "https://dash.test",
    secret: leak,
    hub: {
      observations: async () => {
        throw Error(leak);
      },
    } as any,
    ch: {} as any,
  });
  expect((await handler(new Request("https://dash.test/api/state"))).status).toBe(403);
  const r = await handler(
    new Request("https://dash.test/api/accounts", { headers: { "Tailscale-User-Login": "owner" } }),
  );
  expect(r.status).toBe(503);
  expect(await r.text()).not.toContain(leak);
  expect(
    (
      await handler(
        new Request("https://dash.test/api/resets", {
          method: "POST",
          headers: { "Tailscale-User-Login": "owner" },
        }),
      )
    ).status,
  ).toBe(403);
});
test("GET contracts with fake hub and ClickHouse; retired POST still checks origin", async () => {
  const dir = ownedTemp(tmpdir() + "/dashboard-");
  const handler = createHandler({
    logins: ["owner"],
    origin: "https://dash.test",
    secret: "secret",
    path: dir + "/state",
    events: dir + "/events",
    hub: {
      observations: async () => [{ id: "claude-test.json", email: "test", status: "active", cooldowns: [] }],
      catalog: async () => ["claude-fable-5-2"],
    } as any,
    ch: { queryJSON: async () => [] },
  });
  const headers = { "Tailscale-User-Login": "owner" };
  for (const path of [
    "state",
    "accounts",
    "metrics?window=48h",
    "metrics?window=7d",
    "burn",
    "recommendation",
  ])
    expect((await handler(new Request("https://dash.test/api/" + path, { headers }))).status).toBe(200);
  const page = await (await handler(new Request("https://dash.test/", { headers }))).text();
  const token = page.match(/content="([a-f0-9]+)"/)![1];
  const post = (origin: string, body: unknown) =>
    handler(
      new Request("https://dash.test/api/switch", {
        method: "POST",
        headers: { ...headers, Origin: origin, "X-CSRF-Token": token, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  expect((await post("https://evil.test", {})).status).toBe(403);
  expect((await post("https://dash.test", { mode: "auto", strict: true, spillover: false })).status).toBe(
    410,
  );
});

test("Fable split POST uses the same policy writes, durable intent and readback in both directions", async () => {
  const { hub, path, events, post, get } = splitFixture();
  const off = await post({ mode: "off" });
  expect(off.status).toBe(200);
  expect(await off.json()).toMatchObject({ applied: "OFF", requested: { mode: "off" } });
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ applied: "OFF", requested: { mode: "off" } });
  expect(hub.calls).toHaveLength(2);
  expect(hub.calls.map(c => c.fields)).toEqual(Array(2).fill({ excluded_models: null, priority: null }));
  expect(await hub.catalog("a")).toEqual(models);
  expect(hub.obs.every(c => !Object.hasOwn(c, "priority"))).toBe(true);

  const on = await post({ mode: "partition" });
  expect(on.status).toBe(200);
  expect(await on.json()).toMatchObject({ applied: "ON", requested: { mode: "partition", fableAccount: "a" } });
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ applied: "ON", requested: { mode: "partition" } });
  expect(await hub.catalog("a")).toEqual([models[0]!]);
  expect(hub.obs.map(c => c.priority)).toEqual([100, 50]);
  expect(await (await get("state")).json()).toMatchObject({ applied: "ON", events: [
    expect.objectContaining({ stage: "off", status: "intent" }),
    expect.objectContaining({ stage: "off", status: "intent" }),
    expect.objectContaining({ stage: "off", status: "readback", actor: "you, from this page" }),
    expect.objectContaining({ stage: "partition", status: "intent" }),
    expect.objectContaining({ stage: "partition", status: "readback", actor: "you, from this page" }),
  ] });
  expect(readFileSync(events, "utf8")).toContain('"who":"dashboard"');
});

test("Fable split POST requires allowlisted identity, the same origin and a login-bound CSRF token", async () => {
  const { hub, post } = splitFixture();
  const mode = { mode: "off" };
  expect((await post(mode, { "Tailscale-User-Login": "" })).status).toBe(403);
  expect((await post(mode, { "Tailscale-User-Login": "second" })).status).toBe(403);
  expect((await post(mode, { "X-CSRF-Token": "" })).status).toBe(403);
  expect((await post(mode, { Origin: "https://wrong.test" })).status).toBe(403);
  expect((await post({ mode: "drain" })).status).toBe(400);
  expect((await post({ mode: "partition", account: "b" })).status).toBe(400);
  expect(hub.calls).toEqual([]);
});

test("Fable split POST reports failed readback and a later partition supersedes the unfinished OFF", async () => {
  const { path, events, post, get } = splitFixture(true);
  const result = await post({ mode: "off" });
  expect(result.status).toBe(503);
  expect(await result.json()).toEqual({ error: "The hub could not confirm the change." });
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ applied: "UNKNOWN", requested: { mode: "off" } });
  expect(readFileSync(events, "utf8")).not.toContain('"status":"readback"');
  expect((await post({ mode: "partition" })).status).toBe(200);
  expect(await (await get("state")).json()).toMatchObject({ applied: "ON", requested: { mode: "partition" } });
});

test("routing history skips broken lines and non-objects without exposing them", async () => {
  const { events, get } = splitFixture();
  writeFileSync(events, [
    '{"who":"proof","index":1,"auth_index":2,"baseline":{}}',
    '{"private":1}{}', 'null', '7', '[]', '"private"', '{"n":2}', '{"private":',
  ].join("\n"));
  const response = await get("state");
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.events).toEqual([{ who: "proof", actor: "a proof run" }, { n: 2, actor: "the controller" }]);
  expect(body.skippedEvents).toBe(6);
  expect(JSON.stringify(body)).not.toContain("private");
});

test("routing history keeps clean responses unchanged and limits the window to 50", async () => {
  const { events, get } = splitFixture();
  for (const count of [0, 60]) {
    const rows = Array.from({ length: count }, (_, n) => ({ n }));
    writeFileSync(events, rows.map(row => JSON.stringify(row)).join("\n"));
    const body = await (await get("state")).json();
    expect(body.events).toEqual(rows.slice(-50).map(row => ({ ...row, actor: "the controller" })));
    expect(body).not.toHaveProperty("skippedEvents");
  }
});

test("routing history reports an unknown count when the log cannot be read", async () => {
  const { events, get } = splitFixture();
  mkdirSync(events);
  const response = await get("state");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ events: [], skippedEvents: null, requested: { mode: "partition" } });
});

test("routing history cannot turn a confirmed split into a failed POST", async () => {
  const { events, post, hub } = splitFixture();
  delete hub.obs[1]!.priority;
  writeFileSync(events, '{"private":1}{}\n');
  const response = await post({ mode: "partition" });
  expect(hub.calls).toHaveLength(1);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ applied: "ON", skippedEvents: 1 });
});

function splitFixture(ignoreWrites = false) {
  const dir = ownedTemp(tmpdir() + "/dashboard-split-");
  const path = dir + "/state", events = dir + "/events", origin = "https://dash.test";
  const hub = { ...fakeHub(), reloadBindings: async () => {} };
  hub.rules.a = models.slice(1);
  hub.obs[0]!.priority = 100;
  hub.obs[1]!.priority = 50;
  if (ignoreWrites) hub.patch = async () => {};
  const initial = state();
  initial.mode = initial.requested.mode = "partition";
  writeFileSync(path, JSON.stringify(initial));
  const handle = createHandler({ path, events, hub: hub as any, ch: { queryJSON: async () => [] },
    logins: ["owner", "second"], origin, secret: "fixture" });
  const login = { "Tailscale-User-Login": "owner" };
  const get = (route: string) => handle(new Request(origin + "/api/" + route, { headers: login }));
  async function post(body: unknown, overrides = {}) {
    const page = await (await handle(new Request(origin + "/routing", { headers: login }))).text();
    const token = page.match(/name="csrf-token" content="([a-f0-9]+)"/)![1]!;
    return handle(new Request(origin + "/api/fable-split", { method: "POST", body: JSON.stringify(body),
      headers: { ...login, Origin: origin, "X-CSRF-Token": token, "Content-Type": "application/json", ...overrides } }));
  }
  return { hub, path, events, post, get };
}

test("unsupported methods advertise allowed methods", async () => {
  const handle = createHandler({ logins: ["owner"], origin: "https://dash.test",
    secret: "fixture", hub: {} as any, ch: {} as any });
  const response = await handle(new Request("https://dash.test/api/state", {
    method: "DELETE", headers: { "Tailscale-User-Login": "owner" },
  }));
  expect(response.status).toBe(405);
  expect(response.headers.get("Allow")).toBe("GET, POST");
});

const ownedDirs = new Set<string>();
function ownedTemp(prefix: string) { const dir = createTemp(prefix); ownedDirs.add(dir); return dir; }
afterEach(() => { for (const dir of ownedDirs) removeTemp(dir, { recursive: true, force: true }); ownedDirs.clear(); });
