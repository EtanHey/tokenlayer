import { expect, test } from "bun:test";
import { quota, selectorRanks } from "../../src/dashboard/server";
import { quotaKey, type RecoveryCheck } from "../../src/fable/core";
import { labelHash } from "../../src/lib/hash";
import { limitsAnswer } from "../../src/limits/answer";
import { H } from "../../src/limits/project";
import { models, observed, state } from "../fable/fixtures";

async function answer(kind: "dated" | "unused" | "unknown" | "refused" | "held", pair = false) {
  const now = Date.now(), at = now - H, reset = now + 36 * H;
  const a = observed("a", 1, 1), old = a.quota!;
  old.observed_at = new Date(now - 3 * H).toISOString();
  for (const w of ["7d", "7d_oi"]) {
    old.signals![`Anthropic-Ratelimit-Unified-${w}-Status`] = "rejected";
    old.signals![`Anthropic-Ratelimit-Unified-${w}-Reset`] = String(Math.floor((now + H) / 1000));
  }
  const check: RecoveryCheck = { index: "a", checkedAt: at, result: "cleared", superseded: [quotaKey(old)] };
  const meter = { source: "usage" as const, observedAt: at, utilization: .05, reset };
  if (kind === "dated") check.meters = { weekly: meter, fable: meter };
  else if (kind !== "unknown") check.idle = { at, weekly: 0, five: 0, fable: 0, unused: ["weekly", "fable"] };
  if (kind === "held") a.quota_blocked = true;
  if (kind === "refused") old.observed_at = new Date(now - 1000).toISOString();
  const obs = pair ? [a, observed("b", .2, .2)] : [a];
  const read = limitsAnswer({ queryJSON: async <T>(sql: string) => (sql.includes("proxy_usage")
    ? ["weekly", "fable"].map(meter => ({ credential: labelHash("a"), at: now - 3 * H, meter, u: 1, reset: now + H }))
    : []) as T[] }, { observations: async () => obs, quota, ranks: selectorRanks, model: models[0]!,
      state: () => ({ ...state(), recovery: { a: check } }) });
  return { limits: (await read()).cards[0]!.limits, at, reset };
}

for (const kind of ["dated", "unused"] as const) test("cleared week and Fable keep the reset step with " + kind, async () => {
  const { limits, at, reset } = await answer(kind);
  for (const l of limits) {
    expect(l.left).toBe(kind === "unused" ? 100 : 95);
    expect(l.each[0]!.reset).toBe(kind === "unused" ? null : reset);
    expect(l.past_resets).toMatchObject([{ t: at, gain: 100 }]);
  }
});

for (const pair of [false, true]) test("a cleared header cannot supply the missing reading, pair=" + pair, async () => {
  for (const l of (await answer("unknown", pair)).limits) {
    expect(l.left).toBeNull();
    expect(l.burn).toBeNull();
    expect(l.past.flatMap(s => s.pts).length).toBeGreaterThan(0);
  }
});

for (const kind of ["refused", "held"] as const) test("a new refusal or renewed hold wins: " + kind, async () => {
  for (const l of (await answer(kind)).limits) expect(l.left).toBe(0);
});

test("a clear changes only its own share of both pools", async () => {
  for (const l of (await answer("unused", true)).limits) expect(l.left).toBe(180);
});
