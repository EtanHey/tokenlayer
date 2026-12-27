// The Claude routing page draws each account's own line; Usage limits draws their sum. Both come out of one run of
// `project()`, so at every moment the lines must add up to the sum, and run out and come back at the same times.
import { expect, test } from "bun:test";
import { limitsDashboard, SATURDAY, SCENES, type SceneName } from "../dashboard/fixtures/limits";
import { forecast, type Series } from "../../src/limits/history";
import { H, project, type Account, type Point } from "../../src/limits/project";
import { limitsAnswer, type Plan } from "../../src/limits/answer";
import { quota, selectorRanks } from "../../src/dashboard/server";
import { labelHash } from "../../src/lib/hash";
import { observed } from "../fable/fixtures";

const NOW = SATURDAY;
let seed = 11;
const random = () => (seed = seed * 48271 % (2 ** 31 - 1)) / (2 ** 31 - 1), pick = <T>(all: T[]) => all[Math.floor(random() * all.length)]!;
function check(p: ReturnType<typeof project>, what: string) {
  for (const o of p.own) expect([what, o.line.map(([t]) => t)]).toEqual([what, p.future.map(([t]) => t)]);
  p.future.forEach(([, sum], i) => expect(p.own.reduce((n, o) => n + o.line[i]![1], 0)).toBe(sum));
  // Empty at the same moment, and full again at the same moment.
  const zero = p.future.find(([, v]) => v === 0)?.[0] ?? null, twice = p.own.length > 0 && zero !== p.empty_at;
  // The one exception, by name: two resets at one moment. The line steps through 0 between them, and nothing is empty for any time.
  if (twice) expect([what, p.future.filter(([t]) => t === zero).at(-1)![1] > 0]).toEqual([what, true]);
  for (const r of p.resets.filter((r) => r.gain)) expect(p.own.find((o) => o.account === r.account)!.line).toContainEqual([r.t, 100]);
  // One serves at a time, and only while it has something left.
  const spans = p.own.flatMap((o) => o.serves.map(([from, until]) => ({ from, until, line: o.line }))).sort((a, b) => a.from - b.from);
  spans.forEach((s, i) => { if (i) expect(s.from).toBeGreaterThanOrEqual(spans[i - 1]!.until); expect(s.until).toBeGreaterThan(s.from); });
  for (const s of spans) for (const [t, left] of s.line) if (t > s.from && t < s.until) expect(left).toBeGreaterThan(0);
  return twice;
}

test("on random pools the accounts' own lines add up to the total line at every moment", () => {
  let steps = 0, twice = 0;
  for (let n = 0; n < 2000; n++) {
    const pool = Array.from({ length: pick([1, 2, 2, 2, 3]) }, (_, i): Account => {
      const shut = NOW + random() * 90 * H;
      return { account: "a" + i, left: pick([0, 4, 40, 100]) * random(), reset: pick([null, NOW + random() * 168 * H, NOW + random() * 168 * H, NOW + random() * 168 * H]),
        ...(random() < 0.2 ? { cool: NOW + random() * 30 * H } : {}), ...(random() < 0.2 ? { closed: [[shut, shut + 30 * H]] } : {}), ...(random() < 0.1 ? { blockedUntil: NOW + random() * 50 * H } : {}) };
    });
    const pace = random() * 4, short = random() < 0.2 ? { left: pick([0, 40, 100]), reset: NOW + random() * 5 * H, share: 26 } : undefined;
    const p = project(pool, NOW, random() < 0.3 ? (t) => pace * (1 + Math.sin(t / 12 / H)) : pace, pick([undefined, "off", "partition"]), short);
    if (check(p, "pool " + n)) twice++;
    steps += p.future.length;
  }
  expect(twice).toBeLessThan(20);
  expect(steps).toBeGreaterThan(20_000);
});

test("the plan of the page and the card of Usage limits are one forecast, in every scene", async () => {
  const real = Date.now;
  Date.now = () => NOW;
  try {
    for (const scene of Object.keys(SCENES) as SceneName[]) {
      const { card, plan } = await both(scene), weekly = card.limits[0]!;
      const whole = scene !== "unknown";
      expect([scene, plan.empty_at]).toEqual([scene, weekly.empty_at]);
      expect(plan.accounts).toHaveLength(2);
      weekly.future.forEach(([t, sum]: Point, i: number) => {
        expect(plan.accounts.map((a) => a.weekly.line[i]![0])).toEqual([t, t]);
        expect(plan.accounts[0]!.weekly.line[i]![1] + plan.accounts[1]!.weekly.line[i]![1]).toBe(sum);
      });
      expect(weekly.future.length > 0).toBe(whole);
      if (whole) expect(plan.accounts.map((a) => a.weekly.left)).toEqual(weekly.each.map((e: { left: number }) => e.left));
      // One account without a reading takes nothing from the other: Usage has no sum then, the page still has the number.
      else expect(plan.accounts.map((a) => [a.weekly.left, a.weekly.line])).toEqual([[14, []], [null, []]]);
    }
  } finally { Date.now = real; }
});
/** The card and the plan of one answer, over the readings of Usage limits' own fixture. */
async function both(scene: SceneName) {
  const d = limitsDashboard({ scene, now: () => NOW }), m = SCENES[scene], missing = scene === "unknown";
  await d.ask("/api/limits");
  const header = (left: number, reset: number, window: string) => ({ [`Anthropic-Ratelimit-Unified-${window}-Utilization`]: String(1 - left / 100),
    [`Anthropic-Ratelimit-Unified-${window}-Status`]: left ? "allowed" : "rejected", [`Anthropic-Ratelimit-Unified-${window}-Reset`]: String((NOW + reset * H) / 1000) });
  const obs = (["a", "b"] as const).map((id) => {
    const f = m[id === "a" ? "fableA" : "fableB"], q = missing && id === "b" ? undefined : { observed_at: new Date(NOW - 40_000).toISOString(), signals: { ...header(m[id].left, m[id].reset!, "7d"), ...header(f.left, f.reset!, "7d_oi") } };
    return { ...observed(id), quota: q, model_quotas: { "claude-fable-5-2": q } };
  });
  const answer = limitsAnswer({ queryJSON: async () => [] }, { observations: async () => obs as any, state: () => { throw Error("none"); }, ranks: selectorRanks, quota, model: "claude-fable-5-2" }, false, false);
  expect(answer.plan()).toBeUndefined();
  const card = (await answer()).cards[0]! as any, plan = answer.plan()! as Plan;
  expect(plan.accounts.map((a) => a.account)).toEqual(["a", "b"].map(labelHash));
  return { card, plan };
}

test("the page's part stays out of Usage limits' answer", async () => {
  const d = limitsDashboard({ now: () => NOW });
  const text = await (await d.ask("/api/limits")).text();
  for (const word of ['"own"', '"serves"', '"plan"']) expect(text).not.toContain(word);
});

test("an account that waits stands still, and serves from the moment the other one is empty", () => {
  const series = (account: string, left: number, reset: number): Series => ({ account, rows: [{ at: NOW - 20 * H, left: left + 20, reset: NOW + reset * H }, { at: NOW, left, reset: NOW + reset * H }] });
  const f = forecast("weekly", "x", [series("a", 10, 60), series("b", 50, 100)], NOW, "partition");
  const [a, b] = f.own;
  const out = a!.line.find(([, v]) => v === 0)![0];
  expect(a!.serves[0]).toEqual([NOW, out]);
  expect(b!.serves[0]![0]).toBe(out);
  expect(b!.line.filter(([t]) => t <= out).every(([, v]) => v === 50)).toBeTrue();
});
