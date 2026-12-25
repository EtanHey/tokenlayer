// After a reset nobody has used, a window is 0% with no reset time. That is room for "an account serves again", and only for
// that: it clears no cooldown and spends no reset.
import { expect, test } from "bun:test";
import type { Observation } from "../../src/fable/core";
import { reconcile, servedNow } from "../../src/fable/recovery";
import { models, observed, state } from "./fixtures";

const minute = 60_000, [fable, opus] = models as [string, string], start = Date.now();
const later = new Date(start + 3 * 24 * 60 * minute).toISOString();
const idle = { utilization: 0, resets_at: null }, week = (n: number) => ({ utilization: n, resets_at: later });
const limit = (kind: string, percent: number, resets_at: string | null = later, model?: string) => ({ kind, percent, resets_at, scope: model ? { model: { display_name: model } } : null });

/** One account, read once with this usage answer. The five-hour window was full at the read before it. */
async function read(body: object, o: Partial<Observation> = {}) {
  const s = state(), account = { ...observed("a"), provider: "claude", account_type: "oauth", quota: undefined, model_quotas: undefined, ...o } as Observation, posts: string[] = [];
  let now = start, usage: object = { five_hour: { utilization: 100, resets_at: new Date(start + 5 * minute).toISOString() }, seven_day: week(40), limits: null };
  const tick = () => reconcile(s, { observations: async () => [structuredClone(account)], request: async (_, path) => {
    if (path !== "/requests/api-call") posts.push(path);
    return { status_code: 200, body: JSON.stringify(usage) };
  } }, () => {}, () => now);
  await tick(); expect(servedNow(s, [account], opus, now)).toBe(false);
  now += 6 * minute; usage = body; await tick();
  return { serves: (model = opus, after = 0) => servedNow(s, [account], model, now + after), posts, recovery: s.recovery!.a! };
}

for (const [name, body] of [
  ["the five-hour window", { five_hour: idle, seven_day: week(40), limits: null }],
  ["the five-hour window, in the list of limits too", { five_hour: idle, seven_day: week(40), limits: [limit("session", 0, null), limit("weekly_all", 40)] }],
  ["the week", { five_hour: null, seven_day: idle, limits: null }],
  ["the week, in the list of limits", { five_hour: null, seven_day: null, limits: [limit("weekly_all", 0, null), limit("weekly_scoped", 0, null, "Fable")] }],
  ["everything", { five_hour: idle, seven_day: idle, limits: [limit("session", 0, null), limit("weekly_all", 0, null)] }],
] as const) test(`idle, so there is room: ${name}`, async () => {
  const r = await read(body);
  expect(r.serves()).toBe(true); expect(r.serves(fable)).toBe(true);
  // A reading, not a memory: too old, it says nothing.
  expect(r.serves(opus, 11 * minute)).toBe(false);
});
for (const [name, body, models] of [
  ["the week is used up", { five_hour: idle, seven_day: week(100), limits: null }, [opus]],
  ["the week is used up, by the list of limits", { five_hour: idle, seven_day: null, limits: [limit("session", 0, null), limit("weekly_all", 100)] }, [opus]],
  ["Fable's own week is used up", { five_hour: idle, seven_day: week(40), limits: [limit("weekly_all", 40), limit("weekly_scoped", 100, later, "Fable")] }, [fable]],
  ["used, but without a reset time", { five_hour: { utilization: 3, resets_at: null }, seven_day: week(40), limits: null }, [opus]],
  ["another part cannot be read", { five_hour: idle, seven_day: week(40), limits: [limit("weekly_all", 40), { kind: "session", percent: "0", resets_at: null }] }, [opus]],
  ["nothing is said of the week", { five_hour: idle, seven_day: null, limits: null }, [opus]],
] as const) test(`idle in one place is not room everywhere: ${name}`, async () => {
  const r = await read(body); for (const model of models) expect(r.serves(model)).toBe(false);
});
test("the hub's own cooldown still counts, and an idle window neither clears it nor spends a reset", async () => {
  const cooldowns = [{ scope: "credential", reason: "quota", retry_at: later }];
  const quota = observed("a", 0.99).quota!; quota.signals!["Anthropic-Ratelimit-Unified-7d-Reset"] = String(Date.parse(later) / 1000); quota.signals!["Anthropic-Ratelimit-Unified-7d-Status"] = "rejected";
  for (const body of [{ five_hour: idle, seven_day: idle, limits: null }, { five_hour: idle, seven_day: week(0), limits: [limit("session", 0, null), limit("weekly_all", 0, null)] }, { five_hour: idle, seven_day: week(0), limits: [limit("weekly_all", 0)] }]) {
    const r = await read(body, { cooldowns, quota });
    expect(r.serves()).toBe(false); expect(r.posts).toEqual([]); expect(r.recovery.attempted).toBeUndefined();
  }
});
test("the next ordinary reading replaces the idle one", async () => {
  const r = await read({ five_hour: { utilization: 2, resets_at: later }, seven_day: week(40), limits: null });
  expect(r.recovery.idle).toBeUndefined(); expect(r.serves()).toBe(true);
});
