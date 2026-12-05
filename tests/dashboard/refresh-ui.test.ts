// Refresh usage on the Antigravity card: its words, and which reading wins when a refresh and a page read cross.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(readFileSync("src/dashboard/overview.js", "utf8"), context);
const TL = context.TL;
const AT = Date.parse("2026-12-05T08:00:00.000Z");
const at = (m: number) => new Date(AT + m * 60_000).toISOString();
const result = (o: object) => ({ provider: "antigravity", outcome: "read", joined: null, requested_at: at(30), attempted_at: at(30), read_at: at(30), error: null, ...o });
const words = (r: object | null) => TL.agyRefreshWords(r);

test("each refresh outcome says what agy did and which reading the card shows", () => {
  expect(words(null)).toBeNull();
  expect(words({ state: "running", at: AT })).toEqual({ busy: true, failed: false, words: "agy can take up to 30 s to answer." });
  expect(words({ state: "done", at: AT + 31 * 60_000, result: result({}) }))
    .toEqual({ busy: false, failed: false, words: `Refreshed: agy read ${TL.hm(AT + 30 * 60_000)}` });
  expect(words({ state: "done", at: AT + 31 * 60_000, result: result({ joined: "scheduled" }) }).words)
    .toBe(`Refreshed: agy read ${TL.hm(AT + 30 * 60_000)}, by the scheduled read that was already running`);
  expect(words({ state: "done", at: AT + 31 * 60_000, result: result({ outcome: "failed", error: "timeout", read_at: at(0) }) }))
    .toEqual({ busy: false, failed: true, words: `Refresh at ${TL.hm(AT + 30 * 60_000)} failed: agy did not answer in time. The card still shows the ${TL.hm(AT)} read.` });
  expect(words({ state: "done", at: AT + 31 * 60_000, result: result({ outcome: "busy", error: "busy", attempted_at: at(0), read_at: null }) }).words)
    .toBe(`Refresh at ${TL.hm(AT + 31 * 60_000)} did not run: another agy read was still running. No earlier reading to show.`);
  expect(words({ state: "done", at: AT + 31 * 60_000, result: null }))
    .toEqual({ busy: false, failed: true, words: `Refresh at ${TL.hm(AT + 31 * 60_000)} did not reach agy: the dashboard did not answer. The card shows the earlier reading.` });
});

test("a page read that started before a refresh never puts the older agy reading back", () => {
  const old = { attempted_at: at(0), read_at: at(0) }, fresh = { attempted_at: at(30), read_at: at(30) };
  expect(TL.newerAgy(fresh, old)).toBe(fresh);
  expect(TL.newerAgy(old, fresh)).toBe(fresh);
  expect(TL.newerAgy(null, old)).toBe(old);
  // A response without the file still says so: the card does not keep a reading the server no longer has.
  expect(TL.newerAgy(fresh, null)).toBeNull();
});
