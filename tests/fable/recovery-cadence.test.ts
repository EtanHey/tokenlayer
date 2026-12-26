import { expect, test } from "bun:test";
import { reconcile, servedNow } from "../../src/fable/recovery";
import { POLICY_TICK_MS } from "../../src/fable/schedule";
import type { Observation } from "../../src/fable/core";
import { fakeHub, models, observed, state } from "./fixtures";

const second = 1000, minute = 60 * second, hour = 60 * minute;
const now = Date.now(), reset = new Date(now + 3 * 24 * hour).toISOString();
const [fable, opus, sonnet] = models;

/** Two adopted accounts behind a fake hub whose credential list, like the real one, carries no catalog. */
function pair() {
  const hub = fakeHub();
  let s = state(), saved = "", time = now, refused = false, onClear = (_id: string) => {};
  const used: Record<string, number> = { a: 100, b: 20 }, fableUsed: Record<string, number> = {};
  const five: Record<string, unknown> = {};
  const session: Record<string, { percent: number; resets_at: string }> = {};
  const reads: { id: string; at: number }[] = [], clears: { id: string; at: number }[] = [];
  const cool = (id: string, model = opus, retry_at = reset) => {
    const c = hub.obs.find(x => x.id === id)!, full = observed(id, 1).quota!;
    full.observed_at = new Date(time).toISOString();
    full.signals!["Anthropic-Ratelimit-Unified-7d-Status"] = "rejected";
    c.cooldowns = [...c.cooldowns!, { scope: "model", model_key: model, reason: "quota", retry_at }];
    c.model_quotas = { ...c.model_quotas, [model]: full };
  };
  for (const c of hub.obs) {
    Object.assign(c, { provider: "claude", account_type: "oauth" });
    delete c.catalog;
  }
  const api = { observations: hub.observations, request: async (_method: string, path: string, body?: unknown) => {
    const id = (body as { auth_index: string }).auth_index;
    if (path === "/routing/cooldown/reset") {
      clears.push({ id, at: time });
      hub.obs.find(c => c.id === id)!.cooldowns = [];
      onClear(id);
      return {};
    }
    expect(path).toBe("/requests/api-call");
    reads.push({ id, at: time });
    if (refused) return { status_code: 429, body: "" };
    return { status_code: 200, body: JSON.stringify({ five_hour: five[id] ?? null, limits: [
      { kind: "weekly_all", percent: used[id], resets_at: reset, scope: null },
      ...(id in session ? [{ kind: "session", ...session[id] }] : []),
      ...(id in fableUsed ? [{ kind: "weekly_scoped", percent: fableUsed[id], resets_at: reset, scope: { model: { display_name: "Fable" } } }] : []),
    ] }) };
  } };
  const tick = () => reconcile(s, api, () => { saved = JSON.stringify(s); }, () => time);
  return {
    hub, used, fableUsed, five, session, clears, cool, get s() { return s; }, get time() { return time; },
    set refused(v: boolean) { refused = v; }, set onClear(v: (id: string) => void) { onClear = v; },
    restart() { s = JSON.parse(saved); },
    /** The daemon's own rhythm: one reconcile per policy tick. */
    async run(ms: number) { for (const end = time + ms; time < end;) { time += POLICY_TICK_MS; await tick(); } },
    gaps(id: string) {
      const at = reads.filter(r => r.id === id).map(r => r.at);
      return at.slice(1).map((t, i) => (t - at[i]) / second);
    },
  };
}

test("every account cooled, then one refilled: cleared within a minute, across a restart", async () => {
  const f = pair(); f.used.b = 100; f.cool("a"); f.cool("b");
  // Ends right after a read at either cadence (reads fall on the half minute): the longest wait there is.
  await f.run(10.5 * minute); expect(f.clears).toEqual([]);
  f.restart(); f.used.a = 2;
  const refilled = f.time;
  await f.run(10 * minute);
  expect(f.clears.map(c => c.id)).toEqual(["a"]);
  expect((f.clears[0].at - refilled) / second).toBeLessThanOrEqual(60);
});

