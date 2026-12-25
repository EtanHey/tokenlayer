import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Serving } from "../../src/fable/serving";
import { readServer, WAIT_MS } from "../../src/wake/relaunch";
import { describe, MESSAGE, pass, type Deps } from "../../src/wake/run";
import { cutThreads, stoppedThreads } from "../../src/wake/threads";
import { cut, shown, t3State, type Fixture } from "./t3-state";

const root = mkdtempSync(join(tmpdir(), "wake-run-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const minute = 60_000, hour = 60 * minute, opus = "claude-opus-5-6", iso = (ms: number) => new Date(ms).toISOString();
const start = Date.parse("2026-12-25T09:34:00Z");

let n = 0, dir: string, state: string, server: string, inbox: string, now: number, sent: string[], alive: number[], serves: boolean, servingText: string | undefined;
beforeEach(() => {
  dir = join(root, String(n++)); mkdirSync(dir);
  state = join(dir, "state.sqlite"); server = join(dir, "server-runtime.json"); inbox = join(dir, "inbox.md");
  writeFileSync(inbox, "# inbox\n"); writeFileSync(join(dir, "wake.json"), JSON.stringify({ inbox }));
  now = start - hour; sent = []; alive = [101]; serves = true; servingText = undefined;
  t3State(state, []); runs(101, start - 10 * hour);
});
const runs = (pid: number, startedAt: number) => writeFileSync(server, JSON.stringify({ version: 1, pid, startedAt: iso(startedAt), origin: "private", token: "private" }));
const serving = (): Serving => ({ version: 1, at: iso(now), signIn: { missing: false, since: iso(start - 9 * hour) },
  models: { [opus]: { serves, since: iso(start - 9 * hour) } }, outages: [] });
const deps = (o: Partial<Deps> = {}): Deps => ({
  now: () => now, machine: "m4", dir, save: (path, text) => writeFileSync(path, text),
  server: () => readServer(server, state, now, pid => alive.includes(pid)),
  serving: async () => servingText ?? JSON.stringify(serving()),
  threads: (since, only) => stoppedThreads(state, since, only), cuts: (a, b, only) => cutThreads(state, a, b, only),
  send: async (id, message) => { expect(message).toBe(MESSAGE); sent.push(id); },
  other: async () => JSON.stringify({ version: 1, server: { pid: 7, startedAt: iso(start - 20 * hour) }, relaunch: null }),
  post: (path, text) => writeFileSync(path, readFileSync(path, "utf8") + text), ...o,
});
const posts = () => readFileSync(inbox, "utf8").split("\n").filter(l => l.startsWith("###"));
const json = (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8"));
/** T3 seen before, then started anew at `start` with these threads; the next pass is 30 s later. */
async function relaunched(threads: Fixture[], o: Partial<Deps> = {}) {
  await pass(deps(o)); expect(posts()).toEqual([]);
  t3State(state, threads); runs(202, start); alive = [202]; now = start + 30_000;
  return pass(deps(o));
}
const reasons = (r: Awaited<ReturnType<typeof pass>>) => Object.fromEntries(r.cuts.map(v => [v.thread.id, v.reason]));

test("relaunch: told once, with what became of the cut turns; T3 gets its time before anything is sent", async () => {
  const threads: Fixture[] = [
    { id: "by-t3", runs: [cut(start - 5000), { status: "completed", at: start + 9000, continues: 1 }] },
    { id: "left-cut", runs: [cut(start - 5000)] },
    { id: "killed", runs: [cut(start + 1000, "Server restarted")] },
    { id: "stopped-before", runs: [{ status: "interrupted", at: start - 9000, stop: true }] },
    { id: "stopped-during", runs: [{ ...cut(start - 5000), stop: true }] },
    { id: "mine", createdBy: "user", runs: [cut(start - 5000)] },
  ];
  const first = await relaunched(threads);
  expect(sent).toEqual([]);
  expect(posts()).toHaveLength(1);
  expect(posts()[0]).toMatch(/T3 RELAUNCHED on M4 at \d\d:\d\d\. Any hold on new delegated children is gone\. 5 turns cut: 1 continued, 2 to be continued from \d\d:\d\d on if T3 has not and an account serves, 2 left out \(1: somebody stopped it; 1: the owner's own thread\)\.$/);
  expect(first.cuts.map(v => v.thread.id)).not.toContain("stopped-before");
  now = start + WAIT_MS - 1000; await pass(deps()); expect(sent).toEqual([]);
  now = start + WAIT_MS + 1000; expect((await pass(deps())).status.woke).toBe(2);
  expect(sent.sort()).toEqual(["killed", "left-cut"]);
  now += minute; const last = await pass(deps());
  expect(sent).toHaveLength(2); expect(posts()).toHaveLength(1);
  expect(json("wake-relaunch.json").relaunch).toMatchObject({ cut: 5, continued: 3, due: 0, left: 2 });
  expect(last.status.problem).toBeNull();
  // Counts and times only: the other Mac and the ratchet read these.
  for (const file of ["wake-relaunch.json", "wake-status.json"]) expect(readFileSync(join(dir, file), "utf8")).not.toMatch(/left-cut|by-t3|private/);
});
test("a restart of the server alone counts the same", async () => {
  await pass(deps()); runs(101, start); now = start + 1000; await pass(deps());
  expect(posts()).toHaveLength(1); expect(posts()[0]).toEndWith("No turn was cut.");
});
test("the first look ever only remembers, also for the other Mac", async () => {
  const other = async () => JSON.stringify({ version: 1, server: { pid: 7, startedAt: iso(start) }, relaunch: { at: iso(start), previous: iso(start - hour), cut: 1, continued: 1, due: 0, left: 0, why: {} } });
  await pass(deps({ other })); expect(posts()).toEqual([]);
  await pass(deps({ other })); expect(posts()).toEqual([]);
});
test("the same server seen again, no server, a killed server's file: nothing is told", async () => {
  await pass(deps()); await pass(deps());
  rmSync(server); rmSync(state + "-wal", { force: true });
  const off = await pass(deps()); expect(off.status).toMatchObject({ t3: false, problem: null });
  runs(101, start - 10 * hour); alive = []; expect((await pass(deps())).status.t3).toBe(false);
  alive = [101]; await pass(deps());
  expect(posts()).toEqual([]);
});
test("a server file that is missing while T3 writes, half-written or nonsense: a problem, no post, and the next look still finds the relaunch", async () => {
  await pass(deps());
  for (const text of ['{"pid": 20', "[]", '{"pid":"202","startedAt":"x"}', '{"pid":202}']) {
    writeFileSync(server, text); expect((await pass(deps())).status.problem).toBe("T3 server file unreadable");
  }
  rmSync(server); writeFileSync(state + "-wal", ""); now = Date.now();
  expect((await pass(deps())).status.problem).toBe("T3 server file missing");
  expect(posts()).toEqual([]);
  runs(202, start); alive = [202]; now = start + 1000; await pass(deps());
  expect(posts()).toHaveLength(1);
});
test("the M4 tells about the M1 too, once per relaunch", async () => {
  const at = (ms: number) => async () => JSON.stringify({ version: 1, server: { pid: 7, startedAt: iso(ms) }, relaunch: { at: iso(ms), previous: iso(ms - hour), cut: 2, continued: 2, due: 0, left: 0, why: {} } });
  await pass(deps()); await pass(deps({ other: at(start) })); await pass(deps({ other: at(start) }));
  expect(posts()).toHaveLength(1); expect(posts()[0]).toContain("RELAUNCHED on M1");
  await pass(deps({ other: at(start + hour) })); expect(posts()).toHaveLength(2);
  const lost = await pass(deps({ other: async () => { throw Error("ssh said something private"); } }));
  expect(lost.status.problem).toBe("relaunch record of the M1 unreadable"); expect(posts()).toHaveLength(2);
});
test("the M1 itself posts nothing: it leaves its record for the M4", async () => {
  await relaunched([], { machine: "m1", other: undefined });
  expect(posts()).toEqual([]); expect(json("wake-relaunch.json").relaunch.at).toBe(iso(start));
});
test("an inbox that cannot be written is a problem, and the line goes out once it can", async () => {
  const no = () => { throw Error("no such file"); };
  expect((await relaunched([], { post: no })).status.problem).toBe("the inbox could not be written");
  await pass(deps()); expect(posts()).toHaveLength(1);
  writeFileSync(join(dir, "wake.json"), "{}"); expect((await pass(deps())).status.problem).toBe("the inbox is not named in wake.json");
});

test("after a relaunch, left alone: every kind that is not plainly the relaunch's own cut", async () => {
  const c = cut(start - 5000), parent = { id: "parent", runs: [{ status: "completed", at: start - hour, stop: true }] };
  await relaunched([parent,
    { id: "child-of-stopped", parent: "parent", runs: [c] },
    { id: "settled", settled: true, runs: [c] }, { id: "archived", archived: true, runs: [c] },
    { id: "coach", title: "coach: today", runs: [c] }, { id: "system", createdBy: "system", runs: [c] },
    { id: "snoozed", snoozedUntil: start + 9 * hour, runs: [c] },
    { id: "went-on", runs: [c, { status: "running", at: 0 }] },
    { id: "over", runs: [{ ...c, turn: "completed" }] }, { id: "asked", runs: [{ ...c, asked: true }] },
    { id: "twice", runs: [cut(start - 2 * hour), { ...c, continues: 1 }] },
    { id: "older", runs: [cut(start - 11 * hour)] },
  ]);
  now = start + WAIT_MS + 1000;
  expect(reasons(await pass(deps()))).toEqual({
    "child-of-stopped": "somebody stopped it", settled: "settled", archived: "archived", coach: "on the exclude list", system: "not made by an agent",
    snoozed: "snoozed", "went-on": "running again, or has gone on since", over: "its turn was finished", asked: "it was waiting for a person's answer",
    twice: "cut again soon after it was continued",
  });
  expect(sent).toEqual([]);
});
test("cut again right after this job continued it: left for a person", async () => {
  await relaunched([{ id: "t", runs: [cut(start - 5000)] }]);
  now = start + WAIT_MS + 1000; await pass(deps()); expect(sent).toEqual(["t"]);
  const again = start + 20 * minute;
  t3State(state, [{ id: "t", runs: [cut(start - 5000), cut(again - 1000)] }]); runs(303, again); alive = [303]; now = again + WAIT_MS + 1000;
  expect(reasons(await pass(deps()))).toEqual({ t: "cut again soon after it was continued" }); expect(sent).toHaveLength(1);
});
test("a parked thread: a relaunch changes nothing while its limit stands; it goes on when an account serves", async () => {
  const parked: Fixture = { id: "parked", runs: [{ status: "failed", at: start - hour, ...shown[429]() }] }, stuck: Fixture = { id: "cut", runs: [cut(start - 5000)] };
  serves = false; await relaunched([parked, stuck]);
  now = start + WAIT_MS + 1000; const still = await pass(deps());
  expect(sent).toEqual([]); expect(reasons(still)).toEqual({ cut: "no account serves this model yet" }); expect(still.verdicts[0]!.reason).toBe("no account serves this model yet");
  serves = true; now += minute; await pass(deps()); expect(sent.sort()).toEqual(["cut", "parked"]);
});
test("another vendor's cut thread does not wait for the hub; a Claude one does when nobody knows who serves", async () => {
  await relaunched([{ id: "codex", model: "gpt-6", runs: [cut(start - 5000)] }, { id: "claude", runs: [cut(start - 5000)] }]);
  servingText = "{"; now = start + WAIT_MS + 1000; const r = await pass(deps());
  expect(sent).toEqual(["codex"]); expect(r.status.problem).toBe("which models are served: unreadable");
});

const parked = (id: string): Fixture => ({ id, runs: [{ status: "failed", at: now - hour, ...shown[401]() }] });
test("a dry run prints every candidate and sends, posts and writes nothing", async () => {
  await pass(deps());
  t3State(state, [parked("asleep"), { ...parked("mine"), createdBy: "user" }, { id: "cut", runs: [cut(start - 5000)] }]);
  runs(202, start); alive = [202]; now = start + WAIT_MS + 1000;
  const files = ["wake-memory.json", "wake-status.json", "wake-relaunch.json"], before = files.map(f => readFileSync(join(dir, f), "utf8"));
  const text = describe(await pass(deps({ dryRun: true }))).join("\n");
  expect(text).toMatch(/^POST .*RELAUNCHED on M4/m);
  expect(text).toMatch(/^WAKE .*cut /m); expect(text).toMatch(/^WAKE .*asleep/m); expect(text).toMatch(/^leave .*mine .*the owner's own thread$/m);
  expect(text).toContain("2 to wake, 1 left alone, 1 of the owner's own threads stopped");
  expect(sent).toEqual([]); expect(posts()).toEqual([]);
  expect(files.map(f => readFileSync(join(dir, f), "utf8"))).toEqual(before);
});
test("a wake is remembered before it is sent, so a lost answer never becomes a second message", async () => {
  t3State(state, [parked("t")]);
  const r = await pass(deps({ send: async id => { expect(json("wake-memory.json").woken[id]).toBeDefined(); sent.push(id); throw Error("private"); } }));
  expect(r.status).toMatchObject({ woke: 0, problem: "t3 did not take a message" });
  now += minute; const next = await pass(deps()); expect(sent).toEqual(["t"]);
  // It still counts as waiting: the ratchet row turns red if nothing brings it back.
  expect(next.status.waiting).toBe(1);
});
test("an account is back: told once, with the children T3 itself holds counted apart, and those never count as waiting", async () => {
  const at = now - hour, refusal = { status: "failed", at, ...shown[429]() }, until = at + (14 * 3600 + 9 * 60 + 31) * 1000, went = { status: "completed", at: now };
  const threads = (next?: string): Fixture[] => [{ id: "parent", runs: [{ status: "completed", at }] },
    ...["child", "child2"].map(id => ({ id, parent: "parent", runs: [refusal, ...next ? [{ status: next, at: now }] : []] })),
    { id: "alone", runs: [refusal, ...next ? [went] : []] }, { id: "mine", createdBy: "user", runs: [refusal] }];
  t3State(state, threads());
  // The messages go out first; what T3 does with them shows at the next look.
  expect((await pass(deps())).status).toMatchObject({ woke: 3, waiting: 3, held: 0, back: { woke: 3, ready: false } }); expect(posts()).toEqual([]);
  t3State(state, threads("queued")); now += 45_000;
  expect((await pass(deps())).status).toMatchObject({ waiting: 0, waitingSince: null, held: 2, heldUntil: iso(until) });
  expect(posts()).toHaveLength(1);
  expect(posts()[0]).toMatch(/ACCOUNT IS BACK, a Claude account served again at \d\d:\d\d\. On the M4: 3 threads sent the continue line\. 2 delegated children are still held by T3 until (\d+ \w+ )?\d\d:\d\d; restarting T3 frees them\. 1 of the owner's own threads is still stopped, not touched\.$/);
  now += 20 * minute; expect((await pass(deps())).status.waiting).toBe(0); expect(posts()).toHaveLength(1);
  expect(sent).toHaveLength(3);
  // Past the announced time nothing holds them any more.
  now = until + 12 * minute; expect((await pass(deps())).status).toMatchObject({ waiting: 2, waitingSince: iso(until), held: 0 });
});
test("an account is back: the M4 tells for the M1 too, once, and only from a status of now", async () => {
  const seen = JSON.stringify({ version: 1, server: { pid: 7, startedAt: iso(start - 20 * hour) }, relaunch: null });
  const other = (o: object, back: object = {}) => async () => `${seen}\n${JSON.stringify({ version: 1, at: iso(now), waiting: 0, held: 1, heldUntil: null, ownerStopped: 0, back: { since: iso(start - hour), woke: 1, ready: true, ...back }, ...o })}\n`;
  await pass(deps({ other: other({ at: iso(now - 10 * minute) }) })); await pass(deps({ other: other({}, { ready: false }) })); expect(posts()).toEqual([]);
  await pass(deps({ other: other({}) })); await pass(deps({ other: other({}) })); await pass(deps({ other: other({}, { since: iso(start - hour + minute) }) }));
  expect(posts()).toHaveLength(1);
  expect(posts()[0]).toEndWith("On the M1: 1 thread sent the continue line. 1 delegated child is still held by T3 until the announced time; restarting T3 frees it.");
  await pass(deps({ other: other({ held: 0 }, { since: iso(start + hour) }) })); expect(posts()).toHaveLength(2);
  expect((await pass(deps({ other: other({ held: "private" }) }))).status.problem).toBe("relaunch record of the M1 unreadable");
});
test("an account is back: a thread that does not go on delays the line by 5 minutes, and is named in it", async () => {
  t3State(state, [parked("t")]); await pass(deps()); now += 4 * minute; await pass(deps()); expect(posts()).toEqual([]);
  now += 2 * minute; await pass(deps()); expect(posts()).toHaveLength(1);
  expect(posts()[0]).toEndWith("1 thread sent the continue line. 1 thread has not gone on yet.");
});
test("a thread the owner took over between the look and the send is left alone", async () => {
  t3State(state, [parked("a"), parked("b")]);
  await pass(deps({ send: async id => { sent.push(id); t3State(state, [parked("a"), { ...parked("b"), settled: true }]); } }));
  expect(sent).toEqual(["a"]);
});
test("nothing is sent when an input cannot be read, and the status says why and since when", async () => {
  t3State(state, [parked("t")]);
  const why = async (o: Partial<Deps>) => { const { status } = await pass(deps(o)); return status.problem; };
  expect(await why({ serving: async () => { throw Error("private"); } })).toBe("which models are served: unreadable");
  const since = json("wake-status.json").problemSince; now += minute;
  expect(await why({ serving: async () => JSON.stringify({ ...serving(), at: iso(now - 4 * minute) }) })).toBe("which models are served: too old");
  expect(json("wake-status.json").problemSince).toBe(since);
  expect(await why({ threads: () => { throw Error("private"); } })).toBe("T3 state unreadable");
  writeFileSync(join(dir, "wake.json"), JSON.stringify({ exclude: [{}] })); expect(await why({})).toBe("wake config unreadable");
  writeFileSync(join(dir, "wake.json"), "{"); expect(await why({})).toBe("wake config unreadable");
  writeFileSync(join(dir, "wake.json"), JSON.stringify({ inbox })); writeFileSync(join(dir, "wake-memory.json"), "{"); expect(await why({})).toBe("wake memory unreadable");
  expect(sent).toEqual([]); expect(existsSync(join(dir, "wake-memory.json"))).toBe(true);
  // A Mac that slept through the night starts counting anew.
  now += hour; await pass(deps()); expect(json("wake-status.json").problemSince).toBe(iso(now));
});
test("the exclude list in the config replaces the default", async () => {
  t3State(state, [{ ...parked("t"), title: "coach" }, { ...parked("u"), project: "secret work" }]);
  writeFileSync(join(dir, "wake.json"), JSON.stringify({ inbox, exclude: [{ project: "Secret Work" }] }));
  await pass(deps()); expect(sent).toEqual(["t"]);
});
