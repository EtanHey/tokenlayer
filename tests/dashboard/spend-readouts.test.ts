import { overviewSource } from "../../src/dashboard/overview-source";
// #304 review R1-2 and R1-4, on the page script itself (overview.js in a bare VM, as the browser runs it): a share
// says 100% only for the whole, and a part keyed by any model id (Object.prototype names too) keeps its own count.
import { expect, test } from "bun:test";
import vm from "node:vm";

const context = vm.createContext({ Intl, Date, Map, Set });
vm.runInContext(overviewSource(await Bun.file(import.meta.dir + "/../../src/dashboard/overview.js").text()), context);
const TL = (context as any).TL;
const pct = (count: number, whole: number) => TL.shareWords(count, whole, "the bar").replace(/^[\d,]+ tokens, | of the bar$/g, "");

test("a share says 100% only when it is the whole, and never rounds up to it", () => {
  expect(pct(10_000, 10_000)).toBe("100%");
  for (const count of [9_950, 9_951, 9_990, 9_994, 9_995, 9_999, 9_999.6]) expect(pct(count, 10_000)).not.toBe("100%");
  expect(pct(9_950, 10_000)).toBe("99.5%");
  expect(pct(9_990, 10_000)).toBe("99.9%");
  expect(pct(9_999, 10_000)).toBe("over 99.9%");
  expect(pct(1_234_567, 1_234_568)).toBe("over 99.9%");
  expect(pct(9_940, 10_000)).toBe("99%"); // whole percents below the edge stay as they were
  expect(pct(5_000, 10_000)).toBe("50%");
  expect(pct(500, 10_000)).toBe("5.0%");
  expect(pct(5, 10_000)).toBe("under 0.1%");
  expect(pct(0, 10_000)).toBe("0%");
  expect(pct(0, 0)).toBe("0%");
});

test("a split keyed by Object.prototype names reads its own counts, and only those", () => {
  const order = ["__proto__", "constructor", "toString", "valueOf", "gpt-5.4"].map((key) => ({ key, name: key }));
  const split = JSON.parse('{"__proto__": 100, "constructor": 200, "gpt-5.4": 300}');
  expect(TL.splitParts(split, order).map((p: any) => [p.key, p.count])).toEqual([["__proto__", 100], ["constructor", 200], ["gpt-5.4", 300]]);
});