test("another account can serve the cooled model: still five minutes", async () => {
  const f = pair(); f.cool("a"); f.cool("b", sonnet);
  f.used.a = 60; f.used.b = 60; // Still too used to clear, but each has room for the model the other one lacks.
  await f.run(hour);
  expect(f.gaps("a")).toEqual(Array(11).fill(300));
  expect(f.gaps("b")).toEqual(Array(11).fill(300));
  expect(f.clears).toEqual([]);
});

const fiveHour = (utilization: number, ms: number) => ({ utilization, resets_at: new Date(now + ms).toISOString() });
const peers: [string, (f: ReturnType<typeof pair>, b: Observation) => unknown][] = [
  ["missing from the list", f => f.hub.obs.pop()],
  ["cooled for the same model", f => { f.used.b = 60; f.cool("b"); }],
  ["cooled as a whole account", (_, b) => { b.cooldowns = [{ scope: "credential", reason: "quota", retry_at: reset }]; }],
  ["without a cooldown list", (_, b) => { b.cooldowns = null; }],
  ["with a cooldown that has no readable end", (_, b) => { b.cooldowns = [{ scope: "model", model_key: sonnet, reason: "quota", retry_at: "soon" }]; }],
  ["with a cooldown of unknown scope", (_, b) => { b.cooldowns = [{ scope: "pool", reason: "quota", retry_at: reset }]; }],
  ["with a cooldown that names no model", (_, b) => { b.cooldowns = [{ scope: "model", reason: "quota", retry_at: reset }]; }],
  ["disabled", (_, b) => { b.disabled = true; }],
  ["unavailable", (_, b) => { b.unavailable = true; }],
  ["of unknown availability", (_, b) => { delete b.unavailable; }],
  ["refreshing", (_, b) => { b.status = "refreshing"; }],
  ["not the adopted identity", (_, b) => { b.auth_index = "replacement"; }],
  ["not known to serve the model", f => { f.s.baseline.b.models = [sonnet]; }],
  ["barred from the model by the routing policy", f => { f.s.policy = { exceptions: {}, desired: {
    a: { excluded_models: null, priority: 100 }, b: { excluded_models: [opus], priority: 50 } } }; }],
  ["out of its weekly limit, though not cooled yet", f => { f.used.b = 100; }],
  ["out of its five-hour limit, though not cooled yet", f => { f.five.b = fiveHour(100, hour); }],
  ["read with a malformed five-hour window", f => { f.five.b = { utilization: "20", resets_at: reset }; }],
  ["held back by the hub until later", (_, b) => { b.next_retry_after = reset; }],
  ["held back until an unreadable time", (_, b) => { b.next_retry_after = "soon"; }],
];
for (const [name, change] of peers) test(`the only other account is ${name}: checked every minute`, async () => {
  const f = pair(); f.cool("a"); change(f, f.hub.obs[1]);
  await f.run(10 * minute);
  expect(f.gaps("a")).toEqual(Array(9).fill(60));
  expect(f.clears).toEqual([]);
});

test("a peer whose usage reads keep failing stops counting as able to serve", async () => {
  const f = pair(); f.cool("a");
  await f.run(10 * minute);
  f.s.recovery!.b.meters!.weekly!.observedAt = f.time - 11 * minute;
  f.s.recovery!.b.checkedAt = f.time + hour; // No newer reading of b arrives.
  await f.run(10 * minute);
  expect(f.gaps("a").slice(-5)).toEqual(Array(5).fill(60));
});

test("a refused usage read backs off to five minutes, holds across a restart, and ends with a good read", async () => {
  const f = pair(); f.used.b = 100; f.cool("a"); f.cool("b"); f.refused = true;
  await f.run(12 * minute); f.restart(); await f.run(18 * minute);
  expect(f.gaps("a")).toEqual([120, 240, 300, 300, 300, 300]);
  f.refused = false; await f.run(10 * minute);
  expect(f.gaps("a").slice(-3)).toEqual([60, 60, 60]);
  expect(f.clears).toEqual([]);
});

