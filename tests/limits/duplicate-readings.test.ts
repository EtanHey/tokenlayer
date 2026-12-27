import { expect, test } from "bun:test";
import { limit, type Sample } from "../../src/limits/history";
import { H } from "../../src/limits/project";

const now = 500 * H;
const answer = (rows: Sample[], accounts = ["a"], clock = now) =>
  limit("weekly", "All models", accounts.map(account => ({ account, rows })), clock);

test("the last old-week reading and its predecessor share one reset", () => {
  const before = { at: now - H, left: 40, reset: now };
  const on = { ...before, at: now };
  for (const accounts of [["a"], ["a", "b"]]) {
    for (const clock of [now, now + H]) {
      const result = answer([before, on], accounts, clock);
      expect(result.past_resets.map(r => r.gain)).toEqual(accounts.map(() => 60));
      expect(result.burn?.per_h).toBe(0);
      const fresh = answer([before, { ...on, left: 85, reset: now + 168 * H }], accounts, clock);
      expect(fresh.past_resets.map(r => r.gain)).toEqual(accounts.map(() => 60));
      expect(fresh.each.map(r => r.left)).toEqual(accounts.map(() => 85));
    }
  }
});

test("a reading at its reset gives each account one gain even with copies", () => {
  const row = { at: now, left: 40, reset: now };
  for (const accounts of [["a"], ["a", "b"]]) {
    const once = answer([row], accounts);
    for (const count of [1, 2, 3]) {
      const result = answer(Array.from({ length: count }, () => ({ ...row })), accounts);
      expect(result.past_resets.map(r => [r.account, r.gain])).toEqual(accounts.map(a => [a, 60]));
      expect(result).toEqual(once);
    }
  }
});

test("distinct readings at the same time keep their order", () => {
  const a = { at: now, left: 40, reset: null }, b = { ...a, left: 30 }, c = { ...b, reset: now };
  expect(answer([a, b, c]).past_resets.map(r => r.gain)).toEqual([70]);
  expect(answer([a, b, c, { ...a }])).toEqual(answer([a, b, c]));
  expect(answer([b, a])).not.toEqual(answer([a, b]));
});

test("random copies leave the whole weekly answer unchanged", () => {
  let seed = 71237;
  const pick = (n: number) => (seed = seed * 16807 % (2 ** 31 - 1)) % n;
  for (let i = 0; i < 300; i++) {
    const rows = Array.from({ length: 12 }, (_, j) => {
      const at = now - (11 - j) * H;
      return { at, left: pick(101), reset: pick(3) ? at + pick(5) * H : null };
    });
    const copies = rows.flatMap(r => Array.from({ length: pick(3) }, () => ({ ...r })));
    const original = answer(rows);
    expect(answer([...rows, ...copies])).toEqual(original);
    const resets = original.past_resets.map(r => [r.account, r.t].join(":"));
    expect(new Set(resets).size).toBe(resets.length);
  }
});
