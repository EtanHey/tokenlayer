import {labelHash} from "../../src/lib/hash";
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
let handlerSerial = 0;
function handler(hub = fakeHub(), options: { failSQL?: string; saved?: ReturnType<typeof state>; seasonalRows?: any[]; beats?: any[]; requestRows?: {credential: string; weekly_requests: number; fable_requests: number}[] } = {}) {
  const statePath = dir + `/state-${++handlerSerial}.json`;
  writeFileSync(statePath, JSON.stringify(options.saved ?? state()));
  return createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "s", hub: hub as any,
    vendors: async () => ({ error: "Vendor snapshot unavailable" }), agyQuota: async () => null, handReading: async () => null,
    path: statePath, events: dir + "/events.jsonl", m4: async () => ({ state: "missing", usage: null, fetched_at: null }),
    ch: { queryJSON: async (sql: string) => {
      queries.push(sql);
      if (options.failSQL && sql.includes(options.failSQL)) throw Error("private dependency detail");
      if (sql.includes(" AS available")) return options.seasonalRows ?? [];
      if (sql.includes("AS weekly_requests")) return (options.requestRows ?? []) as any;
      if (sql.includes("ship_heartbeat"))
        return options.beats ?? [{ machine: "m1", last_beat: now - 20_000, result: "ok", error_class: "", now },
          { machine: "m4", last_beat: now - 47 * 60_000, result: "ok", error_class: "", now }] as any;
      if (sql.includes("running_now")) return [{ machine: "m4", running_now: "2", last_hour: "5", last_event: now }] as any;
      if (sql.includes("AS now")) return [{ now }] as any;
      return [];
    } } });
}
const get = (h: ReturnType<typeof handler>, path: string, login = "owner") =>
  h(new Request("https://dash.test" + path, { headers: login ? { "Tailscale-User-Login": login } : {} }));

test("GET /api/vendors answers like an unknown address", async () => {
  const h = handler();
  const unknown = await get(h, "/api/unknown");
  const retired = await get(h, "/api/vendors");
  expect(unknown.status).toBe(404);
  expect(retired.status).toBe(unknown.status);
  expect(await retired.text()).toBe(await unknown.text());
});

test("GET /api/agents: BrainBar's JSON, both Macs, behind the same login", async () => {
  const h = handler();
  expect((await get(h, "/api/agents", "")).status).toBe(403);
  expect((await get(h, "/api/agents", "stranger")).status).toBe(403);
  queries.length = 0;
  const r = await get(h, "/api/agents");
  expect(r.status).toBe(200);
  expect(r.headers.get("Cache-Control")).toBe("no-store");
  expect(await r.json()).toEqual({ as_of: new Date(now).toISOString(), macs: [
    { mac: "m1", running_now: 0, last_hour: 0, heartbeat_age_s: 20, heartbeat_result: "ok", stale: false },
    { mac: "m4", running_now: 2, last_hour: 5, heartbeat_age_s: 2820, heartbeat_result: "ok", stale: true },
  ] });
  // BrainBar's poll stays cheap: no week-long hourly read.
  expect(queries.some(q => q.includes("AS hour"))).toBe(false);
});

test("GET /api/agents: a Mac whose last report failed a second ago says so, as /api/overview does", async () => {
  // The M1 has sent no beat at all: no age, no result, and not healthy.
  const h = handler(fakeHub(), { beats: [{ machine: "m4", last_beat: now - 1000, result: "error", error_class: "file_errors", now }] });
  const { macs } = await (await get(h, "/api/agents")).json();
  expect(macs).toEqual([
    { mac: "m1", running_now: 0, last_hour: 0, heartbeat_age_s: null, heartbeat_result: null, stale: true },
    { mac: "m4", running_now: 2, last_hour: 5, heartbeat_age_s: 1, heartbeat_result: "error", stale: true },
  ]);
  const page = (await (await get(h, "/api/overview")).json()).agents.macs;
  const pick = (m: any) => [m.mac, m.heartbeat_age_s, m.heartbeat_result, m.stale];
  expect(macs.map(pick)).toEqual(page.map(pick));
});

test("GET /api/agents is read-only: a POST without the CSRF token is refused", async () => {
  const r = await handler()(new Request("https://dash.test/api/agents",
    { method: "POST", headers: { "Tailscale-User-Login": "owner", Origin: "https://dash.test" } }));
  expect(r.status).toBe(403);
});

