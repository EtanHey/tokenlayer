import { expect, test } from "bun:test";
import { allowed, drainRank, plan } from "../../src/fable/core";
import { models, observed, state } from "./fixtures";

const hour = 3_600_000;
const prefix = "Anthropic-Ratelimit-Unified-";
function setup() {
  const s = state();
  s.mode = "partition";
  const now = Math.floor(Date.now() / 1000) * 1000;
  const a = observed("a", 0.51), b = observed("b", 0.05);
  const reset = (hours: number) => String((now + hours * hour) / 1000);
  a.quota!.signals![prefix + "7d-Reset"] = reset(23);
  b.quota!.signals![prefix + "7d-Reset"] = reset(6 * 24);
  const desired = () => plan(s, [a, b], now).desired;
  function expectTop(id: "a" | "b") {
    const fields = desired();
    expect(fields[id].priority!).toBeGreaterThan(fields[id === "a" ? "b" : "a"].priority!);
    expect(allowed(models, fields[id])).toContain(models[1]);
  }
  return { s, a, b, now, reset, desired, expectTop };
}

test("spend 49% left resetting in 23h before 95% left resetting in six days", () => {
  const { b, reset, expectTop } = setup();
  expectTop("a");
  b.quota!.signals![prefix + "7d-Reset"] = reset(12);
  expectTop("b");
});

test("96% allowed_warning keeps the earlier account first for every model until blocked", () => {
  const { a, b, desired, expectTop } = setup();
  const signals = a.quota!.signals!;
  signals[prefix + "7d-Status"] = "allowed_warning";
  b.quota!.signals![prefix + "7d-Utilization"] = "0.07";
  for (const used of ["0.95", "0.96", "0.999"]) {
    signals[prefix + "7d-Utilization"] = used;
    expect(desired()).toEqual({
      a: { priority: 100, excluded_models: null },
      b: { priority: 50, excluded_models: null },
    });
  }
  a.cooldowns = [{ scope: "credential", remaining_seconds: 60 }];
  expectTop("b");
  a.cooldowns = [];
  signals[prefix + "7d-Utilization"] = "1";
  expectTop("b");
});

test("Sunday rollover puts Friday first for every model including Fable", () => {
  const { s, a, b, now, reset } = setup();
  // From Saturday 13:00 UTC, Sunday 02:00 is 13 hours away and Friday 19:00 is 150.
  a.quota!.signals![prefix + "7d-Reset"] = reset(13);
  b.quota!.signals![prefix + "7d-Reset"] = reset(150);
  a.quota!.signals![prefix + "7d-Utilization"] = "0.96";
  const boundary = now + 13 * hour;
  expect(plan(s, [a, b], boundary - 1).desired.a.priority).toBe(100);
  a.quota!.signals![prefix + "7d-Utilization"] = "1";
  expect(drainRank(s, a, boundary)).toMatchObject({ rank: 0, reset: boundary + 168 * hour });
  expect(plan(s, [a, b], boundary).desired).toEqual({
    a: { priority: 50, excluded_models: null },
    b: { priority: 100, excluded_models: null },
  });
});

test("a fresh weekly rejection or non-allowed status overrides an earlier reset", () => {
  const { a, expectTop } = setup();
  for (const status of ["rejected", "not_allowed"]) {
    a.quota!.signals![prefix + "7d-Status"] = status;
    expectTop("b");
  }
});

test("refreshing or pending leaves the earliest account on top", () => {
  const { a, expectTop } = setup();
  for (const status of ["refreshing", "pending"]) {
    a.status = status;
    expectTop("a");
  }
  a.status = "error";
  expectTop("b");
});

test("a stale 429 message stops demoting an idle account when its retry time expires", () => {
  const { a, now, expectTop } = setup();
  a.status_message = "429 rate limited";
  a.next_retry_after = new Date(now + hour).toISOString();
  expectTop("b");
  a.next_retry_after = new Date(now - hour).toISOString();
  expectTop("a");
});

