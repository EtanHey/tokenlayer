import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Serving } from "../../src/fable/serving";
import { BATCH, EXCLUDE, judge, planReturns, RECENT_REFUSAL, type Woken } from "../../src/wake/filter";
import { judgeCut } from "../../src/wake/relaunch";
import { stoppedThreads } from "../../src/wake/threads";
import { all, shown, t3State, type Fixture } from "./t3-state";

const dir = mkdtempSync(join(tmpdir(), "wake-filter-")), path = join(dir, "state.sqlite");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const minute = 60_000, hour = 60 * minute, now = new Date().setHours(17, 0, 0, 0), opus = "claude-opus-5-6";
const iso = (ms: number) => new Date(ms).toISOString();
const refused = now - 5 * hour, wait = (14 * 3600 + 9 * 60 + 31) * 1000;
/** Out from 10 minutes before the refusal until one minute ago. */
const back = (o: Partial<Serving> = {}): Serving => ({ version: 1, at: iso(now - 10_000), signIn: { missing: false, since: iso(now - minute) },
  models: { [opus]: { serves: true, since: iso(now - minute) } }, outages: [{ model: opus, from: iso(refused - 10 * minute), since: iso(now - minute) }], ...o });
const stopped = (id: string, o: Partial<Fixture> = {}, status: 401 | 429 | 503 = 429): Fixture =>
  ({ id, runs: [{ status: "failed", at: refused, ...shown[status]() }], ...o });
function verdicts(threads: Fixture[], serving = back(), woken: Woken = {}, exclude = EXCLUDE) {
  t3State(path, threads);
  return judge(stoppedThreads(path, now - 48 * hour), serving, woken, exclude, now);
}
const one = (t: Fixture, serving?: Serving, woken?: Woken) => verdicts([t], serving, woken)[0]!;

test("woken: an agent's thread, parked by 429, stopped by 401 or by 503, and a parked delegated child", () => {
  const parked = { snoozedUntil: refused + wait, recovery: { snooze: true, autoResume: true } };
  const found = verdicts([stopped("parked", parked)]);
  expect(found.map(v => [v.thread.id, v.wake])).toEqual([["parked", true]]);
  expect(one(stopped("signin", {}, 401)).wake).toBe(true);
  expect(one(stopped("dead-token", {}, 503)).wake).toBe(true);
  const family = verdicts([{ id: "parent", runs: [{ status: "completed", at: refused }] }, stopped("child", { parent: "parent", ...parked })]);
  expect(family.map(v => [v.thread.id, v.wake])).toEqual([["child", true]]);
});
test("woken: the request that used the account up, whose text names no model", () => {
  const text = "This request would exceed your account's rate limit. (retry after 14h9m31s)";
  expect(one({ id: "first", model: opus + "[1m]", runs: [{ status: "failed", at: refused, ...shown[429](text) }] }).wake).toBe(true);
});

