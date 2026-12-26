import { test, expect } from "bun:test";
import { reconcile } from "../../src/fable/recovery";
import { plan, usable, type Observation } from "../../src/fable/core";
import { observed, state, models } from "./fixtures";
const now = Date.now(), reset = new Date(now + 3 * 86400000).toISOString();
function fixture() {
  let s = state(), time = now, checks = 0, posts = 0, saved = "", fail = false, clear = true, loseResponse = false;
  let response: unknown = { status_code: 200, body: JSON.stringify({ seven_day: { utilization: 0, resets_at: reset }, five_hour: null }) };
  const c = observed("a", 0.98, 1), obs = [c, observed("b")];
  obs.forEach(x => Object.assign(x, { provider: "claude", account_type: "oauth" }));
  c.quota!.observed_at = new Date(now - 1000).toISOString();
  c.quota!.signals!["Anthropic-Ratelimit-Unified-7d-Reset"] = String(Date.parse(reset) / 1000);
  c.model_quotas![models[0]].signals!["Anthropic-Ratelimit-Unified-7d_oi-Status"] = "rejected";
  c.cooldowns = [{ scope: "model", model_key: models[0], reason: "quota", retry_at: reset }];
  s.resets = { a: { left: 2, confirmedByEtan: true } };
  let during = async () => {};
  const hub = {
    observations: async () => structuredClone(obs),
    request: async (_method: string, path: string, body?: unknown) => {
      if (path === "/requests/api-call") { checks++; await during(); if (fail) throw Error("private provider failure"); return response; }
      expect(path).toBe("/routing/cooldown/reset");
      expect(body).toEqual({ auth_index: "a" });
      expect(JSON.parse(saved).recovery.a.result).toBe("attempted");
      posts++; if (clear) { c.cooldowns = []; c.unavailable = false; }
      if (loseResponse) throw Error("response lost");
      return {};
    },
  };
  return { c, obs, hub, get s() { return s; }, get checks() { return checks; }, get posts() { return posts; },
    set response(v: unknown) { response = v; }, set fail(v: boolean) { fail = v; }, set clear(v: boolean) { clear = v; }, set loseResponse(v: boolean) { loseResponse = v; },
    set during(v: () => Promise<void>) { during = v; }, advance(ms = 1800000) { time += ms; }, restart() { s = JSON.parse(saved); },
    async run() { await reconcile(s, hub, () => { saved = JSON.stringify(s); }, () => time); },
    usage(u: unknown, extras: Record<string, unknown> = {}) { response = { status_code: 200, body: JSON.stringify({ seven_day: { utilization: u, resets_at: reset }, five_hour: null, ...extras }) }; },
  };
}

test("drop clears exact cache, preserves inventory, masks stale rejection under ON as UNKNOWN", async () => {
  const f = fixture(); f.c.unavailable = true;
  await f.run();
  expect(f.posts).toBe(1); expect(f.s.recovery!.a.result).toBe("cleared");
  expect(f.s.resets!.a).toEqual({ left: 2, kind: "unknown", confirmedByEtan: true, checkedAt: new Date(now).toISOString() });
  const p = plan(f.s, f.obs);
  expect(p.applied).toBe("UNKNOWN");
  expect(p.desired.a.excluded_models).toBeNull(); expect(p.desired.b.excluded_models).toBeNull();
  expect(usable(f.s, f.c, models[0])).toBe(false); // UNKNOWN capacity, never fabricated usable.
  f.c.quota = structuredClone(f.c.quota);
  f.c.quota!.observed_at = new Date(now + 1).toISOString();
  f.c.quota!.signals!["Anthropic-Ratelimit-Unified-7d-Utilization"] = "0";
  expect(plan(f.s, f.obs).desired.b.excluded_models).toBeNull(); // Stale model cap cannot restrict B.
  f.c.quota!.signals!["Anthropic-Ratelimit-Unified-7d-Utilization"] = "0.98";
  f.c.model_quotas = { [models[0]]: f.c.quota! };
  expect(plan(f.s, f.obs).applied).toBe("ON_WAIT_AT_CAP"); // New real rejection is binding.
});

