import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pass, type Deps } from "../../src/wake/run";

const minute = 60_000, week = 7 * 24 * 60, start = Date.now();
const iso = (m: number) => new Date(start + m * minute).toISOString();
let dir: string, memory: string, inbox: string, lines: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wake-clock-"));
  memory = join(dir, "wake-clocks.json");
  inbox = join(dir, "inbox.md");
  lines = [];
  writeFileSync(join(dir, "wake.json"), JSON.stringify({ inbox }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const codex = (m: number, reset: unknown = iso(m + week), pct = 0, stale = false) => ({
  vendors: { codex: { observed_at: iso(m), stale, windows: [
    { id: "primary", kind: "session", window: "5h", pct: 0, resets_at: null },
    { id: "secondary", kind: "weekly", window: "7d", pct, resets_at: reset },
  ] } },
});
function look(m: number, usage: unknown = codex(m), overrides: Partial<Deps> = {}) {
  writeFileSync(join(dir, "usage.json"), typeof usage === "string" ? usage : JSON.stringify(usage));
  return pass({
    machine: "m4", dir, now: () => start + m * minute, server: () => "off",
    serving: async () => JSON.stringify({ version: 1, at: iso(m), signIn: { missing: false, since: iso(-60) },
      models: { opus: { serves: true, since: iso(-60) } }, outages: [] }),
    threads: () => [], cuts: () => [], outcome: () => "ended", send: async () => { throw Error("unexpected send"); },
    save: (path, text) => writeFileSync(path, text),
    post: (path, text) => { if (path !== inbox) throw Error("wrong inbox"); lines.push(text); },
    ...overrides,
  });
}
const header = (m: number) => "\n### tokenlayer-wake → @orc — " + iso(m).replace(/\.\d{3}Z$/, "Z") + " reset landed, clock not started: ";
test("one reading and repeated looks at it never tell", async () => {
  await look(0); expect(lines).toEqual([]);
  await look(5, codex(0)); expect(lines).toEqual([]);
  await look(6, codex(3)); expect(lines).toEqual([]);
  await look(7, codex(4));
  expect(lines).toEqual([header(7) + "Codex. One first message: lowest model and effort, one word, no tools.\n"]);
});
test("moving reset tells once, then every two hours with fresh evidence", async () => {
  for (const m of [0, 1, 2, 3, 4, 9, 123]) await look(m);
  expect(lines).toHaveLength(1);
  await look(124); expect(lines).toHaveLength(2);
  await look(244, codex(124)); expect(lines).toHaveLength(2);
  await look(245); expect(lines).toHaveLength(3);
});
for (const offset of [0, -1]) test(`standing reset, week began ${-offset} minutes before the first look`, async () => {
  for (const m of [0, 4, 8]) await look(m, codex(m, iso(week + offset)));
  expect(lines).toEqual([]);
  // The last stationary reading cannot double as the first moving reading.
  await look(12, codex(12, iso(week + offset + 4)));
  expect(lines).toEqual([]);
  await look(week); await look(week + 4); expect(lines).toHaveLength(1);
});
test("a standing reset clears the reminder even when use still rounds to zero", async () => {
  await look(0); await look(4);
  await look(5, codex(5, iso(week + 4)));
  await look(6, codex(6, null)); await look(10, codex(10, null));
  expect(lines).toHaveLength(2);
});
test("small movements on frequent polls must add up to the time between readings", async () => {
  for (const m of [0, 1, 2, 3, 4]) await look(m, codex(m, iso(week + m / 10)));
  expect(lines).toEqual([]);
});
test("a reset must track the reading and stay within ten minutes of a week", async () => {
  await look(0); await look(5, codex(5, iso(week + 1))); expect(lines).toEqual([]);
  await look(10, codex(10, iso(week + 21))); await look(15, codex(15, iso(week + 26)));
  expect(lines).toEqual([]);
  await look(20, codex(20, iso(week + 30))); await look(25, codex(25, iso(week + 35)));
  expect(lines).toHaveLength(1);
});
test("a Claude account alone gives no readable vendor usage or notice", async () => {
  const log: string[] = [];
  for (const m of [0, 4]) await look(m, {
    accounts: [{ label: "A", weekly_observed_at: iso(m), stale: false, weekly_pct: 0, weekly_resets_at: null }],
  }, { log: message => log.push(message) });
  expect(lines).toEqual([]);
  expect(log).toEqual(Array(2).fill("wake: usage.json has no readable usage"));
  expect(existsSync(memory)).toBeFalse();
});
test("no reset, independent Antigravity weekly pools and exact instructions", async () => {
  for (const m of [0, 4]) await look(m, {
    vendors: { cursor: codex(m).vendors.codex, antigravity: { observed_at: iso(m), stale: false,
      windows: ["gemini", "other"].flatMap(id => [
        { id, window: "5h", pct: 80, resets_at: iso(100) },
        { id, window: "7d", pct: 0, resets_at: id === "other" ? null : iso(m + week) },
      ]) } },
  });
  expect(lines.sort()).toEqual([
    "Antigravity, Gemini models. One first message: Gemini Hydrogen, low effort, one word, no tools.",
    "Antigravity, Claude and GPT models. One first message: Claude Sonnet, low effort, one word, no tools.",
  ].map(s => header(4) + s + "\n").sort());
});
test("stale, missing and unreadable readings preserve the first look", async () => {
  await look(0);
  for (const data of [codex(4, null, 50, true), {}, codex(4, "bad"), codex(4, null, -1)]) await look(4, data);
  expect(lines).toEqual([]);
  await look(5); expect(lines).toHaveLength(1);
});
test("use clears the pair and the next week needs two new readings", async () => {
  await look(0); await look(4); await look(5, codex(5, null, 0.1));
  await look(week); expect(lines).toHaveLength(1);
  await look(week + 4); expect(lines).toHaveLength(2);
});
test("failed post leaves memory unchanged for the very next pass", async () => {
  await look(0);
  const before = readFileSync(memory, "utf8");
  const log: string[] = [];
  const result = await look(4, codex(4), { post: () => { throw Error("full"); }, log: message => log.push(message) });
  expect(log).toEqual(["wake: clock notice could not be posted"]);
  expect(result.status.problem).toBeNull();
  expect(result.posted).toEqual([]);
  expect(readFileSync(memory, "utf8")).toBe(before);
  await look(5, codex(4)); expect(lines).toHaveLength(1);
});
test("M1 stays silent and a dry run previews without saving or posting", async () => {
  for (const m of [0, 4]) await look(m, codex(m), { machine: "m1" });
  expect(existsSync(memory)).toBeFalse();
  await look(5);
  expect((await look(9, codex(9), { dryRun: true, save: () => { throw Error("write"); } })).posted).toHaveLength(1);
  expect(lines).toEqual([]);
  await look(9); expect(lines).toHaveLength(1);
});
test("broken or unwritable clock memory leaves status alone, broken wake memory cannot block clocks", async () => {
  writeFileSync(memory, "{");
  expect((await look(0)).status.problem).toBeNull();
  rmSync(memory);
  expect((await look(1, codex(1), { save: (p, t) => { if (p === memory) throw Error("full"); writeFileSync(p, t); } })).status.problem).toBeNull();
  await look(2);
  writeFileSync(join(dir, "wake-memory.json"), "{");
  expect((await look(6)).status.problem).toBe("wake memory unreadable");
  expect(lines).toHaveLength(1);
});