// 29 Nov: a capped account showed 100% after its reset had refilled it.
test("GET /api/overview: an account with no reading since its reset is full inferred with a rolled reset", async () => {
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
  expect(b.weekly.state).toBe("inferred-full");
  expect(b.weekly.pct).toBe(0);
  expect(body.burn.find((r: any) => r.label === "b").weekly.outlook.kind).toBe("full");
  expect(b.weekly.words).toStartWith("Full · inferred from its reset at ");
  expect(body.window).toBe("straight line through the last 180 min of hub readings");
  expect(body.limits.quotaStaleMin).toBe(10);
  expect(JSON.stringify(body)).not.toContain("@"); // short labels only
});


test("overview window validation, aggregate shape and effective catalogs", async () => {
  const hub = fakeHub();
  hub.rules.a = ["claude-opus-5-5", "claude-sonnet-5-5"];
  const h = handler(hub);
  for (const window of ["1h", "3h", "6h", "24h", "7d"]) {
    const r = await get(h, "/api/overview?window=" + window);
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(Object.keys(body).sort()).toEqual(["accounts", "agents", "as_of", "burn", "forecast", "history", "limits", "pace_span", "prediction", "routing", "spend", "window"]);
    expect(body.pace_span).toBe(window);
    expect(body.accounts[0].models).toEqual(["claude-fable-5-2"]);
    expect(body.accounts[0]).toHaveProperty("read_at");
    expect(body.accounts[0]).toHaveProperty("stale");
    expect(body.burn).toHaveLength(2);
    expect(body.agents.macs.map((m: any) => m.mac)).toEqual(["m1", "m4"]);
    expect(body.agents.macs[0]).toHaveProperty("last_day");
    expect(body.history).toBeArray();
    expect(body.spend.window).toBe("current ISO week (Asia/Jerusalem)");
  }
  // The week is asked for as a week of readings, never as the 24 h read relabelled.
  expect(queries.some(q => q.includes("INTERVAL 168 HOUR") && q.includes("ARRAY JOIN"))).toBe(true);
  for (const window of ["0h", "2h", "168h", "30d", "3", "3h' OR 1=1"]) {
    expect((await get(h, "/api/overview?window=" + encodeURIComponent(window))).status).toBe(400);
  }
  expect((await get(h, "/api/overview", "")).status).toBe(403);
  expect(hub.calls).toEqual([]);
});

for (const [mode, spill] of [["partition", false], ["partition", true], ["drain", false], ["off", false]] as const) {
  test(`routing roles and effective catalogs: ${mode}, spill=${spill}`, async () => {
    const hub = fakeHub();
    const saved = {...state(), mode, nonFableSpill: spill};
    if (mode === "partition") {
      hub.rules.a = spill ? [] : ["claude-opus-*", "claude-sonnet-*"];
      hub.rules.b = ["claude-fable-*"];
    }
    const body = await (await get(handler(hub, {saved}), "/api/overview")).json();
    expect(body.accounts.map((c: any) => c.role)).toEqual(mode === "partition"
      ? ["fable", "other"] : ["all models (by priority)", "all models (by priority)"]);
    for (const [i, id] of ["a", "b"].entries()) expect(body.accounts[i].models).toEqual(await hub.catalog(id));
    expect(body.routing.mode).toBe(mode);
    expect(body.routing.spill).toBe(spill);
  });
}
for (const [source, section] of [["AS folder", "spend"], ["ARRAY JOIN", "burn"], ["AS read_at", "history"],
  ["running_now", "agents"], ["ship_heartbeat", "agents"], ["AS agents", "agents"], ["SELECT toUnixTimestamp64Milli(now64(3)) AS now", "agents"]]) {
  test(`overview isolates ${section} failure (${source})`, async () => {
    const response = await get(handler(fakeHub(), {failSQL: source}), "/api/overview");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body[section!].error).toBeString();
    expect(JSON.stringify(body)).not.toContain("private dependency detail");
    expect(body.accounts).toHaveLength(2);
    if (section !== "spend") expect(body.spend.rows).toEqual([]);
    if (section !== "agents") expect(body.agents.macs).toHaveLength(2);
    if (section !== "burn") expect(body.burn).toHaveLength(2);
    if (section !== "history") expect(body.history).toEqual([]);
  });
}
for (const source of ["observations", "catalog"] as const) {
  test(`overview isolates hub ${source} failure`, async () => {
    const hub = fakeHub();
    hub[source] = async () => { throw Error("private hub detail"); };
    const response = await get(handler(hub), "/api/overview");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.accounts.error).toBeString();
    expect(body.burn.error).toBeString();
    expect(body.agents.macs).toHaveLength(2);
    expect(body.history).toEqual([]);
    expect(body.spend.rows).toEqual([]);
    expect(JSON.stringify(body)).not.toContain("private hub detail");
    expect((await get(handler(hub), "/api/agents")).status).toBe(200);
  });
}
for (const source of ["running_now", "ship_heartbeat", "SELECT toUnixTimestamp64Milli(now64(3)) AS now"]) {
  test(`agents returns 503 for its own failed query (${source})`, async () => {
    expect((await get(handler(fakeHub(), {failSQL: source}), "/api/agents")).status).toBe(503);
  });
}