for (const value of [98, 100, 60, 49, null, "0", -1, 101]) test(`unchanged, small drop or invalid weekly ${value} never clears`, async () => {
  const f = fixture(); f.usage(value); await f.run(); expect(f.posts).toBe(0);
});
for (const body of ['{"seven_day":{"utilization":0,"resets_at":"2027-02-30T00:00:00Z"}}', "private not json", "null", "{}", '{"seven_day":null}', '{"seven_day":{"utilization":0,"resets_at":"bad"}}']) test(`malformed metadata remains UNKNOWN: ${body}`, async () => {
  const f = fixture(); f.response = { status_code: 200, body }; await f.run();
  expect(f.posts).toBe(0); expect(f.s.recovery!.a.result).toBe("unknown");
});
for (const status_code of [401, 429, 500]) test(`provider status ${status_code} never clears`, async () => {
  const f = fixture(); f.response = { status_code, body: "private response", header: { Authorization: "private" } }; await f.run(); expect(f.posts).toBe(0);
});
for (const five_hour of [{ utilization: 100, resets_at: reset }, { utilization: "0", resets_at: reset }, { utilization: 0, resets_at: "bad" }]) test("present exhausted or invalid 5h prevents recovery", async () => {
  const f = fixture(); f.usage(0, { five_hour }); await f.run(); expect(f.posts).toBe(0);
});
for (const change of [
  (c: Observation) => { c.disabled = true; },
  (c: Observation) => { c.status = "error"; },
  (c: Observation) => { c.status = "error"; c.status_message = '{"error":{"type":"authentication_error"}}'; },
  (c: Observation) => { c.auth_index = "replacement"; },
  (c: Observation) => { c.provider = "openai"; },
  (c: Observation) => { c.account_type = "api_key"; },
]) test("disabled, auth-error and unadopted identities are neither read nor cleared", async () => {
  const f = fixture(); delete f.s.baseline.b; change(f.c); await f.run();
  expect(f.checks).toBe(0); expect(f.posts).toBe(0);
});
for (const change of [
  (c: Observation) => { c.status = "error"; c.status_message = "rate_limit_error: quota"; c.cooldowns![0].retry_at = new Date(now + 60000).toISOString(); },
  (c: Observation) => { c.cooldowns![0].reason = "rate_limit"; },
  (c: Observation) => { c.cooldowns![0].scope = "auth"; },
  (c: Observation) => { c.cooldowns![0].retry_at = new Date(now + 60000).toISOString(); },
]) test("usage polling cannot clear a short or non-quota cooldown", async () => {
  const f = fixture(); delete f.s.baseline.b; change(f.c); await f.run();
  expect(f.checks).toBe(1); expect(f.posts).toBe(0);
});

for (const change of [
  (c: Observation) => { c.auth_index = "replacement"; },
  (c: Observation) => { c.id = "replacement"; },
  (c: Observation) => { c.disabled = true; },
  (c: Observation) => { c.cooldowns![0].retry_at = new Date(now + 4 * 86400000).toISOString(); },
  (c: Observation) => { c.quota!.observed_at = new Date(now).toISOString(); },
  (c: Observation) => { c.model_quotas = {}; },
]) test("metadata await race invalidates admission before reset", async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  f.during = async () => { entered.resolve(); await resume.promise; };
  const running = f.run(); await entered.promise; change(f.c); resume.resolve(); await running;
  expect(f.posts).toBe(0); expect(f.s.recovery!.a.result).toBe("stale");
});

