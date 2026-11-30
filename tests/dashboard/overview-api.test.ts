import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fakeHub, state } from "../fable/fixtures";
import { createHandler } from "../../src/dashboard/server";


const now = Date.now();
const dir = mkdtempSync(tmpdir() + "/dash-top-api-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(dir + "/state.json", JSON.stringify(state()));
const queries: string[] = [];
function handler(hub = fakeHub()) {
  return createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "s", hub: hub as any,
    path: dir + "/state.json", events: dir + "/events.jsonl", m4: async () => ({ state: "missing", usage: null, fetched_at: null }),
    ch: { queryJSON: async (sql: string) => {
      queries.push(sql);
      if (sql.includes("ship_heartbeat"))
        return [{ machine: "m1", last_beat: now - 20_000, result: "ok", error_class: "", now },
          { machine: "m4", last_beat: now - 47 * 60_000, result: "ok", error_class: "", now }] as any;
      if (sql.includes("running_now")) return [{ machine: "m4", running_now: "2", last_hour: "5", last_event: now }] as any;
      if (sql.includes("AS now")) return [{ now }] as any;
      return [];
    } } });
}
const get = (h: ReturnType<typeof handler>, path: string, login = "owner") =>
  h(new Request("https://dash.test" + path, { headers: login ? { "Tailscale-User-Login": login } : {} }));

test("GET /api/agents: BrainBar's JSON, both Macs, behind the same login", async () => {
  const h = handler();
  expect((await get(h, "/api/agents", "")).status).toBe(403);
  expect((await get(h, "/api/agents", "stranger")).status).toBe(403);
  queries.length = 0;
  const r = await get(h, "/api/agents");
  expect(r.status).toBe(200);
  expect(r.headers.get("Cache-Control")).toBe("no-store");
  expect(await r.json()).toEqual({ as_of: new Date(now).toISOString(), macs: [
    { mac: "m1", running_now: 0, last_hour: 0, heartbeat_age_s: 20 },
    { mac: "m4", running_now: 2, last_hour: 5, heartbeat_age_s: 2820 },
  ] });
  // BrainBar's poll stays cheap: no week-long hourly read.
  expect(queries.some(q => q.includes("AS hour"))).toBe(false);
});

test("GET /api/agents is read-only: a POST without the CSRF token is refused", async () => {
  const r = await handler()(new Request("https://dash.test/api/agents",
    { method: "POST", headers: { "Tailscale-User-Login": "owner", Origin: "https://dash.test" } }));
  expect(r.status).toBe(403);
});

// 29 Nov: a capped account showed 100% after its reset had refilled it.
test("GET /api/overview: an account with no reading since its reset says so, with no percentage", async () => {
  const hub = fakeHub();
  for (const c of hub.obs) {
    c.quota!.observed_at = new Date(now - 3 * 3_600_000).toISOString();
  }
  const past = String(Math.floor((now - 2 * 3_600_000) / 1000));
  Object.assign(hub.obs[1]!.quota!.signals!, { "Anthropic-Ratelimit-Unified-7d-Utilization": "1",
    "Anthropic-Ratelimit-Unified-7d-Status": "rejected", "Anthropic-Ratelimit-Unified-7d-Reset": past });
  const r = await get(handler(hub), "/api/overview");
  expect(r.status).toBe(200);
  const body = await r.json();
  const b = body.accounts.find((a: any) => a.label === "b");
  expect(b.weekly.state).toBe("reset-since");
  expect(b.weekly.pct).toBeNull();
  expect(body.burn.find((r: any) => r.label === "b").weekly.outlook.kind).toBe("reset-since");
  expect(b.weekly.words).toStartWith("No reading since its reset at ");
  expect(body.window).toBe("straight line through the last 180 min of hub readings");
  expect(body.limits.quotaStaleMin).toBe(10);
  expect(JSON.stringify(body)).not.toContain("@"); // short labels only
});


test("overview window validation, aggregate shape and effective catalogs", async () => {
  const hub = fakeHub();
  hub.rules.a = ["claude-opus-5-5", "claude-sonnet-5-5"];
  const h = handler(hub);
  for (const window of ["1h", "3h", "6h"]) {
    const r = await get(h, "/api/overview?window=" + window);
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(Object.keys(body).sort()).toEqual(["accounts", "agents", "as_of", "burn", "history", "limits", "routing", "spend", "window"]);
    expect(body.accounts[0].models).toEqual(["claude-fable-5-2"]);
    expect(body.accounts[0]).toHaveProperty("read_at");
    expect(body.accounts[0]).toHaveProperty("stale");
    expect(body.burn).toHaveLength(2);
    expect(body.agents.macs.map((m: any) => m.mac)).toEqual(["m1", "m4"]);
    expect(body.agents.macs[0]).toHaveProperty("last_day");
    expect(body.history).toBeArray();
    expect(body.spend.window).toBe("current ISO week (Asia/Jerusalem)");
  }
  for (const window of ["0h", "24h", "3", "3h' OR 1=1"]) {
    expect((await get(h, "/api/overview?window=" + encodeURIComponent(window))).status).toBe(400);
  }
  expect((await get(h, "/api/overview", "")).status).toBe(403);
  expect(hub.calls).toEqual([]);
});