const never: [string, Fixture, string][] = [
  ["the owner's", stopped("t", { createdBy: "user" }), "the owner's own thread"],
  ["one the system made", stopped("t", { createdBy: "system" }), "not made by an agent"],
  ["agent-made, snoozed by the owner to the very time the 429 announced", stopped("t", { snoozedUntil: refused + wait, recovery: { snooze: false, autoResume: true } }), "snoozed by somebody, not by T3"],
  ["snoozed, and T3 does not say by whom", stopped("t", { snoozedUntil: refused + wait }), "snoozed by somebody, not by T3"],
  ["a 401 that somebody snoozed: T3 never parks one", stopped("t", { snoozedUntil: refused + wait }, 401), "snoozed by somebody, not by T3"],
  ["stopped by somebody after a 429", stopped("t", { runs: [{ status: "failed", at: refused, stop: true, ...shown[429]() }] }), "somebody stopped it"],
  ["stopped by somebody after a 401", stopped("t", { runs: [{ status: "failed", at: refused, stop: true, ...shown[401]() }] }), "somebody stopped it"],
  ["started with the t3 command line", stopped("t", { from: "outside" }), "T3 does not say whether the owner or an agent started it"],
  ["moved here from the other Mac", stopped("thread:import:1", { from: "remote agent" }), "T3 does not say whether the owner or an agent started it"],
  ["a child of a coach thread on the other Mac", stopped("t", { from: { remoteParent: "Coach: week" } }), "a thread above it is on the exclude list"],
  ["a coach thread, by project", stopped("t", { project: "Coach" }), "on the exclude list"],
  ["a coach thread, by title", stopped("t", { title: "Coach: morning" }), "on the exclude list"],
  ["a usage thread", stopped("t", { title: "usage check" }), "on the exclude list"],
  ["settled", stopped("t", { settled: true }), "settled"],
  ["archived", stopped("t", { archived: true }), "archived"],
  ["running again", stopped("t", { runs: [{ status: "failed", at: refused, ...shown[429]() }, { status: "running", at: now }] }), "running again, or has gone on since"],
  ["gone on since", stopped("t", { runs: [{ status: "failed", at: refused, ...shown[429]() }, { status: "completed", at: now }] }), "running again, or has gone on since"],
];
for (const [name, thread, reason] of never) test(`left alone: ${name}`, () => {
  const v = one(thread);
  expect([v.wake, v.reason]).toEqual([false, reason]);
});
test("a woken child that T3 still holds after a 429 gets no second message, and is counted apart until the announced time", () => {
  const since = iso(now - minute), held = (status: 401 | 429, next = "queued", body = all()) => stopped("child", { parent: "parent", runs: [{ status: "failed", at: refused, ...shown[status](body) }, { status: next, at: now }] });
  const see = (t: Fixture) => { const v = verdicts([{ id: "parent", runs: [] }, t], back(), { child: { at: since, since, run: 1 } }).find(x => x.thread.id === "child")!; return [v.wake, v.since, v.heldUntil, v.reason]; };
  expect(see(held(429))).toEqual([false, undefined, refused + wait, "has its message, but T3 holds delegated children until the announced time"]);
  expect(see(held(429, "running"))).toEqual([false, undefined, undefined, "running again, or has gone on since"]);
  expect(see(held(401)).slice(1, 3)).toEqual([undefined, undefined]);
  // The announced time passed an hour ago: T3 holds nothing any more, so this child should be going.
  expect(see(held(429, "queued", all(opus, "4h0m0s")))).toEqual([false, iso(now - hour), undefined, "has its message, but T3 did not start it at the announced time"]);
});
test("left alone: failed for another reason, or deleted: not even a candidate", () => {
  expect(verdicts([
    { id: "crash", runs: [{ status: "failed", at: refused, message: "API Error: 500 Internal server error", code: "api_error_500" }] },
    { id: "quote", runs: [{ status: "failed", at: refused, message: `I saw "API Error: Request rejected (429) · ${all()}"`, code: "api_error_429" }] },
    stopped("deleted", { deleted: true }),
  ])).toEqual([]);
});
test("left alone: a child whose parent is settled, archived, stopped, excluded or gone, and any thread below an excluded one", () => {
  const child = stopped("child", { parent: "parent" }), parent = { id: "parent", runs: [] };
  const reason = (p: Fixture[]) => verdicts([...p, child]).find(v => v.thread.id === "child")!;
  expect(reason([{ ...parent, settled: true }]).reason).toBe("its parent thread is finished");
  expect(reason([{ ...parent, archived: true }]).reason).toBe("its parent thread is finished");
  expect(reason([{ ...parent, runs: [{ status: "interrupted", at: refused, stop: true }] }]).reason).toBe("somebody stopped it");
  expect(reason([{ ...parent, title: "usage watch" }]).reason).toBe("a thread above it is on the exclude list");
  const middle = { ...parent, parent: "top" };
  expect(reason([middle, { id: "top", project: "coach", runs: [] }]).reason).toBe("a thread above it is on the exclude list");
  expect(reason([{ ...parent, from: { remoteParent: "usage" } }]).reason).toBe("a thread above it is on the exclude list");
  expect(reason([middle, { id: "top", runs: [] }]).wake).toBe(true);
  expect(reason([]).reason).toBe("its parent thread is gone");
  expect(reason([{ ...parent, deleted: true }]).wake).toBe(false);
});

test("woken: a thread that an agent on the other Mac launched or delegated", () => {
  expect(verdicts([stopped("a", { from: "remote agent" }), stopped("b", { from: { remoteParent: "a lead" } })]).map(v => v.wake)).toEqual([true, true]);
});
test("T3 may leave out a snooze that never was: that thread is woken, and the others still are", () => {
  expect(verdicts([stopped("a", { without: ["snoozedUntil", "limitRecovery"] }), stopped("b")]).map(v => v.wake)).toEqual([true, true]);
});
test("left alone for want of knowing: counted, but only an agent's thread that would have been woken", () => {
  const unsure = (t: Fixture, serving = back({ outages: [] })) => one(t, serving).unsure;
  // The controller's file started over, or never had this model.
  expect(unsure(stopped("t"))).toBe(true);
  expect(unsure(stopped("t"), back({ models: {} }))).toBe(true);
  expect(unsure(stopped("t", { title: "usage" }))).toBeUndefined();
  expect(unsure(stopped("t", { snoozedUntil: now + hour }))).toBeUndefined();
  expect(unsure(stopped("t", { runs: [{ status: "failed", at: refused, stop: true, ...shown[401]() }] }))).toBeUndefined();
  expect(unsure(stopped("t"), back({ models: { [opus]: { serves: false, since: iso(refused) } } }))).toBeUndefined();
  // Nobody wakes this one anyway, and the "account is back" line names it.
  expect(unsure(stopped("t", { from: "outside" }))).toBeUndefined();
});

