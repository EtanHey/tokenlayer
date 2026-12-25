// "An account serves again" rests on a usage reading taken after the outage began and after the last refusal. A cooldown that
// ends by the clock says nothing. The controller's own rhythm drives every case, so a reading that never comes would show.
import { expect, test } from "bun:test";
import type { Observation } from "../../src/fable/core";
import { reconcile } from "../../src/fable/recovery";
import { POLICY_TICK_MS } from "../../src/fable/schedule";
import { nextServing, type Serving } from "../../src/fable/serving";
import { models, observed, state } from "./fixtures";

const minute = 60_000, hour = 60 * minute, start = Date.now(), opus = models[1]!;
const iso = (ms: number) => new Date(ms).toISOString(), week = iso(start + 3 * 24 * hour);
const limit = (kind: string, percent: number, resets_at: string | null = week) => ({ kind, percent, resets_at, scope: null });
/** The live shape: `five_hour` is null, and the session is in the list of limits only. */
const usage = (weekly: number, session: object[] = []) => ({ five_hour: null, seven_day: { utilization: weekly, resets_at: week }, limits: [limit("weekly_all", weekly), ...session] });

/** Two accounts behind a stand-in hub, passed over every 30 s like the real ones. */
function controller() {
  const s = state(), reads: number[] = []; let now = start, serving: Serving | undefined;
  const accounts = ["a", "b"].map(id => ({ ...observed(id), provider: "claude", account_type: "oauth", quota: undefined, model_quotas: undefined }) as Observation);
  const says: Record<string, object> = { a: usage(20), b: usage(20) };
  const f = {
    s, accounts, says, reads, get now() { return now; }, get serves() { return serving!.models[opus]!.serves; }, get outages() { return serving!.outages.filter(o => o.model === opus); },
    async pass(ms = POLICY_TICK_MS) {
      now += ms;
      await reconcile(s, { observations: async () => structuredClone(accounts), request: async (_method, path, body) => {
        expect(path).toBe("/requests/api-call"); reads.push(now);
        return { status_code: 200, body: JSON.stringify(says[(body as { auth_index: string }).auth_index]) };
      } }, () => {}, () => now);
      serving = nextServing(serving, s, accounts, now);
    },
    async run(ms: number, each = () => {}) { for (const end = now + ms; now < end;) { await f.pass(); each(); } },
    /** The provider refuses both, and the hub cools them down for this long. */
    refuse(ms: number, signals: Record<string, string> | null = { "Anthropic-Ratelimit-Unified-Status": "rejected" }) {
      for (const c of accounts) {
        c.cooldowns = [{ scope: "credential", reason: "credential_quota", retry_at: iso(now + ms) }] as never;
        c.quota = { observed_at: iso(now), ...(signals ? { signals } : {}) } as never;
      }
    },
  };
  return f;
}