test("durable cadence also bounds provider failures across restart", async () => {
  const f = fixture(); f.fail = true; delete f.s.baseline.b;
  await f.run(); f.restart(); await f.run(); expect(f.checks).toBe(1);
  f.advance(); await f.run(); expect(f.checks).toBe(2); expect(f.posts).toBe(0);
});
test("new real quota error on same allowance cannot trigger another recovery after restart", async () => {
  const f = fixture(); f.clear = false; delete f.s.baseline.b;
  await f.run(); expect(f.s.recovery!.a.result).toBe("unconfirmed");
  f.restart(); f.advance(); f.c.quota!.observed_at = new Date(now).toISOString();
  await f.run(); expect(f.checks).toBe(2); expect(f.posts).toBe(1);
  expect(f.s.recovery!.a.attempted!.outcome).toBe("unconfirmed");
});
test("failed clear retains cap evidence and WAIT_AT_CAP without spilling to B", async () => {
  const f = fixture(); f.clear = false;
  f.c.quota!.observed_at = new Date(now - 2 * 86400000).toISOString();
  expect(plan(f.s, f.obs, now).applied).toBe("ON_WAIT_AT_CAP");
  await f.run();
  expect(f.s.recovery!.a.result).toBe("unconfirmed");
  expect(f.c.cooldowns).toHaveLength(1);
  const after = plan(f.s, f.obs, now);
  expect(after.applied).toBe("ON_WAIT_AT_CAP");
  expect(after.desired.b.excluded_models).toEqual(["claude-fable-*"]);
});
test("natural reset advancement with fresh headroom qualifies", async () => {
  const f = fixture();
  f.c.quota!.observed_at = new Date(now - 86400000).toISOString();
  f.c.quota!.signals!["Anthropic-Ratelimit-Unified-7d-Reset"] = String((now - 1000) / 1000);
  f.usage(20, { five_hour: { utilization: 20, resets_at: reset } });
  await f.run(); expect(f.posts).toBe(1);
});
test("lost reset response is cleared only by exact readback", async () => {
  const f = fixture(); f.loseResponse = true; await f.run();
  expect(f.posts).toBe(1); expect(f.s.recovery!.a.result).toBe("cleared");
});

for (const key of ["quota", "weekly signals"] as const) test(`missing ${key} cannot fabricate a weekly reset`, async () => {
  const f = fixture();
  if (key === "quota") f.c.quota = null;
  else { f.c.quota!.signals = { "Anthropic-Ratelimit-Unified-7d_oi-Utilization": "1" }; }
  await f.run(); expect(f.posts).toBe(0);
});
test("replacement in post-reset readback cannot be certified cleared", async () => {
  const f = fixture(), request = f.hub.request;
  f.hub.request = async (...args) => { const result = await request(...args); if (args[1].endsWith("/reset")) f.c.auth_index = "replacement"; return result; };
  await f.run(); expect(f.s.recovery!.a.result).toBe("unconfirmed");
});

test("usage window subsecond formatting and countdown drift do not hide a reset", async () => {
  const f = fixture(), r = Date.parse(reset);
  f.c.quota!.signals!["Anthropic-Ratelimit-Unified-7d-Reset"] = String(Math.floor(r / 1000));
  f.during = async () => { (f.c.cooldowns![0] as {remaining_seconds?: number}).remaining_seconds = 7000; };
  await f.run(); expect(f.posts).toBe(1);
});

for (const message of ["quota exhausted", "rate_limit_error: Account rate limit exceeded", '{"error":{"type":"rate_limit_error"}}']) test("quota-exhausted error status can recover while auth errors remain blocked", async () => {
  const f = fixture();
  Object.assign(f.c, {status: "error", status_message: message, unavailable: true});
  f.c.cooldowns!.forEach(c => Object.assign(c, {http_status: 429}));
  const request = f.hub.request;
  f.hub.request = async (...args) => { const result = await request(...args); if(args[1].endsWith("/reset")) f.c.status = "active"; return result; };
  await f.run(); expect(f.posts).toBe(1); expect(f.s.recovery!.a.result).toBe("cleared");
});

