import { overviewSource } from "../../src/dashboard/overview-source";
// Pooled Fable: the Fable allowance with every Claude account together, in the same units as each account's own tile
// (percent left of that account's own Fable allowance). Only current contributions count: fresh, or held (proven
// unchanged). A stale reading is dated, a disabled account is not available, an unread one is unknown: each is shown
// on its own row and left out of the total. Run in a vm, like overview-ui.test.ts. Labels are placeholders only.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), context);
const TL = context.TL;
const H = 3_600_000, D = 24 * H;
const now = Math.floor(Date.now() / H) * H;
const iso = (t: number) => new Date(t).toISOString();

type Fable = { state: string; pct: number | null; resetIn?: number; ageMin?: number } | undefined;
function account(label: string, fable: Fable, status = "active") {
  const weekly = { state: "fresh", pct: 10, status: "allowed", reset_at: iso(now + 5 * D), observed_at: iso(now), age_s: 0, words: "Read just now" };
  const f = fable && { state: fable.state, pct: fable.pct, status: fable.pct === 100 ? "rejected" : "allowed",
    reset_at: fable.resetIn === undefined ? null : iso(now + fable.resetIn), observed_at: iso(now - (fable.ageMin ?? 0) * 60_000),
    age_s: (fable.ageMin ?? 0) * 60, words: fable.state === "held" ? "Unchanged since 01:00: no Fable request has gone through tokenlayer to this account since then" : "" };
  return { label, credential: label, status, role: "other", priority: 50, weekly, ...(f ? { fable: f } : {}), read_at: iso(now), stale: false };
}
const kinds = (p: any) => p.parts.map((x: any) => [x.label, x.kind, x.left, x.last]);

test("both accounts current: the Fable left adds up out of 200%, each keeps its own reset, and the first is named", () => {
  const p = TL.fablePool([account("account-a", { state: "fresh", pct: 20, resetIn: 4 * D }),
    account("account-b", { state: "fresh", pct: 65, resetIn: 2 * D })], now);
  expect(p).toMatchObject({ left: 115, cap: 200, of: 200, current: 2, total: 2, excluded: [] });
  expect(p.parts.map((x: any) => [x.label, x.left, x.reset - now])).toEqual([["account-a", 80, 4 * D], ["account-b", 35, 2 * D]]);
  expect(p.firstReset).toEqual({ label: "account-b", at: now + 2 * D, complete: true });
});

test("a used-up account is a genuine 0% left: counted in the total, not left out", () => {
  const p = TL.fablePool([account("account-a", { state: "fresh", pct: 100, resetIn: 3 * D }),
    account("account-b", { state: "fresh", pct: 40, resetIn: 6 * D })], now);
  expect(p).toMatchObject({ left: 60, cap: 200, current: 2, excluded: [] });
  expect(kinds(p)[0]).toEqual(["account-a", "current", 0, 0]);
});

test("an account with no Fable reading is unknown: not zero, not full, and the total says it is partial", () => {
  for (const fable of [{ state: "none", pct: null }, undefined] as Fable[]) {
    const p = TL.fablePool([account("account-a", { state: "fresh", pct: 20, resetIn: 4 * D }), account("account-b", fable)], now);
    expect(p).toMatchObject({ left: 80, cap: 100, of: 200, current: 1, total: 2, excluded: ["account-b"] });
    expect(p.parts[1]).toMatchObject({ label: "account-b", kind: "unknown", left: null, last: null, why: "No Fable reading yet" });
  }
});

test("a reset since the last reading is not promised as full, and the other account's reset is only the earliest known", () => {
  const p = TL.fablePool([account("account-a", { state: "reset-since", pct: null, resetIn: -2 * H }),
    account("account-b", { state: "fresh", pct: 30, resetIn: 5 * D })], now);
  expect(p).toMatchObject({ left: 70, cap: 100, of: 200, current: 1, excluded: ["account-a"] });
  expect(p.parts[0]).toMatchObject({ kind: "unknown", why: "No reading since its reset" });
  expect(p.firstReset).toEqual({ label: "account-b", at: now + 5 * D, complete: false });
});

// B1: a stale reading is not proven current. It stays visible as dated, last-known usage, outside the total.
test("a stale reading is dated and out of the total; a held reading is proven unchanged and counts", () => {
  const p = TL.fablePool([account("account-a", { state: "stale", pct: 50, resetIn: 4 * D, ageMin: 120 }),
    account("account-b", { state: "held", pct: 10, resetIn: 5 * D, ageMin: 90 })], now);
  expect(p).toMatchObject({ left: 90, cap: 100, of: 200, current: 1, excluded: ["account-a"] });
  expect(kinds(p)).toEqual([["account-a", "dated", null, 50], ["account-b", "current", 90, 90]]);
  expect(p.parts[0]).toMatchObject({ age_s: 7200, reset: now + 4 * D });
  expect(p.parts[1].held).toStartWith("Unchanged since 01:00");
  const both = TL.fablePool([account("account-a", { state: "stale", pct: 50, resetIn: 4 * D, ageMin: 120 }),
    account("account-b", { state: "stale", pct: 20, resetIn: 5 * D, ageMin: 130 })], now);
  expect(both).toMatchObject({ left: null, cap: 0, current: 0, excluded: ["account-a", "account-b"] });
});

// B2: two held accounts keep both resets, each beside its held evidence.
test("two held accounts with different resets keep both resets and both held reasons", () => {
  const p = TL.fablePool([account("account-a", { state: "held", pct: 20, resetIn: 4 * D, ageMin: 90 }),
    account("account-b", { state: "held", pct: 30, resetIn: 2 * D, ageMin: 90 })], now);
  expect(p).toMatchObject({ left: 150, cap: 200, current: 2 });
  expect(p.parts.map((x: any) => [x.reset - now, !!x.held])).toEqual([[4 * D, true], [2 * D, true]]);
  expect(p.firstReset).toEqual({ label: "account-b", at: now + 2 * D, complete: true });
});

test("an unknown reset on another account makes the named reset only the earliest known", () => {
  const p = TL.fablePool([account("account-a", { state: "fresh", pct: 20, resetIn: 4 * D }),
    account("account-b", { state: "fresh", pct: 20 })], now);
  expect(p).toMatchObject({ left: 160, cap: 200 });
  expect(p.firstReset).toEqual({ label: "account-a", at: now + 4 * D, complete: false });
});

// B3: a disabled account is not available now, whatever its last reading says.
test("a disabled account is shown as disabled with its last reading, and is not in the total", () => {
  const p = TL.fablePool([account("account-a", { state: "fresh", pct: 20, resetIn: 4 * D }),
    account("account-b", { state: "fresh", pct: 20, resetIn: 3 * D }, "disabled")], now);
  expect(p).toMatchObject({ left: 80, cap: 100, of: 200, current: 1, excluded: ["account-b"] });
  expect(kinds(p)[1]).toEqual(["account-b", "disabled", null, 80]);
});

test("no account read: no total at all", () => {
  const p = TL.fablePool([account("account-a", { state: "none", pct: null }), account("account-b", undefined)], now);
  expect(p).toMatchObject({ left: null, cap: 0, of: 200, current: 0, excluded: ["account-a", "account-b"], firstReset: null });
});
