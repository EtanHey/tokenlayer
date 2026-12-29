// The read cache on a clock that is put back: a copy dated ahead of now has no known age, so it is neither fresh nor 0 old.
import { afterEach, expect, test } from "bun:test";
import { readCache, readHeaders } from "../../src/dashboard/read-cache";

const clock = Date.now;
afterEach(() => { Date.now = clock; });
const H = 3_600_000;

test("a copy from before the clock was put back is read again", async () => {
  let now = clock(), reads = 0;
  Date.now = () => now;
  const cache = readCache(), get = () => cache.get("k", 20_000, false, async () => ++reads);
  await get();
  now += 5_000;
  await get();
  expect(reads).toBe(1); // the control: a young copy is not read again
  now -= H;
  const { at, stale } = await get();
  expect([reads, at, stale]).toEqual([2, now, undefined]);
  await get();
  expect(reads).toBe(2);
});

test("after the clock was put back a failed read is tried again in five seconds, and its copy is not called 0 old", async () => {
  let now = clock(), fail = false, reads = 0;
  Date.now = () => now;
  const cache = readCache(), get = () => cache.get("k", 20_000, false, async () => { reads++; if (fail) throw Error("silent"); return reads; });
  await get();
  fail = true;
  now += 50_000;
  expect((await get()).stale).toBe("refresh-failed");
  now -= H;
  const old = await get();
  expect([reads, old.stale]).toEqual([3, "refresh-failed"]); // the wait of before the jump does not last an hour
  expect(readHeaders(new Headers(), old).get("X-Tokenlayer-Data-Age")).toBeNull();
  now += 4_000;
  await get();
  expect(reads).toBe(3);
  fail = false;
  now += 1_000;
  expect((await get()).stale).toBeUndefined();
  expect(reads).toBe(4);
});