// W1: the chart tooltip repeats each projection at the 24 h pace; the stat keeps the chosen window.
test("overview burn carries a 24 h pace beside the chosen window, and a failed 24 h read leaves burn intact", async () => {
  const body = await (await get(handler(), "/api/overview?window=3h")).json();
  expect(queries.some(q => q.includes("INTERVAL 24 HOUR") && q.includes("ARRAY JOIN"))).toBe(true);
  for (const b of body.burn) for (const w of ["weekly", "fable"]) {
    expect(b[w].pace_24h).toHaveProperty("per_hour");
    expect(b[w].pace_24h).toHaveProperty("run_out");
    expect(b[w].pace_24h.window).toBe("straight line through the last 24 h of hub readings");
  }
  const partial = await (await get(handler(fakeHub(), {failSQL: "INTERVAL 24 HOUR"}), "/api/overview")).json();
  expect(partial.burn).toHaveLength(2);
  expect(partial.burn[0].weekly.pace_24h).toBeNull();
});

// Separate model observations: other Claude traffic must not make a quiet Fable meter stale.
for (const count of [0, 3, null]) test(`held API proof: Fable requests ${count}`, async () => {
  const hub = fakeHub();
  const old = new Date(now - 8 * 3_600_000).toISOString();
  for (const c of hub.obs) {
    c.quota!.observed_at = old;
    c.quota!.signals!["Anthropic-Ratelimit-Unified-7d-Reset"] = String(Math.floor((now + 3_600_000) / 1000));
    c.quota!.signals!["Anthropic-Ratelimit-Unified-7d_oi-Reset"] = String(Math.floor((now + 3_600_000) / 1000));
  }
  const { labelHash } = await import("../../src/lib/hash");
  queries.length = 0;
  const body = await (await get(handler(hub, {failSQL: count === null ? "AS weekly_requests" : undefined,
    requestRows: hub.obs.map(c => ({credential: labelHash(c.auth_index), weekly_requests: 1732, fable_requests: count ?? 0}))
  }), "/api/overview")).json();
  expect(body.accounts[0].weekly.state).toBe("stale");
  expect(body.accounts[0].fable.state).toBe(count === 0 ? "held" : "stale");
  if (count === 0) expect(body.accounts[0].fable.words).toContain("no Fable request has gone through tokenlayer to this account since then");
  expect(queries.filter(q => q.includes("AS weekly_requests"))).toHaveLength(1);
  expect(hub.calls).toEqual([]);
});

// C2: Spend across every app has its own small read, behind the same login. A failed read is an explicit error.
test("GET /api/spend: every app from the daily history, each span its own read, unknown spans refused", async () => {
  const { spendApps } = await import("./fixtures/spend-apps");
  const { israelDay } = await import("../../src/usage-daily/types");
  const fixture = spendApps(israelDay(now), now);
  let fail = false;
  const seen: string[] = [];
  const h = createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "s", hub: fakeHub() as any,
    path: dir + "/state.json", events: dir + "/events.jsonl", m4: async () => ({ state: "missing", usage: null, fetched_at: null }),
    ch: { queryJSON: async (sql: string) => {
      seen.push(sql);
      if (fail) throw Error("private dependency detail");
      return (fixture(sql) ?? []) as any;
    } } });
  expect((await get(h, "/api/spend", "")).status).toBe(403);
  for (const bad of ["year", "7d", "all' OR 1=1"])
    expect(await (await get(h, "/api/spend?span=" + encodeURIComponent(bad))).json()).toEqual({ error: "Invalid span" });
  const r = await get(h, "/api/spend");
  expect([r.status, r.headers.get("Cache-Control")]).toEqual([200, "no-store"]);
  const week = await r.json();
  expect([week.source, week.span, week.bucket, week.stale]).toEqual(["apps", "week", "day", false]);
  expect(week.rows[0]).toMatchObject({ project: "brainlayer" });
  expect(Object.keys(week.rows[0])).toEqual(["project", "tokens", "cost", "unpriced_tokens", "messages", "apps", "families", "agents", "locations", "models"]);
  expect(week.prices.map((p: any) => p.vendor)).toEqual(["Anthropic", "OpenAI"]);
  const all = await (await get(h, "/api/spend?span=all")).json();
  expect([all.span, all.bucket, all.from]).toEqual(["all", "month", week.first_day]);
  expect(seen.filter(q => q.includes("GROUP BY period")).length).toBe(2); // one rows read per span
  fail = true;
  const failed = await (await get(h, "/api/spend?span=90d")).json();
  expect(failed).toEqual({ source: "apps", span: "90d", error: "Spend source unavailable" });
});

