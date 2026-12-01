import { expect, test } from "bun:test";
import { capTitle, TITLE_CAP } from "../../src/lib/thread-titles";

test("a title cut at the cap never ends in half an emoji, and stays within the cap the M1 checks (R-253 nit)", () => {
  const long = "a".repeat(TITLE_CAP - 1) + "🙂 more";
  const cut = capTitle(long);
  expect(cut.length).toBeLessThanOrEqual(TITLE_CAP);
  expect(/[\uD800-\uDBFF]$/.test(cut)).toBe(false);
  expect(cut).toBe("a".repeat(TITLE_CAP - 1));
  expect(capTitle("  short\u0007 title ")).toBe("short title");
});