test("a refusing provider never makes an ordinary check faster or slower than five minutes", async () => {
  const f = pair(); f.used.a = 20; f.refused = true;
  await f.run(hour);
  expect(new Set([...f.gaps("a"), ...f.gaps("b")])).toEqual(new Set([300]));
});

test("a failed check saved by an older version waits the full five minutes", async () => {
  const f = pair(); f.used.b = 100; f.cool("a"); f.cool("b");
  f.s.recovery = { a: { index: "a", checkedAt: now, result: "unknown" }, b: { index: "b", checkedAt: now, result: "unknown" } };
  await f.run(4.5 * minute); expect(f.gaps("a")).toEqual([]); expect(f.s.recovery!.a.checkedAt).toBe(now);
  await f.run(minute); expect(f.s.recovery!.a.checkedAt).toBe(now + 5 * minute);
});

test("an account that is really full is never cleared, however often it is checked", async () => {
  const f = pair(); f.used.b = 100; f.cool("a"); f.cool("b");
  await f.run(6 * hour);
  expect(f.clears).toEqual([]);
  // The most the provider is asked: once a minute per account.
  expect(f.gaps("a").length).toBeGreaterThan(300);
  expect(Math.min(...f.gaps("a"), ...f.gaps("b"))).toBe(60);
});

test("a cooldown the daemon may not clear does not speed up the check", async () => {
  const f = pair(); f.used.b = 100;
  f.cool("a", opus, new Date(now + 50 * minute).toISOString()); f.cool("b", fable, new Date(now + 50 * minute).toISOString());
  await f.run(40 * minute);
  expect(new Set(f.gaps("a"))).toEqual(new Set([300]));
});

test("a peer out of its five-hour limit cannot serve: the refilled account is cleared within a minute, across a restart", async () => {
  for (const restart of [false, true]) {
    const f = pair(); f.cool("a"); f.five.b = fiveHour(100, 4 * hour);
    await f.run(10.5 * minute); expect(f.clears).toEqual([]);
    if (restart) f.restart();
    f.used.a = 2;
    const refilled = f.time;
    await f.run(10 * minute);
    expect(f.clears.map(c => c.id)).toEqual(["a"]);
    expect((f.clears[0].at - refilled) / second).toBeLessThanOrEqual(60);
  }
});

for (const [percent, five, gap] of [
  [100, null, 60], [99, null, 300], [100, 99, 60], [99, 100, 60],
] as const) test(`peer session at ${percent}%, five_hour ${five}: check every ${gap}s`, async () => {
  const f = pair(); f.cool("a");
  f.session.b = { percent, resets_at: reset };
  if (five !== null) f.five.b = fiveHour(five, hour);
  await f.run(10 * minute);
  expect(f.gaps("a")).toEqual(Array(600 / gap - 1).fill(gap));
});

test("an expired full session restores ordinary checks but still needs fresh proof of service", async () => {
  const f = pair(); f.cool("a");
  f.session.b = { percent: 100, resets_at: new Date(now + 2 * minute).toISOString() };
  await f.run(3 * minute);
  expect(servedNow(f.s, f.hub.obs, opus, f.time)).toBe(false);
  await f.run(5 * minute);
  expect(f.gaps("a")).toEqual([60, 300]);
});

test("once the peer's five-hour window ends, the ordinary five minutes return without a new reading of it", async () => {
  const f = pair(); f.cool("a"); f.used.a = 60; f.five.b = fiveHour(100, 12 * minute);
  await f.run(12 * minute);
  expect(new Set(f.gaps("a"))).toEqual(new Set([60]));
  const fast = f.gaps("a").length;
  await f.run(30 * minute);
  expect(new Set(f.gaps("a").slice(fast + 1))).toEqual(new Set([300]));
  // The peer's own reads stay five minutes apart: the window ended between two of them.
  expect(new Set(f.gaps("b"))).toEqual(new Set([300]));
});