test('newer adopted recovery meters reach overview and BrainBar while routing is OFF', async()=>{
 const hub = fakeHub(), saved = state();
 saved.mode = 'off';
 saved.recovery = {};
 for(const c of hub.obs) {
  c.quota!.observed_at = new Date(now-3600000).toISOString();
  saved.recovery[c.id] = {index:c.auth_index!,checkedAt:now-60000,result:'unchanged',meters:{
   weekly:{utilization:0,reset:now+86400000,observedAt:now-60000,source:'usage'},
   fable:{utilization:.1,reset:now+86400000,observedAt:now-60000,source:'usage'}}};
 }
 const h = handler(hub,{saved});
 const overview = await (await get(h,'/api/overview')).json();
 expect(overview.accounts).toHaveLength(2);
 for(const a of overview.accounts) {
  expect(a.weekly).toMatchObject({pct:0,basis:'measured',state:'fresh'});
  expect(a.fable).toMatchObject({pct:10,basis:'measured',state:'fresh'});
 }
 const summary = await (await get(h,'/api/usage')).json();
 expect(summary.claude.map((a:any)=>a.weekly)).toEqual([0,1].map(()=>expect.objectContaining({used_pct:0,left_pct:100,basis:'measured',inferred:false})));
});

test('inferred weekly and Fable forecasts survive the real GET path from full, with historical rates',async()=>{
 const {meter:historyMeter}=await import('../forecast/fixtures');
 const hub=fakeHub(),at=Math.floor((now-2*3600000)/1000)*1000;
 const history=historyMeter({from:now-29*86400000,to:at-1800000,firstReset:at,everyMin:10,rate:()=>.4});
 const rows=hub.obs.flatMap(c=>['weekly','fable'].flatMap(window=>history.map(r=>({credential:labelHash(c.auth_index),meter:window,
  at:r.at,available:r.at,u:r.pct/100,reset:String(r.reset!/1000)}))));
 for(const c of hub.obs){
  c.quota!.observed_at=new Date(now-3*3600000).toISOString();
  for(const window of ['7d','7d_oi']) Object.assign(c.quota!.signals!,{
   [`Anthropic-Ratelimit-Unified-${window}-Reset`]:String(at/1000),[`Anthropic-Ratelimit-Unified-${window}-Utilization`]:'1'});
 }
 const body=await(await get(handler(hub,{seasonalRows:rows}),'/api/overview')).json();
 for(const account of body.forecast.accounts) for(const window of ['weekly','fable']){
  const f=account[window];
  expect(f.points[0]).toEqual({t:at,v:0});
  expect(f.inferred_from).toBe(at);
  expect(f.rough.points[0]).toEqual({t:at,v:0});
  expect(f.rough.anchor).toBe('inferred');
 }
});

test('overview exposes only a credential-wide cooling deadline for the fill-first forecast', async () => {
  const hub=fakeHub();
  hub.obs[0]!.cooldowns=[{scope:'credential',reason:'quota',retry_at:new Date(now+2*3_600_000).toISOString(),remaining_seconds:0},
    {scope:'model',model_key:'synthetic-model',reason:'quota',retry_at:new Date(now+9*3_600_000).toISOString(),remaining_seconds:0}];
  const body=await (await get(handler(hub),'/api/overview')).json();
  expect(body.accounts[0].cooldown_until).toBe(new Date(now+2*3_600_000).toISOString());
  expect(body.accounts[1].cooldown_until).toBeNull();
  expect(JSON.stringify(body.accounts)).not.toContain('synthetic-model');
});

