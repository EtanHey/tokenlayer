import { expect, test } from "bun:test";
import { reconcile } from "../../src/fable/recovery";
import { fakeHub, models, state } from "./fixtures";
import { spawnFableCli } from "../support/fable-cli";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const minute = 60_000, cadence = 5 * minute;
const now = Date.now(), iso = (t: number) => new Date(t).toISOString();
const window = now + 24 * 60 * minute;
const limits = (weekly: number, fable: number, end = window) => ({
  five_hour: null,
  limits: [
    { kind: "weekly_all", percent: weekly, resets_at: iso(end), scope: null },
    { kind: "weekly_scoped", percent: 99, resets_at: iso(end), scope: { model: { display_name: "Other" } } },
    { kind: "weekly_scoped", percent: fable, resets_at: iso(end), scope: { model: { id: null, display_name: "Fable" }, surface: null } },
  ],
});

function monitor(kind: "fable" | "weekly" | "unknown", left: number | null = 2) {
  let s = state(), saved = "", time = now;
  Object.assign(s, { resets: { a: { left, kind, confirmedByEtan: left !== null, source: "etan" } } });
  const events: unknown[] = [], calls: string[] = [], hub = fakeHub();
  for (const c of hub.obs) Object.assign(c, { provider: "claude", account_type: "oauth" });
  let body: unknown = limits(51, 96), failed = false, failEvent = false;
  const api = { ...hub, request: async (_method: string, endpoint: string, request?: unknown) => {
    expect(endpoint).toBe("/requests/api-call");
    const { auth_index } = request as { auth_index: string };
    calls.push(auth_index);
    return failed ? { status_code: 502 } : { status_code: 200, body: JSON.stringify(auth_index === "a" ? body : limits(20, 20)) };
  } };
  const run = () => reconcile(s, api, () => { saved = JSON.stringify(s); }, () => time, e => { if (failEvent) throw Error("event append failed"); events.push(e); });
  return {
    events, calls, hub, get resets() { return s.resets; },
    run, restart() { s = JSON.parse(saved); }, advance(ms: number = cadence) { time += ms; },
    set body(v: unknown) { body = v; }, set failed(v: boolean) { failed = v; },
    set failEvent(v: boolean) { failEvent = v; },
  };
}

test("same-window Fable drop debits once and emits a detected event across restart", async () => {
  const f = monitor("fable");
  await f.run(); f.restart(); f.advance(); f.body = limits(4, 2);
  await f.run(); f.restart(); f.advance(); await f.run();
  expect(f.resets!.a).toMatchObject({ left: 1, kind: "fable", source: "detected", lastUsedAt: iso(now + cadence) });
  expect(f.events).toEqual([expect.objectContaining({ stage: "reset-used", account: "a", kind: "fable", source: "detected", left: 1, at: iso(now + cadence) })]);
});

test("a weekly drop beyond the Fable share debits only the weekly grant", async () => {
  const f = monitor("weekly");
  f.body = limits(95, 96); await f.run(); f.advance();
  f.body = limits(2, 2); await f.run();
  expect(f.resets!.a).toMatchObject({ left: 1, kind: "weekly", source: "detected" });
  expect(f.events).toEqual([expect.objectContaining({ stage: "reset-used", kind: "weekly" })]);
});

const share = (limit_index: number, used: number | undefined, allowance: number) => ({
  limit_index, used_percent_of_weekly: used, allowance_percent_of_weekly: allowance,
});
const withShares = (weekly: number, scoped: number, ...shares: ReturnType<typeof share>[]) => ({
  ...limits(weekly, scoped), weekly_scoped_shares: shares,
});

for (const [name, weekly, nextWeekly, used, allowance] of [
  ["reported Fable share on a Fable-heavy account", 96, 2, 94, 100],
  ["reviewer's 0.66 ratio, allowance fallback", 96 * 0.66, 2 * 0.66, undefined, 66],
] as const) test(`a same-window scoped collapse uses the ${name} and debits Fable`, async () => {
  const f = monitor("fable");
  f.body = withShares(weekly, 96, share(1, 20, 20), share(2, used, allowance));
  await f.run(); f.restart(); f.advance();
  f.body = withShares(nextWeekly, 2, share(2, 1, 50), share(1, 20, 20));
  await f.run();
  expect(f.resets!.a?.left).toBe(1);
  expect(f.events).toEqual([expect.objectContaining({ stage: "reset-used", kind: "fable", left: 1 })]);
});

for (const [used, allowance] of [[65, 80], [undefined, 66]] as const)
  test(`a mixed-account weekly reset uses the Fable limit's ${used === undefined ? "allowance" : "reported share"}`, async () => {
    const f = monitor("fable");
    f.body = withShares(81, 96, share(1, 79, 80), share(2, used, allowance));
    await f.run(); f.advance();
    f.body = withShares(0, 2, share(2, 0, 80));
    await f.run();
    expect(f.resets!.a?.left).toBe(2);
    expect(f.events).toEqual([expect.objectContaining({ stage: "reset-used", kind: "weekly", left: 2 })]);
  });