test("an idle account with unknown quota ranks by its recovery meter reset", () => {
  const { s, a, now, expectTop } = setup();
  a.quota = null;
  a.model_quotas = {};
  s.recovery = { a: { index: "a", checkedAt: now, result: "checked", meters: {
    weekly: { utilization: 0.51, reset: now + 23 * hour, observedAt: now, source: "usage" },
  } } };
  expectTop("a");
  s.recovery.a.index = "different";
  expectTop("b");
});

test("5h breaks a weekly tie, credential cooldown overrides it, Fable refusal stays local", () => {
  const { a, b, reset, expectTop, desired, s } = setup();
  b.quota!.signals![prefix + "7d-Reset"] = reset(23);
  a.quota!.signals![prefix + "5h-Reset"] = reset(4);
  b.quota!.signals![prefix + "5h-Reset"] = reset(1);
  expectTop("b");
  b.cooldowns = [{ scope: "credential", remaining_seconds: 60 }];
  expectTop("a");
  b.cooldowns = [];
  a.quota!.signals![prefix + "5h-Reset"] = reset(0.5);
  a.quota!.signals![prefix + "7d_oi-Utilization"] = String(s.thresholds.fableCapAt);
  expectTop("a");
  expect(allowed(models, desired().a)).toContain(models[0]);
  a.quota!.signals![prefix + "7d_oi-Status"] = "rejected";
  expect(allowed(models, desired().a)).not.toContain(models[0]);
  expect(allowed(models, desired().b)).toContain(models[0]);
});

test("a scoped refusal on the credential alone keeps ordinary traffic first, even without utilization", () => {
  const { a, desired, reset } = setup();
  a.model_quotas = {};
  const signals = a.quota!.signals!;
  delete signals[prefix + "7d_oi-Utilization"];
  signals[prefix + "7d-Status"] = "allowed_warning";
  signals[prefix + "7d_oi-Status"] = "rejected";
  signals[prefix + "7d_oi-Reset"] = reset(1);
  signals[prefix + "Status"] = "rejected";
  for (const claim of ["7d_oi", "seven_day_oi", "seven_day_fable", ""]) {
    signals[prefix + "Representative-Claim"] = claim;
    expect(desired().a).toEqual({ priority: 100, excluded_models: [models[0]] });
  }
});

test("a representative Fable refusal survives a subsequent ordinary response until fresh Fable allowance", () => {
  const { a, desired, now } = setup();
  const q = a.model_quotas![models[0]];
  q.observed_at = new Date(now - 1000).toISOString();
  delete q.signals![prefix + "7d_oi-Status"];
  q.signals![prefix + "Representative-Claim"] = "seven_day_oi";
  q.signals![prefix + "Status"] = "rejected";
  expect(desired().a).toEqual({ priority: 100, excluded_models: [models[0]] });
  a.quota = { observed_at: new Date(now).toISOString(), signals: {
    [prefix + "7d-Reset"]: q.signals![prefix + "7d-Reset"],
    [prefix + "7d-Status"]: "allowed", [prefix + "Status"]: "allowed",
  } };
  expect(desired().a).toEqual({ priority: 100, excluded_models: [models[0]] });
  a.quota.signals![prefix + "7d_oi-Status"] = "allowed";
  expect(desired().a).toEqual({ priority: 100, excluded_models: null });
});

test("explicit shared refusals still demote an account even alongside a Fable rejection", () => {
  const { a, expectTop } = setup();
  const signals = a.quota!.signals!;
  signals[prefix + "7d_oi-Status"] = "rejected";
  signals[prefix + "Status"] = "rejected";
  for (const claim of ["five_hour", "seven_day"]) {
    signals[prefix + "Representative-Claim"] = claim;
    expectTop("b");
  }
  signals[prefix + "Representative-Claim"] = "seven_day_oi";
  for (const window of ["7d", "5h"]) {
    signals[prefix + window + "-Status"] = "rejected";
    expectTop("b");
    signals[prefix + window + "-Status"] = "allowed";
  }
});

test("forced Fable-on-A also preserves a model absent from B's baseline", () => {
  const { s, desired } = setup();
  s.fableSplit = "fable-on-a";
  s.baseline.b.models = [models[0], models[1]];
  expect(desired().a.excluded_models).toEqual([models[1]]);
});