// Shape copied from usage-shape-live.json; display names are not meter identities.
function limits(all = 2, scoped = 0) {
  return [
    { kind: "weekly_all", group: "weekly", percent: all, severity: "normal", resets_at: reset, scope: null, is_active: false },
    { kind: "weekly_scoped", group: "weekly", percent: scoped, severity: "normal", resets_at: reset, scope: { model: { id: null, display_name: "Fable" }, surface: null }, is_active: true },
  ];
}
function shared(c: Observation, u: number) {
  c.quota!.signals!["Anthropic-Ratelimit-Unified-7d-Utilization"] = String(u);
}
test("G1: directly recovered scoped meter clears below 90% shared usage", async () => {
  const f = fixture(); shared(f.c, 0.55); f.usage(2, { limits: limits() });
  await f.run(); expect(f.posts).toBe(1); expect(f.s.recovery!.a.result).toBe("cleared");
});
test("G2: new rejection permits a second reset in the same weekly window, across restart", async () => {
  const f = fixture(); f.usage(2, { limits: limits() });
  await f.run(); expect(f.posts).toBe(1);
  f.c.cooldowns = [{ scope: "model", model_key: models[0], reason: "quota", retry_at: reset }];
  f.restart(); f.advance(); await f.run(); expect(f.posts).toBe(1); // Same snapshot cannot retry.
  f.c.model_quotas![models[0]] = structuredClone(f.c.model_quotas![models[0]]);
  f.c.model_quotas![models[0]].observed_at = new Date(now + 1000).toISOString();
  f.advance(); await f.run(); expect(f.posts).toBe(2); expect(f.s.recovery!.a.result).toBe("cleared");
});
test("G3: recovered shared weekly meter cannot clear an exhausted scoped meter", async () => {
  const f = fixture(); f.usage(0, { limits: limits(0, 100) });
  await f.run(); expect(f.posts).toBe(0); expect(f.s.recovery!.a.result).toBe("unchanged");
});
test("G4: low provider meters cannot prove recovery of a hidden limit, even after restart", async () => {
  const f = fixture();
  f.c.model_quotas![models[0]].signals!["Anthropic-Ratelimit-Unified-7d_oi-Status"] = "allowed";
  f.c.model_quotas![models[0]].signals!["Anthropic-Ratelimit-Unified-7d_oi-Utilization"] = "0";
  f.usage(0, { limits: limits(0) });
  await f.run(); expect(f.posts).toBe(0); expect(f.s.recovery!.a.result).toBe("unchanged");
  f.restart(); f.advance(); await f.run(); expect(f.posts).toBe(0);
});
test("returned cooldown without exhausted headers stays blocked after an earlier clear", async () => {
  const f = fixture(); f.usage(0, { limits: limits(0) }); await f.run(); expect(f.posts).toBe(1);
  f.c.model_quotas![models[0]] = structuredClone(f.c.model_quotas![models[0]]);
  Object.assign(f.c.model_quotas![models[0]], { observed_at: new Date(now + 1000).toISOString(), signals: {} });
  f.c.cooldowns = [{ scope: "model", model_key: models[0], reason: "quota", retry_at: reset }];
  f.restart(); f.advance(); await f.run(); expect(f.posts).toBe(1);
  f.restart(); f.advance(); await f.run(); expect(f.posts).toBe(1);
});
for (const malformed of [
  [{ kind: "weekly_scoped", resets_at: reset }],
  [{ kind: "weekly_scoped", percent: "0", resets_at: reset }],
  [{ kind: "weekly_scoped", percent: 140, resets_at: reset }],
  [{ kind: "weekly_scoped", percent: 0, resets_at: "2027-02-30T00:00:00Z" }],
  [{ kind: 1, percent: 0, resets_at: reset }], {},
]) test(`present unusable limits stay UNKNOWN: ${JSON.stringify(malformed)}`, async () => {
  const f = fixture(); f.usage(0, { limits: [...(Array.isArray(malformed) ? malformed : []), ...limits()] });
  if (!Array.isArray(malformed)) f.usage(0, { limits: malformed });
  await f.run(); expect(f.posts).toBe(0); expect(f.s.recovery!.a.result).toBe("unknown");
  f.c.cooldowns = [{ scope: "model", model_key: models[0], reason: "quota", retry_at: reset }];
  f.c.model_quotas![models[0]].observed_at = new Date(now + 1000).toISOString();
  f.restart(); f.advance(); await f.run(); expect(f.posts).toBe(0); expect(f.s.recovery!.a.result).toBe("unknown");
});
test("latching model snapshot wins over the credential's current quota", async () => {
  const f = fixture(); f.c.model_quotas![models[0]] = structuredClone(f.c.model_quotas![models[0]]);
  f.c.quota!.signals = {}; f.usage(2, { limits: limits() });
  await f.run(); expect(f.posts).toBe(1);
});
test("credential cooldown uses its own exhausted shared meter", async () => {
  const f = fixture(); f.c.model_quotas = {};
  f.c.quota!.signals!["Anthropic-Ratelimit-Unified-7d-Status"] = "rejected";
  f.c.cooldowns = [{ scope: "credential", reason: "quota", retry_at: reset }];
  f.usage(2, { limits: limits() }); await f.run(); expect(f.posts).toBe(1);
});
for (const meters of [limits(0, 51), [...limits(0), { ...limits()[1], percent: 51, scope: null }],
  [...limits(0), { ...limits()[0], kind: "other", percent: 95 }], [], [limits()[0]]]) test("every scoped meter and other high meter must permit recovery", async () => {
  const f = fixture(); f.usage(0, { limits: meters }); await f.run(); expect(f.posts).toBe(0);
});
test("utilization alone at 99% identifies exhaustion, with recovery inclusive at 50%", async () => {
  const f = fixture(); shared(f.c, 0.55);
  f.c.model_quotas![models[0]].signals!["Anthropic-Ratelimit-Unified-7d_oi-Status"] = "allowed";
  f.c.model_quotas![models[0]].signals!["Anthropic-Ratelimit-Unified-7d_oi-Utilization"] = "0.99";
  f.usage(2, { limits: limits(2, 50) }); await f.run(); expect(f.posts).toBe(1);
});
test("direct evidence retains admission fencing after a forced metadata race", async () => {
  const f = fixture(); shared(f.c, 0.55); f.usage(2, { limits: limits() });
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  f.during = async () => { entered.resolve(); await resume.promise; };
  const running = f.run(); await entered.promise;
  f.c.model_quotas![models[0]].observed_at = new Date(now + 1000).toISOString();
  resume.resolve(); await running;
  expect(f.posts).toBe(0); expect(f.s.recovery!.a.result).toBe("stale");
});
test("unconfirmed direct attempt is durable before reset I/O and cannot repeat after restart", async () => {
  const f = fixture(); shared(f.c, 0.55); f.clear = false; f.usage(2, { limits: limits() });
  await f.run(); expect(f.posts).toBe(1); expect(f.s.recovery!.a.result).toBe("unconfirmed");
  f.restart(); f.advance(); await f.run(); expect(f.posts).toBe(1);
});
for (const five_hour of [{ utilization: 100, resets_at: reset }, { utilization: "0", resets_at: reset }]) test("direct meters do not bypass five-hour refusals", async () => {
  const f = fixture(); f.usage(0, { limits: limits(0), five_hour }); await f.run(); expect(f.posts).toBe(0);
});

