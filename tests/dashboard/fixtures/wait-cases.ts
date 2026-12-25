// Tests that ../wait.test.ts runs in a Bun of its own, because three of them have to fail. No browser: the page is a
// function, and the clock moves only when until() sleeps, so its 10 s pass at once.
import { test, until } from "./wait";

let clock = 0;
const realSleep = Bun.sleep;
performance.now = () => clock;
Bun.sleep = async (ms) => { clock += Number(ms); await realSleep(0); };

const blank = { evaluate: async () => "{}" }, ready = { evaluate: async () => '{"ready":true}' };
const isReady = (m: { ready?: boolean }) => !!m.ready;
const nextTest = Promise.withResolvers<void>(), lateWaits = Promise.withResolvers<void>();

test.skipIf(false)("hits its time limit while it still waits", async () => {
  await until({ evaluate: async () => { await nextTest.promise; return "{}"; } }, "the late wait", isReady);
  await until(blank, "a wait begun after the time limit", isReady);
  lateWaits.resolve();
}, 50);
test.skipIf(false)("the innocent next test", async () => {
  nextTest.resolve();
  await lateWaits.promise; // both late waits have run out inside this test
  await until(ready, "a page that is ready", isReady);
});
test.skipIf(false)("passes, but its wait ran out", async () => { await until(blank, "the blank page", isReady); });
test.skipIf(false)("fails by itself after a wait that ran out", async () => {
  await until(blank, "the page before the fault", isReady);
  throw new Error("the test's own fault");
});
