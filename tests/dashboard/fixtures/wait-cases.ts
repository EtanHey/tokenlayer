// Tests that ../wait.test.ts runs in a Bun of its own, because four of them have to fail. No browser: the page is a
// function, and the clock moves only when until() sleeps, so its 10 s pass at once.
import { afterEach } from "bun:test";
import { test, until } from "./wait";

let clock = 0;
const realSleep = Bun.sleep;
performance.now = () => clock;
Bun.sleep = async (ms) => { clock += Number(ms); await realSleep(0); };

const blank = { evaluate: async () => "{}" }, ready = { evaluate: async () => '{"ready":true}' };
const isReady = (m: { ready?: boolean }) => !!m.ready;

/** A test body that stops until finish() is called, then has two waits run out and throws. finish() returns after that. */
function outlivesItsLimit() {
  const goOn = Promise.withResolvers<void>(), ended = Promise.withResolvers<void>();
  return {
    async body() {
      await until({ evaluate: async () => { await goOn.promise; return "{}"; } }, "the late wait", isReady);
      await until(blank, "a late wait begun after the limit", isReady);
      ended.resolve();
      throw new Error("the late fault");
    },
    async finish() { goOn.resolve(); await ended.promise; await new Promise(turn => setTimeout(turn)); }, // the throw lands in between
  };
}
let beforeNextTest: (() => Promise<void>) | undefined;
afterEach(async () => { await beforeNextTest?.(); beforeNextTest = undefined; });

const first = outlivesItsLimit(), second = outlivesItsLimit();
test.skipIf(false)("hits its limit, and its body ends before the next test starts", async () => {
  beforeNextTest = first.finish;
  await first.body();
}, 50);
test.skipIf(false)("hits its limit, and its body ends inside the next test", second.body, 50);
test.skipIf(false)("the innocent next test", async () => {
  await second.finish();
  await until(ready, "a page that is ready", isReady);
});
test.skipIf(false)("passes, but its wait ran out", async () => { await until(blank, "the blank page", isReady); });
test.skipIf(false)("fails by itself after a wait that ran out", async () => {
  await until(blank, "the page before the fault", isReady);
  throw new Error("the test's own fault");
});