async function rejectAgain(f: ReturnType<typeof fixture>, tick: number) {
  f.c.cooldowns = [{ scope: "model", model_key: models[0], reason: "quota", retry_at: reset }];
  f.c.model_quotas![models[0]] = structuredClone(f.c.model_quotas![models[0]]);
  f.c.model_quotas![models[0]].observed_at = new Date(now + tick * 1000).toISOString();
  f.advance(); await f.run();
}
test("direct contradiction loop allows only three attempts across five fresh rejections and restart", async () => {
  const f = fixture(); f.usage(0, { limits: limits(0) });
  for (let tick = 0; tick < 5; tick++) {
    await rejectAgain(f, tick);
    if (tick === 1) f.restart();
  }
  expect(f.posts).toBe(3); expect(f.s.recovery!.a.result).toBe("unchanged");
  f.restart(); await rejectAgain(f, 5); expect(f.posts).toBe(3);
});
test("a new weekly reset window gets a new direct-attempt count", async () => {
  const f = fixture(); f.usage(0, { limits: limits(0) });
  for (let tick = 0; tick < 3; tick++) await rejectAgain(f, tick);
  expect(f.posts).toBe(3); f.restart();
  const nextReset = new Date(Date.parse(reset) + 7 * 86400000).toISOString();
  f.usage(0, { seven_day: { utilization: 0, resets_at: nextReset },
    limits: limits(0).map(m => ({ ...m, resets_at: nextReset })) });
  await rejectAgain(f, 3); expect(f.posts).toBe(4);
  expect(f.s.recovery!.a).toMatchObject({ directAttempts: { reset: Math.floor(Date.parse(nextReset) / 1000) * 1000, count: 1 } });
});
const idleSession = { kind: "session", percent: 0, resets_at: null };
const idleWeekLimits = [{ kind: "weekly_all", percent: 0 }, limits()[1]];
for (const count of [1, 3]) test(`legacy read after ${count} idle attempts cannot repeat the refusal`, async () => {
  const f = fixture();
  f.clear = false;
  f.usage(0, { limits: idleWeekLimits });
  for (let i = 0; i < count; i++) await rejectAgain(f, i);
  expect(f.posts).toBe(count);
  f.restart(); f.advance();
  f.usage(0, { limits: null });
  await f.run();
  expect(f.posts).toBe(count);
});
test("legacy then idle attempts share the weekly cap", async () => {
  const f = fixture();
  await f.run();
  expect(f.posts).toBe(1);
  f.usage(0, { limits: idleWeekLimits });
  for (let i = 0; i < 3; i++) await rejectAgain(f, i);
  expect(f.posts).toBe(3);
});
test("a dated drop after three direct attempts cannot buy a fourth legacy attempt", async () => {
  const f = fixture();
  f.clear = false;
  f.usage(50, { limits: limits(50) });
  for (let i = 0; i < 3; i++) await rejectAgain(f, i);
  f.advance(); f.usage(0, { limits: null }); await f.run();
  expect(f.posts).toBe(3);
});
for (const offset of [-1, 0, 1, 17 * 86400000]) test(`idle cap expires at the dated boundary, offset ${offset}ms`, async () => {
  const f = fixture();
  f.usage(0, { limits: limits(0) });
  for (let i = 0; i < 3; i++) await rejectAgain(f, i);
  expect(f.posts).toBe(3);
  const at = Math.floor(Date.parse(reset) / 1000) * 1000 + offset;
  f.advance(at - now - 3 * 1800000);
  const later = new Date(at + 86400000).toISOString();
  f.c.cooldowns = [{ scope: "model", model_key: models[0], reason: "quota", retry_at: later }];
  f.c.model_quotas![models[0]].observed_at = new Date(at).toISOString();
  f.usage(0, { limits: [idleWeekLimits[0], { ...limits()[1], resets_at: later }] });
  await f.run();
  expect(f.posts).toBe(offset < 0 ? 3 : 4);
});
test("idle cap keeps ordinary cadence on a fresh refusal after a blocked read", async () => {
  const f = fixture();
  delete f.s.baseline.b;
  f.usage(0, { limits: idleWeekLimits });
  for (let i = 0; i < 4; i++) await rejectAgain(f, i);
  expect(f.s.recovery!.a.result).toBe("unchanged");
  f.advance(60000); await f.run();
  expect(f.checks).toBe(4);
  f.advance(240000); await f.run();
  expect(f.checks).toBe(5);
});
test("a scoped debit during an idle week discards the old weekly comparison", async () => {
  const f = fixture();
  f.c.cooldowns = [];
  f.usage(100, { limits: limits(100, 50) }); await f.run();
  f.advance(); f.usage(0, { limits: idleWeekLimits }); await f.run();
  const debit = f.s.resets!.a.lastUsedAt;
  expect(debit).toBeDefined();
  f.restart(); f.advance(); f.usage(0, { limits: limits(0) }); await f.run();
  expect(f.s.resets!.a.lastUsedAt).toBe(debit);
});
for (const same of [true, false]) test(`weekly debit across idle needs matching dates: ${same}`, async () => {
  const f = fixture();
  f.s.resets!.a.kind = "weekly";
  f.c.cooldowns = [];
  f.usage(100, { limits: limits(100) }); await f.run();
  f.advance(); f.usage(0, { limits: idleWeekLimits }); await f.run();
  expect(f.s.resets!.a.left).toBe(2);
  expect(f.s.recovery!.a.meters?.weekly).toBeUndefined();
  f.restart(); f.advance();
  const date = same ? reset : new Date(Date.parse(reset) + 86400000).toISOString();
  f.usage(0, { limits: [{ ...limits(0)[0], resets_at: date }, limits()[1]] });
  await f.run();
  expect(f.s.resets!.a.left).toBe(same ? 1 : 2);
});
for (const idleWeek of [false, true]) test(`early reset clears after six hours with idle ${idleWeek ? "week" : "session"}`, async () => {
  const f = fixture();
  delete f.s.baseline.b;
  f.c.cooldowns = [{ scope: "credential", reason: "quota", retry_at: reset }];
  shared(f.c, 1);
  f.usage(100, { limits: limits(100) });
  await f.run();
  expect(f.posts).toBe(0);
  f.advance(6 * 3600000);
  const weekly = idleWeek ? { kind: "weekly_all", percent: 0 } : limits(2)[0];
  f.usage(0, { limits: [weekly, limits()[1], ...(idleWeek ? [] : [idleSession])],
    five_hour: idleWeek ? null : { utilization: 0, resets_at: null } });
  await f.run();
  expect(f.s.recovery!.a.result).toBe("cleared");
  expect(f.posts).toBe(1);
  expect(f.s.recovery!.a.session).toBeUndefined();
  if (idleWeek) {
    expect(f.s.recovery!.a.meters?.weekly).toBeUndefined();
    expect(f.s.resets!.a.lastUsedAt).toBeUndefined();
  } else {
    expect(f.s.recovery!.a.meters?.weekly?.utilization).toBe(0.02);
    expect(f.s.resets!.a.lastUsedAt).toBe(new Date(now + 6 * 3600000).toISOString());
  }
});
test("a scoped refusal can recover with an idle top-level week and no shared list entry", async () => {
  const f = fixture();
  f.usage(0, { seven_day: { utilization: 0 }, limits: [limits()[1]] });
  await f.run();
  expect(f.posts).toBe(1);
  expect(f.s.recovery!.a.meters?.weekly).toBeUndefined();
});
test("idle scoped usage proves room without supplying a reset date or spending a reset", async () => {
  const f = fixture();
  f.usage(2, { limits: limits(2, 100) });
  await f.run();
  f.advance();
  f.usage(2, { limits: [limits()[0], { ...limits()[1], resets_at: null }] });
  await f.run();
  expect(f.posts).toBe(1);
  expect(f.s.recovery!.a.meters?.fable).toBeUndefined();
  expect(f.s.resets!.a.lastUsedAt).toBeUndefined();
});
for (const [name, extra] of [
  ["refused meter above half", limits(0, 51)],
  ["another limit at 95%", [...limits(), { kind: "other", percent: 95, resets_at: reset }]],
  ["missing refused meter", [limits()[0]]],
  ["used without a date", [...limits(), { kind: "other", percent: 1 }]],
  ["invalid date", [...limits(), { kind: "other", percent: 0, resets_at: "bad" }]],
] as const) test(`idle session still refuses ${name}`, async () => {
  const f = fixture();
  f.usage(0, { limits: [...extra, idleSession] });
  await f.run();
  expect(f.posts).toBe(0);
});
test("idle readings respect cooldown reason, duration and identity after the read", async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => { f.c.cooldowns![0].reason = "other"; },
    (f: ReturnType<typeof fixture>) => { f.c.cooldowns![0].retry_at = new Date(now + 60000).toISOString(); },
    (f: ReturnType<typeof fixture>) => { f.during = async () => { f.c.auth_index = "changed"; }; },
  ]) {
    const f = fixture();
    f.usage(0, { limits: [...limits(), idleSession] });
    change(f);
    await f.run();
    expect(f.posts).toBe(0);
  }
});
test("idle success keeps stranded checks fast, then waits five minutes and fences the same refusal", async () => {
  const f = fixture();
  delete f.s.baseline.b;
  f.clear = false;
  f.usage(0, { limits: [...limits(0, 51), idleSession] });
  await f.run();
  expect(f.s.recovery!.a.failures).toBe(0);
  f.usage(0, { limits: [...limits(0, 50), idleSession] });
  f.advance(60000); await f.run();
  expect(f.posts).toBe(1);
  f.restart(); f.advance(299999); await f.run();
  expect(f.checks).toBe(2);
  f.advance(1); await f.run();
  expect(f.checks).toBe(3);
  expect(f.posts).toBe(1);
});
for (const sequence of ["iiidd", "diidd", "ididi"]) test(`idle and dated weeks share three attempts: ${sequence}`, async () => {
  const f = fixture();
  for (const [tick, key] of [...sequence].entries()) {
    const weekly = key === "i" ? { kind: "weekly_all", percent: 0 } : limits()[0];
    f.usage(0, { limits: [weekly, limits()[1], idleSession] });
    await rejectAgain(f, tick);
    expect(f.posts).toBe(Math.min(3, tick + 1));
    f.restart();
  }
});
test("an idle entry cannot hide a scoped meter still at 100%", async () => {
  const f = fixture(); f.usage(0, { limits: [...limits(0, 100), { kind: "five_hour", percent: 0, resets_at: null }] });
  await f.run(); expect(f.posts).toBe(0); expect(f.s.recovery!.a.result).toBe("unchanged");
});
test("past scoped reset time makes the entire list UNKNOWN", async () => {
  const f = fixture(), meters = limits(0);
  meters[1].resets_at = new Date(now - 1000).toISOString();
  f.usage(0, { limits: meters });
  await f.run(); expect(f.posts).toBe(0); expect(f.s.recovery!.a.result).toBe("unknown");
});
for (const value of [undefined, null]) test(`only absent or null limits retain legacy recovery: ${value}`, async () => {
  const f = fixture(); f.usage(0, { limits: value });
  await f.run(); expect(f.posts).toBe(1); expect(f.s.recovery!.a.result).toBe("cleared");
});
test("direct attempt count is already durable when reset POST begins", async () => {
  const f = fixture(), s = f.s; f.usage(0, { limits: limits(0) });
  let durable = "", beforePost: unknown;
  await reconcile(s, { ...f.hub, request: async (...args: Parameters<typeof f.hub.request>) => {
    if (args[1] === "/routing/cooldown/reset") { beforePost = JSON.parse(durable); return {}; }
    return f.hub.request(...args);
  } }, () => { durable = JSON.stringify(s); }, () => now);
  expect(beforePost).toMatchObject({ recovery: { a: { result: "attempted",
    directAttempts: { reset: Math.floor(Date.parse(reset) / 1000) * 1000, count: 1 },
  } } });
});