for (const kind of ["fable", "weekly", "unknown"] as const) test(`ambiguous reset uses the ${kind} ledger kind when available`, async () => {
  const f = monitor(kind);
  f.body = withShares(96, 96, share(2, 96, 100));
  await f.run(); f.advance();
  f.body = withShares(2, 2, share(2, 2, 100));
  await f.run();
  expect(f.resets!.a?.left).toBe(kind === "unknown" ? 2 : 1);
  expect(f.events).toEqual([expect.objectContaining({ stage: "reset-used", kind: kind === "unknown" ? "fable" : kind })]);
});

for (const [name, next] of [["rollover", limits(2, 1, window + 24 * 60 * minute)], ["rounding", limits(50, 93)]] as const) {
  test(`${name} refreshes checkedAt without counting a reset`, async () => {
    const f = monitor("fable");
    await f.run(); f.advance(); f.body = next; await f.run();
    expect(f.resets!.a).toMatchObject({ left: 2, checkedAt: iso(now + cadence) });
    expect(f.events).toEqual([]);
  });
}

for (const left of [0, null] as const) test(`detected use keeps left at ${left}`, async () => {
  const f = monitor("fable", left);
  await f.run(); f.advance(); f.body = limits(4, 2); await f.run();
  expect(f.resets!.a).toMatchObject({ left, source: "detected", lastUsedAt: iso(now + cadence) });
  expect(f.events).toHaveLength(1);
});

test("fresh hub Fable headers can supply a missing scoped meter", async () => {
  const f = monitor("fable");
  const q = f.hub.obs[0].model_quotas![models[0]];
  q.signals!["Anthropic-Ratelimit-Unified-7d_oi-Reset"] = String(Math.floor(window / 1_000));
  const sample = (weekly: number, scoped: number, at: number) => {
    f.body = { ...limits(weekly, scoped), limits: limits(weekly, scoped).limits.slice(0, 2) };
    q.signals!["Anthropic-Ratelimit-Unified-7d_oi-Utilization"] = String(scoped / 100);
    q.observed_at = iso(at);
  };
  sample(51, 96, now); await f.run(); f.advance();
  sample(4, 2, now + cadence); await f.run();
  expect(f.events).toEqual([expect.objectContaining({ stage: "reset-used", kind: "fable" })]);
});

test("a debit survives failed event append without charging twice", async () => {
  const f = monitor("fable");
  await f.run(); f.advance(); f.body = limits(4, 2); f.failEvent = true;
  await expect(f.run()).rejects.toThrow("event append failed");
  f.restart(); f.failEvent = false; await f.run();
  expect(f.resets!.a?.left).toBe(1);
  expect(f.events).toHaveLength(1);
});

test("both accounts are read every five minutes; a failed read preserves last successful evaluation", async () => {
  const f = monitor("fable");
  await f.run(); expect(f.calls).toEqual(["a", "b"]);
  expect(f.resets!.b).toMatchObject({ left: null, kind: "unknown", checkedAt: iso(now) });
  f.restart(); f.advance(cadence - 1); await f.run(); expect(f.calls).toEqual(["a", "b"]);
  f.advance(1); f.failed = true; await f.run();
  expect(f.calls).toEqual(["a", "b", "a", "b"]);
  expect(f.resets!.a).toMatchObject({ left: 2, checkedAt: iso(now) });
  expect(f.events).toEqual([]);
});

test("real CLI seeds kind and expiry, emits resets-set and reports the effective expired balance", async () => {
  const hub = fakeHub(), dir = mkdtempSync(tmpdir() + "/fable-auto-resets-");
  writeFileSync(dir + "/state", JSON.stringify(state()));
  const server = Bun.serve({ port: 0, fetch: () => Response.json({ files: hub.obs.map(c => ({
    ...c, provider: "claude", account_type: "oauth",
  })) }) });
  async function invoke(...args: string[]) {
    const p = spawnFableCli(args, dir, server.url.origin);
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    expect(err).toBe(""); expect(code).toBe(0);
    return out ? JSON.parse(out) : undefined;
  }
  try {
    const expiresAt = iso(now - minute);
    await invoke("resets", "set", "--account", "a", "--left", "1", "--confirmed", "--kind", "fable", "--expires", expiresAt);
    const stored = JSON.parse(readFileSync(dir + "/state", "utf8"));
    expect(stored.resets.a).toMatchObject({ left: 1, kind: "fable", expiresAt, confirmedByEtan: true, source: "etan" });
    const event = JSON.parse(readFileSync(dir + "/events", "utf8"));
    expect(event).toMatchObject({ stage: "resets-set", status: "idempotent-set", account: "a", kind: "fable", left: 1, expiresAt });
    expect((await invoke("status", "--json")).resets.a).toMatchObject({ kind: "fable", left: 0, expiresAt });
    expect(JSON.parse(readFileSync(dir + "/state", "utf8")).resets.a.left).toBe(1);
  } finally { server.stop(true); rmSync(dir, { recursive: true }); }
});

