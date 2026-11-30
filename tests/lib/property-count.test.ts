import { expect, test } from "bun:test";
import { trials, propertyCount } from "../support/ship-rewrites";

test("property trials default to 40 and accept the full 300-trial setting", () => {
  expect(propertyCount({})).toBe(40);
  expect(propertyCount({ TOKENLAYER_PROPERTY_N: "300" })).toBe(300);
});
for (const value of ["0", "-1", "", "1.5", "NaN"]) test(`invalid property count fails closed: ${value}`, () => {
  expect(() => propertyCount({ TOKENLAYER_PROPERTY_N: value })).toThrow("positive integer");
});

// Real per-trial files must be gone before a lane reuses its slot and before the
// suite hook. A failing lane still cleans up while the other lanes drain.
test("property lanes remove each trial's files before reusing a slot, including failures", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "property-cleanup-"));
  const active = new Set<number>();
  let peak = 0;
  try {
    await expect(trials(12, 1, async i => {
      active.add(i);
      peak = Math.max(peak, active.size);
      expect(active.size).toBeLessThanOrEqual(4);
      mkdirSync(join(root, String(i)));
      writeFileSync(join(root, String(i), "checkpoint"), "owned fixture");
      await Promise.resolve();
      if (i === 0) throw Error("trial failed");
    }, i => {
      rmSync(join(root, String(i)), { recursive: true, force: true });
      active.delete(i);
    })).rejects.toThrow("trial failed");
    expect(peak).toBe(4);
    expect(active.size).toBe(0);
    for (let i = 0; i < 12; i++) expect(existsSync(join(root, String(i)))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