test("a five-hour reading missing from older state, or with room, leaves the peer able to serve", async () => {
  const old = pair(); old.cool("a"); old.used.a = 60;
  await old.run(minute); delete old.s.recovery!.b.five; old.s.recovery!.b.checkedAt = old.time + hour;
  await old.run(8 * minute); expect(old.gaps("a")).toEqual([300]);
  const room = pair(); room.cool("a"); room.used.a = 60; room.five.b = fiveHour(99, 4 * hour);
  await room.run(hour); expect(room.gaps("a")).toEqual(Array(11).fill(300));
});

test("the five-hour reading stays out of the meters that detect and record resets", async () => {
  const f = pair(); f.five.b = fiveHour(100, hour);
  await f.run(minute);
  expect(f.s.recovery!.b.five).toEqual({ utilization: 1, reset: Math.floor((now + hour) / second) * second });
  expect(Object.keys(f.s.recovery!.b.meters!).sort()).toEqual(["fable", "weekly"]);
  f.five.b = fiveHour(0, 6 * hour); // The largest drop there is.
  await f.run(10 * minute);
  expect(f.s.recovery!.b.five!.utilization).toBe(0);
  expect(f.s.resets!.b.lastUsedAt).toBeUndefined();
});

for (const [name, next] of [["no", undefined], ["an empty", ""], ["a past", new Date(now - minute).toISOString()]] as const)
  test(`a peer with ${name} hold time can serve: still five minutes`, async () => {
    const f = pair(); f.cool("a"); f.used.a = 60; f.hub.obs[1].next_retry_after = next;
    await f.run(hour); expect(f.gaps("a")).toEqual(Array(11).fill(300));
  });

test("a peer out of Fable only: Fable is checked every minute, another model every five", async () => {
  for (const [model, gap] of [[fable, 60], [opus, 300]] as const) {
    const f = pair(); f.cool("a", model); f.fableUsed.b = 100;
    await f.run(20 * minute); expect(new Set(f.gaps("a"))).toEqual(new Set([gap]));
  }
});

test("an account cooled as a whole: every minute while one of its models has no other account, else every five", async () => {
  for (const alone of [true, false]) {
    const f = pair(); f.used.b = 60;
    f.hub.obs[0].cooldowns = [{ scope: "credential", reason: "quota", retry_at: reset }];
    if (alone) f.cool("b", sonnet);
    await f.run(20 * minute); expect(new Set(f.gaps("a"))).toEqual(new Set([alone ? 60 : 300]));
  }
});

for (const when of ["at once", "a tick later"]) test(`clears that a new refusal follows ${when} come at 0, 5 and 10 minutes, then checks stay five minutes apart`, async () => {
  const f = pair(); f.used.b = 100; f.cool("a"); f.cool("b"); f.used.a = 2;
  if (when === "at once") f.onClear = id => f.cool(id);
  const a = f.hub.obs[0];
  for (let i = 0; i < 80; i++) {
    if (!a.cooldowns!.length) f.cool("a");
    await f.run(POLICY_TICK_MS);
  }
  expect(f.clears.map(c => (c.at - f.clears[0].at) / minute)).toEqual([0, 5, 10]);
  expect(new Set(f.gaps("a"))).toEqual(new Set([300]));
});

test("a refusal already used for one clear is not checked fast: only a new one can be cleared", async () => {
  const f = pair(); f.used.b = 100; f.cool("a"); f.cool("b"); f.used.a = 2;
  const same = structuredClone(f.hub.obs[0].cooldowns);
  f.onClear = () => { f.hub.obs[0].cooldowns = same; };
  await f.run(30 * minute);
  expect(f.clears).toHaveLength(1); expect(new Set(f.gaps("a"))).toEqual(new Set([300]));
  f.onClear = () => {}; f.hub.obs[0].cooldowns = []; f.cool("a");
  await f.run(1.5 * minute); expect(f.clears).toHaveLength(2);
});
