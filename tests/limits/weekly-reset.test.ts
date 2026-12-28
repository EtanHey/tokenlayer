import { expect, test } from "bun:test";
import { quota, selectorRanks } from "../../src/dashboard/server";
import { drainRank, type State } from "../../src/fable/core";
import { currentReadings } from "../../src/fable/current-readings";
import { labelHash } from "../../src/lib/hash";
import { limitsAnswer } from "../../src/limits/answer";
import { enrich } from "../../src/usage/projection";
import { recoveryEnvelope } from "../../src/usage/recovery-transfer";
import { observed, state } from "../fable/fixtures";

const now = Math.floor(Date.now() / 1000) * 1000, reset = now + 13 * 3600000;
const a = { ...observed("a"), provider: "claude", account_type: "oauth",
  quota: { observed_at: new Date(now).toISOString(), signals: {
    "Anthropic-Ratelimit-Unified-7d-Reset": String(reset / 1000) } } };
const saved = { source: "usage" as const, utilization: 1, observedAt: now - 60000, reset: reset - 3600000 };
function setup(weekly = saved): State {
  return { ...state(), mode: "partition", recovery: { a: {
    index: "a", checkedAt: weekly.observedAt, result: "checked", meters: { weekly } } } };
}

async function read(s: State, end = saved.reset) {
  const row = { credential: labelHash("a"), meter: "weekly", at: saved.observedAt, u: 1, reset: end };
  const answer = limitsAnswer({ queryJSON: async <T,>(sql: string) => (sql.includes("proxy_usage") ? [row] : []) as T[] },
    { observations: async () => [a], state: () => s, quota, ranks: selectorRanks, model: "claude-fable-5-2" }, false, false);
  const card = (await answer()).cards[0]!.limits[0]!;
  return { card, own: answer.plan()!.accounts[0]!.weekly };
}

test("a routable account keeps the other week's real point but no current balance or forecast", async () => {
  const s = setup();
  expect(drainRank(s, a, now)).toMatchObject({ rank: 0, reset });
  const { card, own } = await read(s);
  expect(own.left).toBeNull();
  expect(own.line).toEqual([]);
  expect(card.left).toBeNull();
  expect(card.future).toEqual([]);
  expect(own.past.flatMap(x => x.pts)).toEqual([[saved.observedAt, 0]]);
});

test("history alone must match the hub week before it can fill in", async () => {
  expect((await read(state(), reset - 61000)).own.left).toBeNull();
  expect((await read(state(), reset - 60000)).own.left).toBe(0);
  const expired = now - 1000;
  const { own, card } = await read(setup({ ...saved, reset: expired }), expired);
  expect([own.left, card.left]).toEqual([null, null]);
  expect(card.past_resets).toEqual([]);
});

test("the usage reader accepts a minute of drift, never an older different week", () => {
  const account = (weekly: typeof saved) => enrich({
    files: [a], recovery_meters: recoveryEnvelope(setup(weekly), now, [a]),
  }, [], now).accounts[0]!;
  expect(account(saved).left_pct).toBeNull();
  expect(account({ ...saved, reset: reset - 60000 }).left_pct).toBe(0);
  expect(account({ ...saved, observedAt: now }).left_pct).toBeNull();
});

test("both transfer formats keep the sample at its original time and accept a newer meter", () => {
  const s = setup();
  const files = [currentReadings(s.recovery!.a, a, now).shown];
  for (const input of [{ files, recovery_meters: recoveryEnvelope(s, now, [a]) },
    { files: [a], recovery_meters: recoveryEnvelope(s, now) }]) {
    const result = enrich(input, [], now);
    expect(result.accounts[0]!.left_pct).toBeNull();
    expect(result.history).toContainEqual({ label: labelHash("a"), window: "weekly", pct: 100,
      observed_at: new Date(saved.observedAt).toISOString(), resets_at: new Date(saved.reset).toISOString() });
  }
  const newer = setup({ ...saved, observedAt: now + 1, utilization: 0.25 });
  expect(enrich({ files: [a], recovery_meters: recoveryEnvelope(newer, now + 1, [a]) }, [], now + 1)
    .accounts[0]!.left_pct).toBe(75);
});
