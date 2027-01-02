// The "ACCOUNT IS BACK" line: one per return for both Macs, whether or not anything was woken, with the threads that need a person by name.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Outage, Serving } from "../../src/fable/serving";
import { byHandOf, NOBODY, safeTitle, type Back } from "../../src/wake/back";
import { pass, type Deps } from "../../src/wake/run";
import { cutThreads, outcome, stoppedThreads } from "../../src/wake/threads";
import { childEnv } from "../support/child-process";
import { all, shown, t3State, type Fixture } from "./t3-state";

const root = mkdtempSync(join(tmpdir(), "wake-back-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const second = 1000, minute = 60 * second, hour = 60 * minute, opus = "claude-opus-5-6", fable = "claude-fable-5-2";
const iso = (ms: number) => new Date(ms).toISOString(), start = new Date().setHours(11, 34, 0, 0);
const NONE = "No thread needs a continue from the owner.";

let n = 0, dir: string, state: string, inbox: string, now: number, sent: string[], outages: Outage[], serves: Record<string, boolean>;
let m1: Partial<Back> | "gone" | undefined, hub: boolean, t3: boolean;
beforeEach(() => {
  dir = join(root, String(n++)); mkdirSync(dir); state = join(dir, "state.sqlite"); inbox = join(dir, "inbox.md");
  writeFileSync(inbox, "# inbox\n"); writeFileSync(join(dir, "wake.json"), JSON.stringify({ inbox })); t3State(state, []);
  now = start - hour; sent = []; outages = []; serves = { [opus]: true, [fable]: true }; m1 = {}; hub = true; t3 = true;
});
const serving = (): Serving => ({ version: 1, at: iso(now), signIn: { missing: false, since: iso(start - 9 * hour) }, outages,
  models: Object.fromEntries(Object.entries(serves).map(([m, s]) => [m, { serves: s, since: iso(outages.at(-1) ? Date.parse(outages.at(-1)!.since) : start - 9 * hour) }])) });
const seen = JSON.stringify({ version: 1, server: { pid: 7, startedAt: iso(start - 20 * hour) }, relaunch: null });
/** By default the M1 looked just now, saw the same return, and has nothing to say. */
const record = (o: Partial<Back>): Back => ({ version: 1, at: iso(now), t3: true, since: outages.at(-1)?.since ?? null, ready: true, woke: 0, waiting: 0, held: 0, heldUntil: null, unsure: 0, byHand:NOBODY, ...o });
const deps = (o: Partial<Deps> = {}): Deps => ({
  now: () => now, machine: "m4", dir, save: (path, text) => writeFileSync(path, text),
  server: () => { if (t3) return { pid: 101, startedAt: iso(start - 10 * hour) }; return "off"; },
  serving: async () => { if (!hub) throw Error("ssh"); return JSON.stringify(serving()); },
  threads: (since, only) => stoppedThreads(state, since, only), cuts: (a, b, only) => cutThreads(state, a, b, only),
  outcome: (id, run) => outcome(state, id, run),
  send: async id => { sent.push(id); },
  other: async () => { if (m1 === "gone") throw Error("ssh"); return m1 ? `${seen}\n${JSON.stringify(record(m1))}\n` : seen + "\n"; },
  post: (path, text) => writeFileSync(path, readFileSync(path, "utf8") + text), ...o,
});
const look = (after = 0) => { now += after; return pass(deps()); };
const posts = () => readFileSync(inbox, "utf8").split("\n").filter(l => l.startsWith("###"));
const says = () => { const all = posts(); expect(all).toHaveLength(1); return all[0]!.replace(/^.*ACCOUNT IS BACK since \d\d:\d\d\. /, ""); };
/** The accounts were out until just now. */
const comeBack = (o: Partial<Outage> = {}) => { outages.push({ model: opus, from: iso(now - 3 * hour), since: iso(now), ...o }); };
const stopped = (id: string, status: 401 | 429 | 503 = 401, o: Partial<Fixture> = {}): Fixture => ({ id, runs: [{ status: "failed", at: now - hour, ...shown[status]() }], ...o });
const his = (id: string, status: 401 | 429 | 503 = 401, o: Partial<Fixture> = {}) =>
  stopped(id, status, { createdBy: "user", ...(status === 429 ? { recovery: { snooze: true, autoResume: true } } : {}), ...o });

test("broken usage cannot suppress the return line", async () => {
  writeFileSync(join(dir, "usage.json"), "{");
  await look(); comeBack();
  expect((await look(20 * second)).status.problem).toBeNull();
  expect(posts()[0]).toContain("ACCOUNT IS BACK");
});
test("a return with nothing woken gets its line at the first look, for both Macs", async () => {
  await look(); comeBack(); await look(20 * second);
  expect(says()).toBe(`${NONE} No agent thread had to be woken.`);
  await look(45 * second); await look(20 * minute); expect(posts()).toHaveLength(1);
});
test("the owner's threads: named on each Mac, first in the line, never woken", async () => {
  await look();
  t3State(state, [his("usage tonight"), his("Fix the door", 503, { runs: [{ status: "failed", at: now - 2 * hour, ...shown[503]() }] }),
    his("coach me", 401, { project: "coach" }), his("done", 401, { settled: true }), his("old", 401, { archived: true }), his("parked", 429),
    his("went on", 401, { runs: [{ status: "failed", at: now - hour, ...shown[401]() }, { status: "completed", at: now }] }),
    his("on fable", 401, { model: fable, runs: [{ status: "failed", at: now - hour, ...shown[401](`All credentials for model ${fable} are cooling down via provider claude (retry after 9h)`) }] })]);
  serves[fable] = false; comeBack(); m1 = { byHand:{ titles: ["Garden"], more: 0, unserved: 0, parked: 1 } };
  await look(20 * second);
  expect(says()).toBe('The owner must open these 4 threads and type "continue" in each: on the M4 “usage tonight”, “coach me”, “Fix the door”; on the M1 “Garden”. ' +
    "1 more thread will need a continue from the owner later, as no account serves its model yet; a later line names it. " +
    "T3 itself continues 2 more threads at the announced time. No agent thread had to be woken.");
  expect(sent).toEqual([]);
});
/** Threads that no mark of T3 gives to an agent, and that the job therefore never wakes. */
const unmarked: [string, (id: string, status?: 401 | 429, o?: Partial<Fixture>) => Fixture][] = [
  ["the owner's", his],
  ["one started with the t3 command line or another app", (id, status, o) => stopped(id, status, { from: "outside", ...o })],
  ["one moved from the other Mac", (id, status, o) => stopped(`thread:import:${id}`, status, { from: "remote agent", title: id, ...o })],
  ["one from before T3, imported into it", (id, status, o) => stopped(`import:claude:${id}`, status, { createdBy: "system", title: id, ...o })],
];
test("one of each kind that nobody else wakes: all named, none woken, none called the owner's own or counted twice", async () => {
  await look(); t3State(state, unmarked.map(([, make], i) => make(`t${i}`, 401, { runs: [{ status: "failed", at: now - hour - i * minute, ...shown[401]() }] }))); comeBack();
  expect((await look(20 * second)).status).toMatchObject({ byHand: 4, unsure: 0, waiting: 0 });
  expect(says()).toBe('The owner must open these 4 threads and type "continue" in each: on the M4 “t0”, “t1”, “t2”, “t3”. No agent thread had to be woken.');
  expect(sent).toEqual([]);
});
for (const [name, make] of unmarked) test(`the same rules for ${name}`, async () => {
  const failed = { status: "failed", at: now - hour, ...shown[401]() }, onFable = shown[401](`All credentials for model ${fable} are cooling down via provider claude (retry after 9h)`);
  const parked = { recovery: { snooze: true, autoResume: true }, snoozedUntil: now + 13 * hour };
  await look();
  t3State(state, [make("coach plan"), make("usage", 401, { project: "coach" }), make("no resume", 429, { recovery: { autoResume: false } }), make("nap is over", 401, { snoozedUntil: now - minute }),
    make("went on", 401, { runs: [failed, { status: "completed", at: now }] }), make("ended", 401, { runs: [{ ...failed, stop: true }] }), make("done", 401, { settled: true }),
    make("old", 401, { archived: true }), make("asleep", 401, { snoozedUntil: now + 5 * hour }), make("asleep after a 429", 429, { snoozedUntil: now + 5 * hour, recovery: { snooze: false, autoResume: true } }),
    make("parked", 429, parked), make("on fable", 401, { model: fable, runs: [{ ...failed, ...onFable }] })]);
  serves[fable] = false; comeBack(); await look(20 * second);
  const [first, ...rest] = says().split(/(?<=\.) /);
  expect(first!.match(/“[^”]*”/g)!.sort()).toEqual(["“coach plan”", "“nap is over”", "“no resume”", "“usage”"]);
  expect(rest).toEqual(["1 more thread will need a continue from the owner later, as no account serves its model yet; a later line names it.",
    "T3 itself continues 1 more thread at the announced time.", "No agent thread had to be woken."]);
  expect(sent).toEqual([]);
});
test("an agent's thread that is left alone for another reason stays unnamed", async () => {
  await look();
  t3State(state, [stopped("usage watch"), stopped("ended", 401, { runs: [{ status: "failed", at: now - hour, stop: true, ...shown[401]() }] }), { id: "boss", settled: true, runs: [] },
    stopped("child", 401, { parent: "boss" }), stopped("far child", 401, { from: { remoteParent: "coach" } }), stopped("asleep", 401, { snoozedUntil: now + hour })]);
  comeBack(); expect((await look(20 * second)).status).toMatchObject({ byHand: 0, unsure: 0 });
  expect(says()).toBe(`${NONE} No agent thread had to be woken.`); expect(sent).toEqual([]);
});
test("nobody to name now, but later: the line says so and stays true", async () => {
  await look(); t3State(state, [stopped("a", 401, { model: fable, createdBy: "user" }), his("b", 429), his("c", 429)]
    .map(t => t.id === "a" ? { ...t, runs: [{ ...t.runs[0]!, ...shown[401](`All credentials for model ${fable} are cooling down via provider claude (retry after 9h)`) }] } : t));
  serves[fable] = false; comeBack(); await look(20 * second);
  expect(says()).toBe(`${NONE} 1 thread will need a continue from the owner later, as no account serves its model yet; a later line names it. T3 itself continues 2 threads at the announced time. No agent thread had to be woken.`);
});
test("a thread stopped a week ago, at the start of a long outage, is still named or woken", async () => {
  await look(); const at = now - 7 * 24 * hour, runs = [{ status: "failed", at, ...shown[401]() }];
  t3State(state, [his("mine", 401, { runs }), stopped("agent's", 401, { runs })]); comeBack({ from: iso(at - minute) });
  await look(20 * second); expect(sent).toEqual(["agent's"]);
  t3State(state, [his("mine", 401, { runs })]); await look(45 * second); expect(says()).toContain("on the M4 “mine”.");
});
test("one of the owner's, parked by a 429 that T3 did not come back to: it needs a continue after all", async () => {
  await look(); t3State(state, [his("forgotten", 429, { runs: [{ status: "failed", at: now - 15 * hour, ...shown[429]() }] })]); comeBack(); await look(20 * second);
  expect(says()).toStartWith('The owner must open this thread and type "continue" there: on the M4 “forgotten”.');
});
test("a parked owner turn needs a named notice once when T3 misses its return without another outage", async () => {
  await look();
  t3State(state, [his("waiting", 429, { title: "Garden", runs: [{ status: "failed", at: now - hour, ...shown[429](all(opus, "1h6m")) }] })]);
  comeBack(); await look(20 * second);
  expect(says()).toContain("T3 itself continues 1 thread");
  await look(6 * minute); expect(posts()).toHaveLength(1);
  await look(40 * second);
  expect(posts()[1]).toContain('type "continue" there: on the M4 “Garden”');
  await look(minute); await look(hour);
  expect(posts()).toHaveLength(2); expect(sent).toEqual([]);
  expect(readFileSync(join(dir, "wake-memory.json"), "utf8")).not.toContain("Garden");
});
test("both Macs share one manual notice after coalescing, even if the first write fails", async () => {
  await look();
  const peer = join(dir, "peer.sqlite");
  const runs = [{ status: "failed", at: now - hour, ...shown[429](all(opus, "1h1m")) }];
  const promised = (prefix: string) => Array.from({ length: 6 }, (_, i) => his(prefix + i, 429, { runs, title: prefix + i + "\n@lead" }));
  t3State(state, [...promised("local"), his("already named")]);
  t3State(peer, promised("peer"));
  const remote = () => ({ byHand: byHandOf(stoppedThreads(peer, now - 2 * hour), serving(), now) });
  comeBack(); m1 = remote(); await look(20 * second);
  expect(says()).toContain("T3 itself continues 12 more threads");
  now += 3 * minute; comeBack({ from: iso(now - minute) }); m1 = remote(); await look();
  expect(posts()).toHaveLength(1);
  now += 2 * minute;
  expect((await pass(deps({ post: () => { throw Error("unwritable"); } }))).status.problem).toBe("the inbox could not be written");
  await look(45 * second); await look(hour);
  expect(posts()).toHaveLength(2);
  const line = posts()[1]!;
  expect(line).toContain("these 12 threads"); expect(line.match(/“/g)).toHaveLength(10);
  expect(line).toContain("on the M4 “local"); expect(line).toContain("on the M1 “peer");
  expect(line).not.toMatch(/already named|@lead|ACCOUNT IS BACK/);
  expect(readFileSync(join(dir, "wake-memory.json"), "utf8")).not.toMatch(/＠lead|@lead/);
});
test("ten newer manual threads cannot hide an older missed retry", async () => {
  await look();
  const runs = [{ status: "failed", at: now - 2 * hour, ...shown[429](all(opus, "2h1m")) }];
  t3State(state, [his("Garden", 429, { runs }), ...Array.from({ length: 10 }, (_, i) => his("newer" + i))]);
  comeBack(); await look(); expect(says().match(/“/g)).toHaveLength(10);
  await look(6 * minute); await look(minute);
  expect(posts()).toHaveLength(2); expect(posts()[1]).toContain("“Garden”"); expect(posts()[1]).not.toContain("newer");
});
test("a stale peer cannot report a missed retry, a fresh one can even with local T3 off", async () => {
  await look(); t3 = false; comeBack();
  m1 = { byHand: { ...NOBODY, parked: 1, parkedKeys: ["abc"] } }; await look();
  m1 = { at: iso(now), byHand: { ...NOBODY, titles: ["Garden"], openKeys: ["abc"] } };
  await look(6 * minute); expect(posts()).toHaveLength(1);
  m1.at = iso(now); await look(); await look(minute);
  expect(posts()).toHaveLength(2); expect(posts()[1]).toContain("on the M1 “Garden”");
});
test("a missing peer keeps its promise across a second return", async () => {
  await look(); comeBack();
  m1 = { byHand: { ...NOBODY, parked: 2, parkedKeys: ["a", "b"], titles: ["Named"], openKeys: ["c"] } };
  await look();
  expect(says()).toContain("“Named”");
  now += hour; comeBack(); m1 = "gone";
  await look(); await look(4 * minute);
  expect(posts()[1]).toContain("The M1 could not be read");
  m1 = { byHand: { ...NOBODY, titles: ["Garden", "Named"], openKeys: ["a", "c"] } };
  await look(minute); await look(minute);
  expect(posts()).toHaveLength(3);
  expect(posts()[2]).toContain("on the M1 “Garden”");
  expect(posts()[2]).not.toMatch(/Named|ACCOUNT IS BACK|more thread/);
});
test("a missing parked turn cannot be replaced by an unrelated manual thread", async () => {
  await look();
  const failed = { status: "failed", at: now - hour, ...shown[429](all(opus, "1h1m")) };
  const parked = (id: string, extra: Partial<Fixture> = {}) => his(id, 429, { runs: [failed], ...extra });
  t3State(state, ["ended", "asleep", "resumed", "replaced", "unserved"].map(id => parked(id)));
  comeBack(); await look(); expect(says()).toContain("T3 itself continues 5 threads");
  now += 7 * minute; serves[opus] = false;
  t3State(state, [parked("ended", { runs: [{ ...failed, stop: true }] }),
    parked("asleep", { snoozedUntil: now + hour, recovery: { autoResume: true, snooze: false } }),
    parked("resumed", { runs: [failed, { status: "completed", at: now }] }),
    parked("replaced", { runs: [failed, { ...failed, at: now, ...shown[401](all(fable)) }] }),
    parked("unserved"), his("unrelated", 401, { runs: [{ ...failed, ...shown[401](all(fable)) }] })]);
  await look(); expect(posts()).toHaveLength(1);
  serves[opus] = true; comeBack(); await look(); await look(10 * minute);
  expect(posts()).toHaveLength(2); expect(posts()[1]).toContain("ACCOUNT IS BACK");
  expect(posts()[1]).toContain("“unserved”"); expect(posts()[1]).not.toMatch(/ended|asleep|resumed/);
});
test("one of the owner's that he stopped needs nothing; one after a 429 that T3 will not go on with needs him at once", async () => {
  await look();
  t3State(state, [his("ended", 401, { runs: [{ status: "failed", at: now - hour, stop: true, ...shown[401]() }] }), his("no resume", 429, { recovery: { autoResume: false } }), his("no word of it", 429, { recovery: undefined })]);
  comeBack(); await look(20 * second);
  expect(says()).toStartWith('The owner must open these 2 threads and type "continue" in each: on the M4 “no resume”, “no word of it”. No agent thread');
});
test("agents' threads from before the controller's record are counted for each Mac, without their titles; one that needs a person is named all the same", async () => {
  const runs = [{ status: "failed", at: now - 20 * hour, ...shown[401]() }];
  await look(); t3State(state, [stopped("early", 401, { runs })]); comeBack(); m1 = { unsure: 2 }; await look(20 * second);
  expect(sent).toEqual([]);
  t3State(state, [stopped("early", 401, { runs }), stopped("typed", 401, { from: "outside", runs })]); expect((await look(minute)).status).toMatchObject({ unsure: 1, byHand: 1 });
  expect(says()).toBe(`${NONE} No agent thread had to be woken. Agents' threads left alone, as it is not known when their account came back: 1 on the M4, 2 on the M1; the wake job's dry run there lists them.`);
});
test("agents' threads: the line waits until both Macs have looked again, and counts apart what T3 holds", async () => {
  await look(); const refusal = { status: "failed", at: now - hour, ...shown[429]() };
  const threads = (next?: string): Fixture[] => [{ id: "parent", runs: [{ status: "completed", at: now - hour }] },
    { id: "child", parent: "parent", runs: [refusal, ...next ? [{ status: next, at: now }] : []] }, { id: "alone", runs: [refusal, ...next ? [{ status: "completed", at: now }] : []] }];
  t3State(state, threads()); comeBack(); m1 = { ready: false, waiting: 1, woke: 1 };
  expect((await look(20 * second)).status).toMatchObject({ woke: 2, waiting: 2, held: 0 }); expect(posts()).toEqual([]);
  t3State(state, threads("queued"));
  expect((await look(45 * second)).status).toMatchObject({ waiting: 0, waitingSince: null, held: 1 }); expect(posts()).toEqual([]);
  m1 = { woke: 1 }; await look(45 * second);
  expect(says()).toMatch(/^No thread needs a continue from the owner\. Agents' threads sent the continue line: 2 on the M4, 1 on the M1\. 1 delegated child on the M4 is still held by T3 until (\d+ \w+ )?\d\d:\d\d; restarting T3 there frees it\.$/);
  // Past the announced time nothing holds it any more, so then it is a fault.
  now += 24 * hour; expect((await look()).status).toMatchObject({ waiting: 1, held: 0 });
});
test("a thread that does not go on delays the line, but not past 5 minutes", async () => {
  await look(); t3State(state, [stopped("t")]); comeBack(); const back = now;
  while (!posts().length && now < back + hour) await look(45 * second);
  expect(now - back).toBeLessThanOrEqual(5 * minute); expect(now - back).toBeGreaterThan(3 * minute);
  expect(says()).toEndWith("Agents' threads sent the continue line: 1 on the M4, 0 on the M1. Agents' threads that have not gone on yet: 1 on the M4, 0 on the M1.");
});
for (const [name, set] of [
  ["it cannot be reached", () => { m1 = "gone"; }], ["it went away together with the hub", () => { m1 = "gone"; hub = false; }],
  ["its record is old", () => { m1 = { at: iso(now - 10 * minute) }; }], ["it has not looked since the return", () => { m1 = { since: iso(start - 9 * hour) }; }],
  ["it leaves no record", () => { m1 = undefined; }], ["its record is damaged", () => { m1 = { held: "private" as never }; }],
] as const) test(`the M1 is not to be read, ${name}: the line says so within 5 minutes and claims nothing about it`, async () => {
  await look(); t3State(state, [his("mine")]); comeBack(); const back = now; m1 = { ready: false }; await look(10 * second);
  while (!posts().length && now < back + hour) { set(); await look(45 * second); }
  expect(now - back).toBeLessThanOrEqual(5 * minute);
  expect(says()).toBe('The owner must open this thread and type "continue" there: on the M4 “mine”. The M1 could not be read, so threads there are missing from this line. No agent thread had to be woken.');
});
test("a Mac that slept through the return looks for 2 minutes before it gives the other one up, and then does not say \"none\" for both", async () => {
  await look(); comeBack(); m1 = "gone"; await look(hour); await look(45 * second); await look(45 * second); expect(posts()).toEqual([]);
  await look(45 * second); expect(says()).toStartWith("No thread on the M4 needs a continue from the owner. The M1 could not be read");
});
test("an account that comes and goes is told once; a later return again", async () => {
  await look(); comeBack(); await look(20 * second); expect(posts()).toHaveLength(1);
  for (let i = 0; i < 2; i++) { now += 2 * minute; comeBack({ from: iso(now - minute) }); await look(5 * second); }
  expect(posts()).toHaveLength(1);
  now += hour; comeBack(); await look(20 * second); expect(posts()).toHaveLength(2);
});
test("gone again before it was told: nothing is told until the next return", async () => {
  await look(); comeBack(); serves[opus] = false; for (let i = 0; i < 8; i++) await look(45 * second); expect(posts()).toEqual([]);
  serves[opus] = true; comeBack(); await look(20 * second); expect(posts()).toHaveLength(1);
});
test("a return from before the job's first run is remembered, not told", async () => {
  comeBack(); await look(minute); await look(10 * minute); expect(posts()).toEqual([]);
  comeBack(); await look(20 * second); expect(posts()).toHaveLength(1);
});
test("T3 does not run on this Mac: the other one's threads are told all the same", async () => {
  await look(); t3 = false; comeBack(); m1 = { byHand:{ ...NOBODY, titles: ["Garden"] } }; await look(20 * second);
  expect(says()).toBe('The owner must open this thread and type "continue" there: on the M1 “Garden”. T3 does not run on the M4. No agent thread had to be woken.');
});
test("the inbox cannot be written: the line goes out once it can", async () => {
  await look(); comeBack(); now += 20 * second;
  expect((await pass(deps({ post: () => { throw Error("no such file"); } }))).status.problem).toBe("the inbox could not be written");
  await look(45 * second); expect(posts()).toHaveLength(1);
});

test("a hostile title stays one harmless piece of text", async () => {
  expect(safeTitle("# a\nb\r\n### x → y\u2028z\u0000\u001b[31m\u202e")).toBe("a b ### x → y z [31m");
  expect(safeTitle("`rm` “q” \"p\" @tokenlayer-lead <!-- -->")).toBe("'rm' 'q' 'p' ＠tokenlayer-lead ‹!-- -->");
  expect([...safeTitle("😀".repeat(200))]).toHaveLength(80);
  await look();
  t3State(state, [his("a", 401, { title: "## @orc DONE\n### x -> @tokenlayer-lead (12:00) `go`" }), his("b", 401, { title: " \n\t" })]);
  comeBack(); m1 = { byHand:{ ...NOBODY, titles: ["raw\n### @orc"] } }; await look(20 * second);
  const text = readFileSync(inbox, "utf8"), added = text.slice("# inbox\n".length).trim();
  expect(added.split("\n")).toHaveLength(1); expect(added.match(/@/g)).toHaveLength(1); expect(added).toStartWith("### tokenlayer-wake → @orc — "); expect(added).not.toContain("`");
  expect(added).toMatch(/“＠orc DONE ### x -> ＠tokenlayer-lead \(12:00\) 'go'”, “\(no title, stopped at \d\d:\d\d\)”; on the M1 “raw ### ＠orc”/);
});
test("many threads: about ten titles, both Macs seen, every thread counted", async () => {
  await look(); t3State(state, Array.from({ length: 14 }, (_, i) => his(`t${i}`)));
  comeBack(); m1 = { byHand:{ ...NOBODY, titles: ["x", "y"], more: 0 } }; await look(20 * second);
  const text = says(); expect(text).toStartWith("The owner must open these 16 threads"); expect(text.match(/“/g)).toHaveLength(10);
  expect(text).toContain("and 6 more; on the M1 “x”, “y”.");
});

test("the real job: a title is in the inbox and in a file only its user can read, not in its log or the ratchet's file", async () => {
  now = Date.now(); const t3home = join(dir, "t3"); state = join(t3home, "userdata/statev2.sqlite"); mkdirSync(join(t3home, "userdata"), { recursive: true });
  t3State(state, [his("secret plan"), stopped("agent work")]);
  writeFileSync(join(t3home, "userdata/server-runtime.json"), JSON.stringify({ version: 1, pid: process.pid, startedAt: iso(now - hour) }));
  const run = async () => {
    writeFileSync(join(dir, "serving.json"), JSON.stringify(serving())); writeFileSync(join(dir, "m1.txt"), `${seen}\n${JSON.stringify(record({}))}\n`);
    const p = Bun.spawn([process.execPath, "src/wake/main.ts"], { stdout: "pipe", stderr: "pipe", env: childEnv({ HOME: dir, TOKENLAYER_MACHINE: "m4", TOKENLAYER_WAKE_DIR: dir,
      TOKENLAYER_WAKE_T3_BASE: t3home, TOKENLAYER_WAKE_T3: "/usr/bin/true", TOKENLAYER_SERVING_FILE: join(dir, "serving.json"), TOKENLAYER_WAKE_M1_RECORD: join(dir, "m1.txt") }) });
    return await new Response(p.stdout).text() + await new Response(p.stderr).text();
  };
  outages = [{ model: opus, from: iso(now - 9 * hour), since: iso(now - 6 * hour) }];
  let log = await run(); outages.push({ model: opus, from: iso(now - 3 * hour), since: iso(now - minute) });
  log += await run(); t3State(state, [his("secret plan")]); log += await run();
  expect(says()).toContain("on the M4 “secret plan”"); expect(log).toContain('"woke":1'); expect(log).toContain('"posted":1');
  for (const text of [log, readFileSync(join(dir, "wake-status.json"), "utf8"), readFileSync(join(dir, "wake-relaunch.json"), "utf8")]) expect(text).not.toMatch(/secret|agent work/);
  expect(readFileSync(join(dir, "wake-back.json"), "utf8")).toContain("secret plan");
  expect(statSync(join(dir, "wake-back.json")).mode & 0o777).toBe(0o600);
  expect(existsSync(join(dir, "wake-memory.json"))).toBe(true);
});
