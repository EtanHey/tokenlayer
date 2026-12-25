// How a render test waits for its page: test() and serve() replace Bun's own, until() reads the page.
import { test as bunTest } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";

// The waits that ran out, kept per test. The body of a test that hit its time limit goes on running beside the next test,
// so a shared list would charge its late wait to that innocent one. Here it lands in a list nobody reads any more.
const ranOut = new AsyncLocalStorage<string[]>();
/** Bun's test.skipIf, and a wait that runs out fails the test even if its assertions pass: it costs 10 s of every run,
 * and the check after it may prove nothing. The phone-width "Pace over" check compared two hidden boxes (0 with 0)
 * from #309 until Dec 25.
 * The time limit is kept here and not by Bun: Bun 1.4 (CI) reports a fault that comes after its own limit as an
 * "Unhandled error between tests", Bun 1.5 does not. The race below has already taken any late fault of the body. */
export const test = {
  skipIf: (skip: boolean) => (name: string, body: () => void | Promise<void>, limit = 5000) => // 5 s is Bun's default
    bunTest.skipIf(skip)(name, async () => {
      const waits: string[] = [], over = Promise.withResolvers<never>();
      const timer = setTimeout(() => over.reject(new Error(`this test did not end within its ${limit} ms`)), limit);
      let fault: unknown;
      try { await Promise.race([ranOut.run(waits, async () => body()), over.promise]); }
      catch (error) { if (!waits.length) throw error; fault = error; }
      finally { clearTimeout(timer); }
      if (waits.length) throw new Error(`the page never reached the state this test waited for:\n${waits.join("\n")}`, { cause: fault });
    }, limit + 30_000), // far enough away that Bun's own limit never comes first
};

// Every fixture server goes through serve(), so until() can tell a page that is done from one a reply will still change.
// Counted here and not with CDP's Network events, which send about six times as many messages over the one socket.
let unanswered = 0, answeredAt = 0;
const quiet = () => unanswered === 0 && performance.now() - answeredAt >= 10; // 10 ms for the page to draw the last reply
export function serve(fetch: (r: Request) => Response | Promise<Response>) {
  return Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(r) {
    unanswered++;
    try { return await fetch(r); }
    finally { unanswered--; answeredAt = performance.now(); }
  } });
}

// The CDP errors a read gets while its document is being replaced, and nothing else.
const NAVIGATING = /CDP Runtime\.evaluate failed: (Execution context was destroyed|Cannot find default execution context|Inspected target navigated or closed|Cannot find context with specified id)/;
/** Run a step that is meant to leave the page, such as a click on a link or history.back(). The page can go before Chrome
 * has answered that very step; the until() after it says whether the new page came. Every other error fails the test
 * here: a missing element, and also "no execution context", because then the step never ran. */
export async function leavePage(b: { evaluate(expression: string): Promise<any> }, step: string) {
  try { await b.evaluate(step); }
  catch (error) { if (!/CDP Runtime\.evaluate failed: (Execution context was destroyed|Inspected target navigated or closed)/.test(String(error))) throw error; }
}
const SETTLE_MS = 100, GIVE_UP_MS = 10_000;
/** Read the page until ok, and return that reading once the page is done: no request out and two equal readings in a
 * row, or SETTLE_MS after the first good one. A page that never gets there is read for GIVE_UP_MS; the last reading
 * goes back to the test, whose own assertions name what is wrong, and test() fails one that passed anyway. */
export async function until(b: { evaluate(expression: string): Promise<any> }, expression: string, ok: (m: any) => boolean) {
  const start = performance.now();
  let last = "", good: number | undefined;
  for (let round = 1; ; round++) {
    let text = "{}";
    // A click that navigates tears the old document down mid-evaluate; that read just counts as "not yet".
    // Any other failure (a CDP error of another kind, the page throwing) is a real fault and fails the test.
    try { text = (await b.evaluate(expression)) ?? "{}"; }
    catch (error) { if (!NAVIGATING.test(String(error))) throw error; }
    const m = JSON.parse(text), at = performance.now();
    if (ok(m)) {
      good ??= at;
      if ((text === last && quiet()) || at - good >= SETTLE_MS) return m;
    } else good = undefined;
    // At least 100 readings, however slow the machine is.
    if (round >= 100 && at - start >= GIVE_UP_MS) { ranOut.getStore()!.push(`${ok} on ${expression.slice(0, 300)}`); return m; }
    last = text;
    await Bun.sleep(Math.min(50, 5 + (at - start) / 20)); // most pages are ready in 30 ms; a long wait reads less often
  }
}
