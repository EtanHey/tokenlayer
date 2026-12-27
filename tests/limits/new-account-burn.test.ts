import { expect, test } from "bun:test";
import { history, limit } from "../../src/limits/history";
import { H } from "../../src/limits/project";

const now = 300 * H;
const read = (ago: number, left: number, reset = 48) =>
  ({ at: now - ago * H, left, reset: now + reset * H });

test("one shared hour gives the same forecast with or without a reading at the join", () => {
  const forecasts = [[], [read(1, 57)]].map(extra => {
    const result = limit("pool", "Pool", [
      { account: "a", rows: [read(24, 80), ...extra, read(0, 56)] },
      { account: "b", rows: [read(1, 80, 72)] },
    ], now, "partition");
    return [result.burn?.basis_h, result.burn?.per_h, result.empty_at];
  });
  expect(forecasts).toEqual([[1, 1, null], [1, 1, null]]);
});

test("one recent hour selects the week with seven shared hours", () => {
  for (const extra of [[read(30, 62)], []]) {
    const burn = history([
      { account: "a", rows: [read(48, 80), ...extra, read(23, 55)] },
      { account: "b", rows: [read(30, 80)] },
    ], now).burn;
    expect(burn.basis_h).toBe(7);
    expect(burn.per_h).toBeCloseTo(1, 9);
  }
});

test("the third account starts the day for both older accounts", () => {
  expect(history([
    { account: "a", rows: [read(36, 80), read(0, 44)] },
    { account: "b", rows: [read(12, 80), read(2, 60), read(0, 56)] },
    { account: "c", rows: [read(6, 80)] },
  ], now).burn).toEqual({ basis_h: 6, per_h: 3 });
});

test("inserting a point on a straight line preserves pooled burn", () => {
  let seed = 218;
  const draw = () => (seed = (Math.imul(seed, 1664525) + 0x3c6ef35f) >>> 0) / 2 ** 32;
  for (let i = 0; i < 400; i++) {
    const span = 2 + Math.floor(draw() * 210);
    const join = 1 + Math.floor(draw() * (span * 60 - 1));
    const slope = (1 + draw() * 70) / span;
    const point = (ago: number) => read(ago, 90 - (span - ago) * slope);
    const burn = (extra: ReturnType<typeof read>[]) => history([
      { account: "a", rows: [point(span), ...extra, point(0)] },
      { account: "b", rows: [read(join / 60, 80)] },
    ], now).burn;
    const original = burn([]);
    const split = burn([point((1 + Math.floor(draw() * (span * 60 - 1))) / 60)]);
    expect(split.basis_h).toBeCloseTo(original.basis_h, 9);
    expect(split.per_h).toBeCloseTo(original.per_h, 9);
    expect(original.per_h).toBeCloseTo(slope, 9);
  }
});
