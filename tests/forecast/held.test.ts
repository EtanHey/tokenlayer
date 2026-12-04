import { expect, test } from "bun:test";
import { heldAt } from "../../src/dashboard/server";

const at = Math.floor(Date.now() / 3_600_000) * 3_600_000;
const rows = [{ at: at - 3_600_000, pct: 20, reset: at + 9e7, available: at - 3_600_000 }, { at, pct: 31, reset: at + 9e7, available: at }];
const m = (o: object) => ({ state: "held", observed_at: new Date(at).toISOString(), pct: 31, reset_at: new Date(at + 9e7).toISOString(), ...o });

test("held proof carries over only to the history that ends on the proven reading", () => {
  expect(heldAt(m({}), rows)).toBe(true);
  expect(heldAt(m({ state: "stale" }), rows)).toBe(false);
  // The hub saw a newer reading than the history holds: the proof is about a different value.
  expect(heldAt(m({ observed_at: new Date(at + 5 * 60_000).toISOString(), pct: 33 }), rows)).toBe(false);
  expect(heldAt(m({ pct: 30 }), rows)).toBe(false);
  expect(heldAt(m({}), [])).toBe(false);
});

// #300 review F1: the held proof must be about the same reset as the history it authorizes.
test("held proof needs the hub's reset to match the history's; unknown or different resets abstain", () => {
  const iso = (t: number) => new Date(t).toISOString();
  expect(heldAt(m({ reset_at: iso(at + 9e7) }), rows)).toBe(true);
  expect(heldAt(m({ reset_at: iso(at + 9e7 + 1000) }), rows)).toBe(true); // header seconds jitter
  expect(heldAt(m({ reset_at: iso(at + 3_600_000) }), rows)).toBe(false);
  expect(heldAt(m({ reset_at: null }), rows)).toBe(false);
  expect(heldAt(m({ reset_at: iso(at + 9e7) }), rows.map(r => ({ ...r, reset: null })))).toBe(false);
});
