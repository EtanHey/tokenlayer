// Pooled Fable: the Fable allowance with every Claude account together, in the same units as each account's own tile
// (percent left of that account's own Fable allowance). Run in a vm, like overview-ui.test.ts. Fixture labels are
// placeholders, never real account names.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(readFileSync("src/dashboard/overview.js", "utf8"), context);
const TL = context.TL;
const H = 3_600_000, D = 24 * H;
const now = Math.floor(Date.now() / H) * H;
const iso = (t: number) => new Date(t).toISOString();

type Fable = { state: string; pct: number | null; resetIn?: number; ageMin?: number } | undefined;
function account(label: string, fable: Fable) {
  const weekly = { state: "fresh", pct: 10, status: "allowed", reset_at: iso(now + 5 * D), observed_at: iso(now), age_s: 0, words: "Read just now" };
  const f = fable && { state: fable.state, pct: fable.pct, status: fable.pct === 100 ? "rejected" : "allowed",
    reset_at: fable.resetIn === undefined ? null : iso(now + fable.resetIn), observed_at: iso(now - (fable.ageMin ?? 0) * 60_000),
    age_s: (fable.ageMin ?? 0) * 60, words: "" };
  return { label, credential: label, role: "other", priority: 50, weekly, ...(f ? { fable: f } : {}), read_at: iso(now), stale: false };
}

test("both accounts read: the known Fable left adds up out of 200%, each account keeps its own reset", () => {
  const p = TL.fablePool([account("account-a", { state: "fresh", pct: 20, resetIn: 4 * D }),
    account("account-b", { state: "fresh", pct: 65, resetIn: 2 * D })], now);
  expect(p).toMatchObject({ left: 115, cap: 200, of: 200, known: 2, total: 2, missing: [] });
  expect(p.parts.map((x: any) => [x.label, x.left, x.reset - now])).toEqual([["account-a", 80, 4 * D], ["account-b", 35, 2 * D]]);
  // Different resets: the account that refills first is named, never one shared reset.
  expect(p.firstReset).toEqual({ label: "account-b", at: now + 2 * D });
});

test("a used-up account is a genuine 0% left: counted in the total, not left out", () => {
  const p = TL.fablePool([account("account-a", { state: "fresh", pct: 100, resetIn: 3 * D }),
    account("account-b", { state: "fresh", pct: 40, resetIn: 6 * D })], now);
  expect(p).toMatchObject({ left: 60, cap: 200, known: 2, missing: [] });
  expect(p.parts[0].left).toBe(0);
});

test("an account with no Fable reading is unknown: not zero, not full, and the total says it is partial", () => {
  for (const fable of [{ state: "none", pct: null }, undefined] as Fable[]) {
    const p = TL.fablePool([account("account-a", { state: "fresh", pct: 20, resetIn: 4 * D }), account("account-b", fable)], now);
    expect(p).toMatchObject({ left: 80, cap: 100, of: 200, known: 1, total: 2, missing: ["account-b"] });
    expect(p.parts[1]).toMatchObject({ label: "account-b", left: null, why: "No Fable reading yet" });
  }
});

test("a reset since the last reading is not promised as full: that account waits for its next reading", () => {
  const p = TL.fablePool([account("account-a", { state: "reset-since", pct: null, resetIn: -2 * H }),
    account("account-b", { state: "fresh", pct: 30, resetIn: 5 * D })], now);
  expect(p).toMatchObject({ left: 70, cap: 100, of: 200, known: 1, missing: ["account-a"] });
  expect(p.parts[0].why).toBe("No reading since its reset");
  expect(p.firstReset).toEqual({ label: "account-b", at: now + 5 * D });
});

test("an old reading still counts, and is marked as old", () => {
  const p = TL.fablePool([account("account-a", { state: "stale", pct: 50, resetIn: 4 * D, ageMin: 120 }),
    account("account-b", { state: "held", pct: 10, resetIn: 5 * D, ageMin: 90 })], now);
  expect(p).toMatchObject({ left: 140, cap: 200, known: 2 });
  expect(p.parts.map((x: any) => x.state)).toEqual(["stale", "held"]);
  expect(p.stale).toEqual(["account-a"]);
});

test("no account read: no total at all", () => {
  const p = TL.fablePool([account("account-a", { state: "none", pct: null }), account("account-b", undefined)], now);
  expect(p).toMatchObject({ left: null, cap: 0, of: 200, known: 0, missing: ["account-a", "account-b"], firstReset: null });
});