// Management credentials response shape: catalogs are fetched separately.
test("persisted attempts fence reads for five minutes through restart without catalog data", async () => {
  const s = state();
  const cooldowns = models.map(model_key => ({ backoff_level: 1, http_status: 429,
    model_key, reason: "quota", remaining_seconds: 259200, retry_at: reset, scope: "model" }));
  const obs: Observation[] = [
    { id: "a", name: "a", email: "a", auth_index: "a", provider: "claude", type: "claude", account_type: "oauth",
      status: "error", status_message: "quota exhausted", disabled: false, unavailable: true, cooldowns },
    { id: "b", name: "b", email: "b", auth_index: "b", provider: "claude", type: "claude", account_type: "oauth",
      status: "active", disabled: false, unavailable: false, cooldowns: [] },
  ];
  const f = fixture(); f.s.baseline = s.baseline;
  f.s.recovery = Object.fromEntries(obs.map(c => [c.id, { index: c.auth_index!, checkedAt: now - 299999, result: "unknown" }]));
  const calls: string[] = [];
  let time = now, saved = JSON.stringify(f.s);
  const run = async () => {
    const state = JSON.parse(saved);
    await reconcile(state, { observations: async () => structuredClone(obs), request: async (_method, path, body) => {
      expect(path).toBe("/requests/api-call"); calls.push((body as { auth_index: string }).auth_index);
      return {};
    } }, () => { saved = JSON.stringify(state); }, () => time);
  };
  await run(); expect(calls).toEqual([]);
  time++; await run(); expect(calls).toEqual(["a", "b"]);
  expect(JSON.parse(saved).resets).toEqual(f.s.resets);
  await run(); expect(calls).toEqual(["a", "b"]);
});