test("CLI plan uses fixed preferences for healthy, Fable out, non-Fable out, both out, and stale", async () => {
  const hub = fakeHub(), dir = mkdtempSync(tmpdir() + "/fixed-policy-");
  const s = state();
  Object.assign(s, { fableAccount: "b", mode: "drain", nonFableSpill: false, spillover: false, strictFableAccount: true });
  s.requested.mode = "drain";
  writeFileSync(dir + "/state", JSON.stringify(s));
  const server = Bun.serve({ port: 0, fetch: () => Response.json({ files: hub.obs.map(c => ({
    ...c, provider: "claude", account_type: "oauth",
  })) }) });
  async function planned() {
    const p = spawnFableCli(["plan", "--account", "b", "--no-non-fable-spill"], dir, server.url.origin);
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    expect(err).toBe(""); expect(code).toBe(0);
    return JSON.parse(out).desired;
  }
  try {
    expect(await planned()).toEqual({ a: { priority: 100, excluded_models: models.slice(1) }, b: { priority: 50, excluded_models: null } });
    hub.obs[0].quota!.signals!["Anthropic-Ratelimit-Unified-7d_oi-Utilization"] = "1";
    expect(await planned()).toEqual({ a: { priority: 50, excluded_models: models.slice(1) }, b: { priority: 100, excluded_models: null } });
    hub.obs[1].unavailable = true;
    expect(await planned()).toEqual({ a: { priority: 50, excluded_models: null }, b: { priority: 100, excluded_models: null } });
    hub.obs[0].quota!.signals!["Anthropic-Ratelimit-Unified-7d_oi-Utilization"] = "0.2";
    expect(await planned()).toEqual({ a: { priority: 100, excluded_models: null }, b: { priority: 50, excluded_models: null } });
    hub.obs[1].unavailable = false;
    hub.obs[1].quota!.signals!["Anthropic-Ratelimit-Unified-7d-Utilization"] = "1";
    hub.obs[1].quota!.observed_at = iso(now - 6 * minute);
    hub.obs[0].quota = null;
    hub.obs[0].model_quotas = {};
    expect(await planned()).toEqual({ a: { priority: 100, excluded_models: models.slice(1) }, b: { priority: 50, excluded_models: null } });
  } finally { server.stop(true); rmSync(dir, { recursive: true }); }
});

test("CLI without a Fable account env uses saved identity, then a unique domain match", async () => {
  const hub = fakeHub(), dir = mkdtempSync(tmpdir() + "/fable-default-account-");
  const s = state();
  const server = Bun.serve({
    port: 0,
    fetch: request => {
      if (new URL(request.url).pathname.endsWith("/credentials/models"))
        return Response.json({ models: models.map(id => ({ id })) });
      return Response.json({ files: hub.obs.map(c => ({ ...c, provider: "claude", account_type: "oauth" })) });
    },
  });
  const writeState = (account: string, a: string, b: string) => {
    s.fableAccount = account;
    s.baseline.a.email = hub.obs[0].email = a;
    s.baseline.b.email = hub.obs[1].email = b;
    writeFileSync(dir + "/state", JSON.stringify(s));
  };
  async function invoke(command: string) {
    const p = spawnFableCli([command], dir, server.url.origin, undefined, { withoutFableAccount: true });
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code, out: out ? JSON.parse(out) : undefined, err };
  }
  const preferredFixtureEmail = () => `fixture-${crypto.randomUUID()}` + "@heyman.net";
  try {
    writeState("saved@example.test", "saved@example.test", preferredFixtureEmail());
    expect((await invoke("plan")).out.desired.a.priority).toBe(100);
    writeState("", "other@example.test", preferredFixtureEmail());
    expect((await invoke("plan")).out.desired.b.priority).toBe(100);
    for (const [a, b, count] of [
      ["a@example.test", "b@example.test", 0],
      [preferredFixtureEmail(), preferredFixtureEmail(), 2],
    ] as const) {
      writeState("", a, b);
      const reason = `Fable account unset: expected one @heyman.net baseline credential, found ${count}`;
      expect((await invoke("plan")).out).toMatchObject({ applied: "UNKNOWN", reason });
      expect(await invoke("partition")).toMatchObject({ code: 1, err: expect.stringContaining(reason) });
      expect((await invoke("status")).out).toMatchObject({ applied: "UNKNOWN", reason });
    }
  } finally { server.stop(true); rmSync(dir, { recursive: true }); }
});
