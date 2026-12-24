import { expect, test } from "bun:test";
import { reconcile } from "../../src/fable/recovery";
import { POLICY_TICK_MS } from "../../src/fable/schedule";
import type { Observation } from "../../src/fable/core";
import { fakeHub, models, observed, state } from "./fixtures";

const second = 1000, minute = 60 * second, hour = 60 * minute;
const now = Date.now(), reset = new Date(now + 3 * 24 * hour).toISOString();
const [fable, opus, sonnet] = models;

/** Two adopted accounts behind a fake hub whose credential list, like the real one, carries no catalog. */
function pair() {
  const hub = fakeHub();
  let s = state(), saved = "", time = now, refused = false;
  const used: Record<string, number> = { a: 100, b: 20 };
  const reads: { id: string; at: number }[] = [], clears: { id: string; at: number }[] = [];
  const cool = (id: string, model = opus, retry_at = reset) => {
    const c = hub.obs.find(x => x.id === id)!, full = observed(id, 1).quota!;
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
      return {};
    }
    expect(path).toBe("/requests/api-call");
    reads.push({ id, at: time });
    if (refused) return { status_code: 429, body: "" };
    return { status_code: 200, body: JSON.stringify({ five_hour: null, limits: [
      { kind: "weekly_all", percent: used[id], resets_at: reset, scope: null },
    ] }) };
  } };
  const tick = () => reconcile(s, api, () => { saved = JSON.stringify(s); }, () => time);
  return {
    hub, used, clears, cool, get s() { return s; }, get time() { return time; },
    set refused(v: boolean) { refused = v; },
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
