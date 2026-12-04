import { expect, test } from "bun:test";
import { heldAt } from "../../src/dashboard/server";

const at = Math.floor(Date.now() / 3_600_000) * 3_600_000;
const rows = [{ at: at - 3_600_000, pct: 20, reset: at + 9e7, available: at - 3_600_000 }, { at, pct: 31, reset: at + 9e7, available: at }];
const m = (o: object) => ({ state: "held", observed_at: new Date(at).toISOString(), pct: 31, ...o });

test("held proof carries over only to the history that ends on the proven reading", () => {
  expect(heldAt(m({}), rows)).toBe(true);
  expect(heldAt(m({ state: "stale" }), rows)).toBe(false);
  // The hub saw a newer reading than the history holds: the proof is about a different value.
  expect(heldAt(m({ observed_at: new Date(at + 5 * 60_000).toISOString(), pct: 33 }), rows)).toBe(false);
  expect(heldAt(m({ pct: 30 }), rows)).toBe(false);
  expect(heldAt(m({}), [])).toBe(false);
});
