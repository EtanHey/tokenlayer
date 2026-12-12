import { expect, test } from "bun:test";
import { allowed, plan } from "../../src/fable/core";
import { labelHash } from "../../src/lib/hash";
import { snapshot } from "../../src/usage/snapshot";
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

test("3% left falls below the weekly floor while the other account is healthy", () => {
  const { a, expectTop } = setup();
  a.quota!.signals![prefix + "7d-Utilization"] = "0.95";
  expectTop("a");
  a.quota!.signals![prefix + "7d-Utilization"] = "0.97";
  expectTop("b");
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

test("active follows the earlier recovery reset even without live hub signals", () => {
  const { a, b, now } = setup();
  a.quota = null;
  a.model_quotas = {};
  const files = [a, b].map(c => ({ ...c, provider: "claude", account_type: "oauth" }));
  const weekly = { utilization: 0.51, reset: now + 23 * hour, observedAt: now, source: "usage" };
  const recovery_meters = { [labelHash(a.auth_index!)]: { weekly } };
  const active = () => snapshot({ files, recovery_meters }, now).accounts.map(c => c.active);
  expect(active()).toEqual([true, false]);
  weekly.utilization = 0.97;
  expect(active()).toEqual([false, true]);
});

test("5h breaks a weekly tie, credential cooldown overrides it, Fable cap stays local", () => {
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
  expect(allowed(models, desired().a)).not.toContain(models[0]);
  expect(allowed(models, desired().b)).toContain(models[0]);
});