test("a passed clock time is no return: nothing moves while no account serves the model", () => {
  const out = back({ models: { [opus]: { serves: false, since: iso(refused - 10 * minute) } }, outages: [] });
  const v = one(stopped("t", { runs: [{ status: "failed", at: refused, ...shown[429](all(opus, "1h0m0s")) }] }), out);
  expect([v.wake, v.reason, v.since]).toEqual([false, "no account serves this model yet", undefined]);
  expect(one(stopped("t"), back({ models: {} })).wake).toBe(false);
});
test("only this outage: a refusal from before the outages on record stays", () => {
  const old = stopped("t", { runs: [{ status: "failed", at: refused - 20 * hour, ...shown[401]() }] });
  expect(one(old).reason).toBe("refused before the outages on record");
});
test("a refusal the controller saw no outage for: only after it has looked again", () => {
  const steady = (at: number) => back({ at: iso(at), models: { [opus]: { serves: true, since: iso(refused - hour) } }, outages: [] });
  expect(one(stopped("t"), steady(refused + minute)).reason).toStartWith("refused just now");
  expect(one(stopped("t"), steady(refused + 3 * minute)).wake).toBe(true);
});
test("one wake per return; refused again waits for the next return, and holds the others back", () => {
  const since = iso(now - 10 * minute), at = iso(now - 9 * minute);
  const serving = back({ models: { [opus]: { serves: true, since } }, outages: [{ model: opus, from: iso(refused - minute), since }] });
  const woken = { t: { at, since, run: 1 } };
  expect(one(stopped("t"), serving, woken).reason).toBe("already woken after this return");
  const again = stopped("t", { runs: [{ status: "failed", at: refused, ...shown[429]() }, { status: "failed", at: now - 8 * minute, ...shown[429]() }] });
  const both = verdicts([again, stopped("other")], serving, woken);
  expect(both.map(v => v.wake)).toEqual([false, false]);
  expect(both.find(v => v.thread.id === "t")!.reason).toStartWith("woken after this return and refused again");
  expect(both.find(v => v.thread.id === "other")!.reason).toStartWith("another thread woken after this return was refused again");
  // Both still count as waiting, so the ratchet row can say so.
  expect(both.map(v => v.since)).toEqual([since, since]);
  const next = iso(now - minute);
  expect(verdicts([again, stopped("other")], back({ outages: [...serving.outages, { model: opus, from: iso(now - 7 * minute), since: next }] }), woken).map(v => v.wake)).toEqual([true, true]);
});
test("only the run that the message started can be \"refused again\": a later one, or one that worked for a while, is a new refusal and gets its own wake", () => {
  // Woken an hour ago, and it went on. Now a refusal that the controller saw no outage for.
  const since = iso(now - 61 * minute), serving = back({ models: { [opus]: { serves: true, since } }, outages: [{ model: opus, from: iso(refused - minute), since }] });
  const woken = { t: { at: iso(now - hour), since, run: 1 } }, first = { status: "failed", at: refused, ...shown[401]() }, second = { status: "failed", at: now - 5 * minute, ...shown[401]() };
  const run = (...runs: Fixture["runs"]) => verdicts([stopped("t", { runs: [first, ...runs] }), stopped("other")], serving, woken).map(v => v.wake);
  expect(run({ status: "completed", at: now - 50 * minute }, second)).toEqual([true, true]);
  expect(run({ ...second, began: now - hour })).toEqual([true, true]);
  // The message itself, refused within minutes: no third one, and nobody else is sent.
  expect(run({ ...second, began: now - 8 * minute })).toEqual([false, false]);
});
test("settling a refused retry keeps its warning for other returns and restart cuts", () => {
  const since = iso(now - 5 * minute), retry = now - minute, other = "claude-sonnet-4-6";
  const serving = back({ at: iso(now), models: { [opus]: { serves: true, since }, [other]: { serves: true, since } },
    outages: [{ model: opus, from: iso(refused - minute), since }, { model: other, from: iso(refused - minute), since }] });
  const woken = { first: { at: iso(retry - minute), since, run: 1 } };
  t3State(path, [stopped("first", { settled: true, runs: [
    { status: "failed", at: refused, ...shown[429]() }, { status: "failed", at: retry, ...shown[429]() },
  ] }), stopped("peer")]);
  const threads = stoppedThreads(path, now - 48 * hour);
  const first = threads.find(t => t.id === "first")!, peer = threads.find(t => t.id === "peer")!;
  // A refusal between outages has its own return. Only the 15-minute warning applies.
  const separate = { ...peer, refusedAt: now - 4 * minute, startedAt: now - 4 * minute };
  const cut = { ...peer, cutAt: now - hour, byT3: false, continuation: false, over: false, asked: false };
  const check = (agent = first, state = serving) => {
    const at = Date.parse(state.at);
    const plan = planReturns([separate, agent], state, woken, EXCLUDE, at);
    const [restart] = judgeCut([cut], iso(now - hour), state, {}, EXCLUDE, at, {}, plan.recent);
    return [plan.select()[0]!, restart!].map(v => v.wake || v.reason);
  };
  expect(check({ ...first, settled: false })).toEqual([RECENT_REFUSAL, RECENT_REFUSAL]);
  expect(check({ ...first, latest: false })).toEqual([true, true]);
  expect(check({ ...first, model: other })).toEqual([true, true]);
  expect(judge([first, peer], serving, {}, EXCLUDE, now)[1]!.wake).toBe(true);
  expect(check(first, { ...serving, at: iso(retry + 15 * minute) })).toEqual([true, true]);
  expect(check(first, back({ at: iso(now), models: { [opus]: { serves: true, since: iso(now) } },
    outages: [...serving.outages, { model: opus, from: iso(separate.refusedAt), since: iso(now) }] }))).toEqual([true, true]);
  const [left, same] = judge([first, peer], serving, woken, EXCLUDE, now);
  expect(left).toEqual({ thread: first, wake: false, reason: "settled" });
  expect(check()).toEqual([RECENT_REFUSAL, RECENT_REFUSAL]);
  expect(same!.reason).toStartWith("another thread woken after this return was refused again");
});
test("near its own time a parked thread is left to T3; well before, or once T3 let it pass, it is woken", () => {
  const see = (wait: string, o: Partial<Fixture> = {}, status: 401 | 429 = 429) => {
    const v = one(stopped("t", { recovery: { snooze: true, autoResume: true }, runs: [{ status: "failed", at: refused, ...shown[status](all(opus, wait)) }], ...o })); return [v.wake, v.reason.startsWith("left to T3"), v.since !== undefined];
  };
  const woken = [true, false, true], left = [false, true, true];
  // Refused five hours ago, so 5h1m0s is in a minute from now.
  expect([see("5h2m5s"), see("5h1m55s"), see("5h0m1s"), see("4h59m1s"), see("4h58m55s")]).toEqual([woken, left, left, left, woken]);
  // T3 goes on when its snooze ends, or a person's that ended later than the announced time.
  expect(see("4h0m0s", { snoozedUntil: now + minute })).toEqual(left); expect(see("4h0m0s", { snoozedUntil: now - 30_000, recovery: { autoResume: true } })).toEqual(left);
  // T3 marks a thread as its own a moment after the refusal, so the missing mark does not count; after a 401 it never goes on.
  expect(see("5h1m0s", { recovery: undefined })).toEqual(left); expect(see("5h1m0s", {}, 401)).toEqual(woken);
});
test("a few at a time", () => {
  const v = verdicts(Array.from({ length: BATCH + 2 }, (_, i) => stopped(`t${i}`)));
  expect(v.filter(x => x.wake).length).toBe(BATCH);
  expect(v.filter(x => !x.wake).every(x => x.reason.startsWith("waits its turn") && x.since)).toBe(true);
});
test("a T3 state that changed shape is unreadable, never empty", () => {
  expect(() => stoppedThreads(join(dir, "none.sqlite"), 0)).toThrow();
  t3State(path, [stopped("t")]);
  { using db = new Database(path); db.run("ALTER TABLE orchestration_v2_projection_threads RENAME COLUMN payload_json TO body"); }
  expect(() => stoppedThreads(path, 0)).toThrow();
  t3State(path, [stopped("t")]);
  { using db = new Database(path); db.run("UPDATE orchestration_v2_projection_threads SET payload_json = '{}'"); }
  expect(() => stoppedThreads(path, 0)).toThrow("T3 state unreadable");
});
