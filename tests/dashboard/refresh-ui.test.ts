import { overviewSource } from "../../src/dashboard/overview-source";
// Refresh usage on the Antigravity card: its words, and which reading wins when a refresh and a page read cross.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), context);
const TL = context.TL;
const AT = Date.now();
const at = (m: number) => new Date(AT + m * 60_000).toISOString();
const result = (o: object) => ({ provider: "antigravity", outcome: "read", joined: null, requested_at: at(30), attempted_at: at(30), read_at: at(30), error: null, ...o });
const words = (r: object | null) => TL.agyRefreshWords(r);

test("each refresh outcome says what agy did and which reading the card shows", () => {
  expect(words(null)).toBeNull();
  expect(words({ state: "running", at: AT })).toEqual({ busy: true, failed: false, words: "agy can take up to 30 s to answer." });
  // "Refreshed" needs the card to have taken this refresh's reading (`applied`); its time is the card's.
  expect(words({ state: "done", at: AT + 31 * 60_000, result: result({}), applied: true, shown: AT + 30 * 60_000 }))
    .toEqual({ busy: false, failed: false, words: `Refreshed: agy read ${TL.hm(AT + 30 * 60_000)}` });
  expect(words({ state: "done", at: AT + 31 * 60_000, result: result({ joined: "scheduled" }), applied: true, shown: AT + 30 * 60_000 }).words)
    .toBe(`Refreshed: agy read ${TL.hm(AT + 30 * 60_000)}, by the scheduled read that was already running`);
  expect(words({ state: "done", at: AT + 31 * 60_000, result: result({ outcome: "failed", error: "timeout", read_at: at(0) }), shown: AT }))
    .toEqual({ busy: false, failed: true, words: `Refresh at ${TL.hm(AT + 30 * 60_000)} failed: agy did not answer in time. The card still shows the ${TL.hm(AT)} read.` });
  expect(words({ state: "done", at: AT + 31 * 60_000, result: result({ outcome: "busy", error: "busy", attempted_at: at(0), read_at: null }) }).words)
    .toBe(`Refresh at ${TL.hm(AT + 31 * 60_000)} did not run: another agy read was still running. No earlier reading is displayed.`);
  // No answer: the collector may or may not have run. The card says so and names what it shows.
  expect(words({ state: "done", at: AT + 31 * 60_000, result: null, failure: { lost: true }, shown: AT }))
    .toEqual({ busy: false, failed: true, words: `Refresh at ${TL.hm(AT + 31 * 60_000)}: no answer came back, so whether agy read is not known. The card still shows the ${TL.hm(AT)} read.` });
  expect(words({ state: "done", at: AT + 31 * 60_000, result: null, failure: { status: 503 }, shown: AT }).words)
    .toBe(`Refresh at ${TL.hm(AT + 31 * 60_000)} could not complete on the dashboard (HTTP 503). The card still shows the ${TL.hm(AT)} read.`);
  // agy read, but the card could not load it: never "Refreshed".
  expect(words({ state: "done", at: AT + 31 * 60_000, result: result({}), applied: false, shown: AT }))
    .toEqual({ busy: false, failed: true, words: `agy read at ${TL.hm(AT + 30 * 60_000)}, but the card could not load that reading. The card still shows the ${TL.hm(AT)} read.` });
});

test("a page read that started before a refresh never puts the older agy reading back", () => {
  const old = { attempted_at: at(0), read_at: at(0) }, fresh = { attempted_at: at(30), read_at: at(30) };
  expect(TL.newerAgy(fresh, old)).toBe(fresh);
  expect(TL.newerAgy(old, fresh)).toBe(fresh);
  expect(TL.newerAgy(null, old)).toBe(old);
  // A response without the file still says so: the card does not keep a reading the server no longer has.
  expect(TL.newerAgy(fresh, null)).toBeNull();
});

test("a page read that started before a refresh readback keeps the card's reading, even when it carries none", () => {
  const old = { attempted_at: at(0), read_at: at(0) }, fresh = { attempted_at: at(30), read_at: at(30) };
  // Readback 5 applied `fresh`; page reads 4 (earlier) and 6 (later) answer afterwards.
  expect(TL.keepAgy(fresh, null, 4, 5)).toBe(fresh);
  expect(TL.keepAgy(fresh, old, 4, 5)).toBe(fresh);
  // A later read is the server's current answer: a file that is now gone clears the card.
  expect(TL.keepAgy(fresh, null, 6, 5)).toBeNull();
  expect(TL.keepAgy(old, fresh, 6, 5)).toBe(fresh);
  // Before any refresh, page reads behave as before.
  expect(TL.keepAgy(old, null, 1, 0)).toBeNull();
});