test('overview emits selector rank and safe blocked reason without exposing selector identities', async () => {
 const hub=fakeHub();
 hub.obs[0]!.id='selector-z'; hub.obs[1]!.id='selector-a';
 hub.catalog=async()=>[];
 hub.obs[0]!.status='error'; hub.obs[0]!.status_message='quota exhausted';
 let body=await(await get(handler(hub),'/api/overview')).json();
 expect(body.accounts.map((a:any)=>a.route_rank)).toEqual([1,0]);
 expect(body.accounts.map((a:any)=>a.blocked)).toEqual([null,null]);
 expect(JSON.stringify(body.accounts)).not.toContain('selector-');
 hub.obs[0]!.priority=2;
 hub.obs[1]!.status='error'; hub.obs[1]!.status_message='401 unauthorized';
 body=await(await get(handler(hub),'/api/overview')).json();
 expect(body.accounts.map((a:any)=>a.route_rank)).toEqual([0,1]);
 expect(body.accounts[1].blocked).toBe('auth');
 hub.obs[0]!.disabled=true;
 body=await(await get(handler(hub),'/api/overview')).json();
 expect(body.accounts[0].blocked).toBe('disabled');
});

test('transient credential states and recovering non-quota errors are not permanent auth blocks', async () => {
 const hub=fakeHub();
 const c=hub.obs[0]!; c.email='account-a@example.invalid';
 for (const status of ['pending','refreshing'] as const) {
  c.status=status; c.unavailable=true;
  const body=await(await get(handler(hub),'/api/overview')).json();
  expect(body.accounts[0].blocked).toBeNull();
  expect(body.accounts[0].account_handle).toMatch(/^[a-f0-9]{32}$/);
 }
 c.status='error'; c.status_message='temporary failure'; c.unavailable=true;
 c.cooldowns=[{scope:'credential',retry_at:new Date(now+3600000).toISOString(),remaining_seconds:3600}];
 let body=await(await get(handler(hub),'/api/overview')).json();
 expect(body.accounts[0].blocked).toBeNull();
 expect(body.accounts[0].cooldown_until).toBe(new Date(now+3600000).toISOString());
 c.cooldowns=[{scope:'credential',retry_at:new Date(now-1000).toISOString(),remaining_seconds:0}];
 body=await(await get(handler(hub),'/api/overview')).json();
 expect(body.accounts[0].blocked).toBe('auth');
 c.status_message='quota exhausted';
 body=await(await get(handler(hub),'/api/overview')).json();
 expect(body.accounts[0].blocked).toBeNull();
 c.disabled=true;
 body=await(await get(handler(hub),'/api/overview')).json();
 expect(body.accounts[0].blocked).toBe('disabled');
});

 test('model cooldown and transient errors preserve routing eligibility and signed-in handle', async () => {
  const hub=fakeHub(), c=hub.obs[0]!; c.email='account-a@example.invalid';
  const read=async()=> (await(await get(handler(hub),'/api/overview')).json()).accounts[0];
  const original=(await read()).account_handle;
  expect(original).toMatch(/^[a-f0-9]{32}$/);
  c.status='error'; c.status_message='upstream 503'; c.unavailable=true;
  c.cooldowns=[{scope:'model',retry_at:new Date(now+3600000).toISOString()}];
  let a=await read();
  expect(a.blocked).toBeNull(); expect(a.cooldown_until).toBeNull(); expect(a.account_handle).toBe(original);
  c.cooldowns=[{scope:'credential',retry_at:new Date(now+3600000).toISOString()}];
  a=await read(); expect(a.blocked).toBeNull(); expect(a.cooldown_until).toBe(new Date(now+3600000).toISOString()); expect(a.account_handle).toBe(original);
  c.cooldowns=[]; c.unavailable=false;
  a=await read(); expect(a.blocked).toBeNull(); expect(a.account_handle).toBe(original);
  c.unavailable=true;
  a=await read(); expect(a.blocked).toBe('auth'); expect(a.account_handle).toBeNull();
  for(const message of ['status 401','401 Unauthorized','invalid_grant','{"error":{"code":"unauthorized"}}']) {
   c.status_message=message;
   c.cooldowns=[{scope:'credential',retry_at:new Date(now+3600000).toISOString()}];
   a=await read(); expect(a.blocked).toBe('auth'); expect(a.account_handle).toBeNull();
  }
 });