for (const [name, body] of [["a week at 20%", usage(20)], ["an idle week", { five_hour: null, seven_day: null, limits: [limit("weekly_all", 0, null)] }]] as const)
test(`a cooldown that only runs out is no return: the next usage reading makes it one, and that reading comes (${name})`, async () => {
  const f = controller(); f.says.a = f.says.b = body; await f.pass(); expect(f.serves).toBe(true); const read = f.reads.at(-1)!;
  await f.pass(); f.refuse(90_000); await f.pass(); expect(f.serves).toBe(false);
  // The cooldowns are over, and the last reading, which showed room, is from before the refusal.
  await f.run(2 * minute); expect(f.reads.at(-1)).toBe(read); expect(f.accounts.every(c => Date.parse(c.cooldowns![0]!.retry_at!) < f.now)).toBe(true);
  expect(f.serves).toBe(false); expect(f.outages).toEqual([]);
  await f.run(3 * minute); expect(f.serves).toBe(true);
  const back = Date.parse(f.outages[0]!.since); expect(f.outages).toHaveLength(1);
  expect(f.reads.some(at => at > read && at <= back)).toBe(true); expect(back - read).toBeLessThanOrEqual(5 * minute + POLICY_TICK_MS);
});
test("a reading taken while the accounts are out counts, once no cooldown is left", async () => {
  const f = controller(); await f.pass(); f.refuse(20 * minute); await f.pass();
  let last = false; await f.run(19 * minute, () => { last ||= f.serves; }); expect(last).toBe(false);
  await f.run(minute); expect(f.serves).toBe(true);
});
test("refused again in the middle of an outage: a reading from before that does not count", async () => {
  const f = controller(); await f.pass(); f.refuse(20 * minute); await f.run(6 * minute); expect(f.serves).toBe(false);
  // Read once during the outage, and refused again right after, for a moment only.
  const read = f.reads.at(-1)!; expect(read).toBeGreaterThan(start + minute); f.refuse(20_000);
  await f.pass(); expect(f.reads.at(-1)).toBe(read); expect(f.serves).toBe(false);
  await f.run(5 * minute); expect(f.serves).toBe(true); expect(f.reads.at(-1)).toBeGreaterThan(read);
});
test("refused in the same half minute as a reading, and the hub does not say when: that reading does not count", async () => {
  const f = controller(); await f.pass(); await f.run(4.5 * minute); const before = f.reads.length;
  // This pass reads first; the refusal comes before it looks at who serves.
  const read = nextRead(f, () => f.refuse(20_000, null)); await f.pass(); read(); expect(f.reads.length).toBeGreaterThan(before); expect(f.serves).toBe(false);
  await f.pass(); expect(f.serves).toBe(false);
  await f.run(5 * minute); expect(f.serves).toBe(true);
});
/** Runs `then` right after the last usage reading of the next pass; returns how to stop. */
function nextRead(f: ReturnType<typeof controller>, then: () => void) {
  const push = f.reads.push.bind(f.reads); let left = f.accounts.length;
  f.reads.push = (...at: number[]) => { const n = push(...at); if (!--left) then(); return n; };
  return () => { f.reads.push = push; };
}
test("a lost sign-in, done again: the account is read at the next pass, and that is the return", async () => {
  const f = controller(); await f.pass(); f.refuse(14 * hour); Object.assign(f.accounts[0]!, { status: "error", status_message: "invalid_grant", unavailable: true });
  await f.run(hour); expect(f.serves).toBe(false);
  Object.assign(f.accounts[0]!, { status: "active", status_message: undefined, unavailable: false, cooldowns: [], quota: undefined }); const signedIn = f.now;
  await f.pass(); expect(f.serves).toBe(true); expect(Date.parse(f.outages[0]!.since) - signedIn).toBe(POLICY_TICK_MS);
});

for (const [name, weekly] of [["an ordinary reading", limit("weekly_all", 20)], ["a reading with an idle week", limit("weekly_all", 0, null)]] as const)
  test(`a full session, which only the list of limits shows: no account serves, by ${name}`, async () => {
    const f = controller(), full = (resets: number) => ({ five_hour: null, seven_day: null, limits: [weekly, limit("session", 100, iso(resets))] });
    await f.pass(); expect(f.serves).toBe(true);
    const resets = f.now + 15 * minute; f.says.a = f.says.b = full(resets);
    await f.run(6 * minute); expect(f.serves).toBe(false);
    // Its reset time passes; only a new reading shows room.
    f.says.a = f.says.b = full(resets + hour); await f.run(30 * minute); expect(f.serves).toBe(false);
    f.says.a = { five_hour: null, seven_day: null, limits: [weekly, limit("session", 3, iso(f.now + 4 * hour))] };
    await f.run(5.5 * minute); expect(f.serves).toBe(true); expect(f.outages).toHaveLength(1);
    // Nothing else looks at it: no attempt to clear, no reset noted.
    expect(f.s.recovery!.a!.attempted).toBeUndefined(); expect(f.s.pendingResetEvent).toBeUndefined(); expect(f.s.recovery!.a!.five).toBeUndefined();
  });
