import { afterAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { reader, READ_MS } from "../../src/wake/reader";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wakePart } from "../../ratchet/hub-truth";
import type { Serving } from "../../src/fable/serving";
import { readServer, WAIT_MS } from "../../src/wake/relaunch";
import { describe, MESSAGE, NotStarted, pass, type Deps } from "../../src/wake/run";
import { cutThreads, outcome, stoppedThreads } from "../../src/wake/threads";
import { childEnv } from "../support/child-process";
import { cut, shown, t3State, type Fixture } from "./t3-state";

const root = mkdtempSync(join(tmpdir(), "wake-run-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const minute = 60_000, hour = 60 * minute, opus = "claude-opus-5-6", iso = (ms: number) => new Date(ms).toISOString();
const start = new Date().setHours(11, 34, 0, 0);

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
  outcome: (id, run) => outcome(state, id, run),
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

const interrupted = (): Fixture => ({ id: "work", runs: [cut(start - 5000)] });
test("one reader returns the same answers, including fresh pre-send checks", async () => {
  t3State(state, [interrupted(), { id: "two", runs: [{ status: "failed", at: now, ...shown[429]() }] }], "after");
  const since = start - 2 * hour;
  const before = performance.now();
  const stopped = stoppedThreads(state, since), cuts = cutThreads(state, since, start), result = outcome(state, "two", 1);
  const direct = performance.now() - before;
  const began = performance.now();
  await using reads = reader(state);
  expect(await reads.threads(since)).toEqual(stopped);
  expect(await reads.cuts(since, start)).toEqual(cuts);
  expect(await reads.outcome("two", 1)).toEqual(result);
  console.info("three direct / child reads (ms)", direct, performance.now() - began);
  t3State(state, []);
  expect(await reads.threads(since, "two")).toEqual([]);
  expect(await reads.cuts(since, start, "work")).toEqual([]);
});

test("a nonterminating SQLite read is killed and releases its WAL snapshot", async () => {
  expect(READ_MS).toBe(20_000);
  t3State(state, [{ id: "a", runs: [cut(now)] }], "after");
  await pass(deps());
  runs(202, start); alive = [202]; now = start + 30_000;
  using db = new Database(state);
  db.exec(`ALTER TABLE orchestration_v2_projection_runs RENAME TO runs;
    CREATE VIEW orchestration_v2_projection_runs AS
    WITH RECURSIVE forever(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM forever)
    SELECT max(x) AS ordinal, 'failed' AS status, 'z' AS completed_at, 'a' AS thread_id,
      'b' AS run_id, '{}' AS payload_json, 1 AS rowid, NULL AS provider_instance_id FROM forever`);
  await using reads = reader(state, 1000);
  const began = performance.now();
  const pending = pass(deps(reads));
  // A concurrent WAL writer still succeeds. An active snapshot prevents truncation.
  const checkpoint = () => db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get()!.busy;
  db.exec("CREATE TABLE writer (x INTEGER)");
  let busy = 0;
  while (!busy && performance.now() - began < 900) {
    await Bun.sleep(20);
    db.exec("INSERT INTO writer VALUES (1)");
    busy = checkpoint();
  }
  db.exec("INSERT INTO writer VALUES (2)");
  expect((await pending).status.problem).toBe("T3 state too slow");
  expect(performance.now() - began).toBeLessThan(3000);
  expect(busy).toBe(1);
  expect(checkpoint()).toBe(0);
  expect(json("wake-status.json").problem).toBe("T3 state too slow");
  expect(posts()).toHaveLength(1);
});

test("a slow read leaves the relaunch warning and holds every lookup for ten minutes", async () => {
  let reads = 0;
  const slow = () => { reads++; throw Error("T3 state too slow"); };
  await pass(deps());
  runs(202, start); alive = [202]; now = start + 30_000;
  const hit = now;
  await pass(deps({ threads: slow, cuts: slow }));
  expect(json("wake-status.json").problem).toBe("T3 state too slow");
  expect(posts()).toHaveLength(1);
  expect(reads).toBe(1);
  for (const elapsed of [45_000, 10 * minute - 1]) {
    now = hit + elapsed;
    await pass(deps({ threads: slow, cuts: slow, outcome: slow }));
    expect(json("wake-status.json").problem).toBe("T3 state too slow");
    expect(reads).toBe(1);
  }
  now = hit + 10 * minute;
  const result = await pass(deps({ threads: () => { reads++; return []; } }));
  expect(reads).toBe(2);
  expect(result.status.problem).toBeNull();
});
const restart = (minutes: number, elapsed = minute) => {
  now = start + minutes * minute;
  runs(303, now); alive = [303]; now += elapsed;
};
for (const change of ["restart", "off", "unreadable"]) test(`wake batch stops on ${change} during the first send`, async () => {
  serves = false;
  await relaunched([interrupted(), { ...interrupted(), id: "other" }, parked("refused")]);
  serves = true; now = start + WAIT_MS;
  const result = await pass(deps({ send: async id => {
    sent.push(id);
    if (change === "restart") restart(6, 0);
    else if (change === "off") alive = [];
    else writeFileSync(server, "{");
  } }));
  expect(sent).toHaveLength(1);
  const first = sent[0]!, second = first === "work" ? "other" : "work";
  expect(result.unconfirmed).toEqual([]);
  const memory = json("wake-memory.json");
  expect(Object.keys(memory.open)).toEqual([second]);
  expect(Object.keys(memory.continued)).toEqual([first]);
  expect(memory.woken).toEqual({});
  if (change !== "restart") restart(6, 0);
  now += WAIT_MS - 1; await pass(deps());
  expect(sent).toEqual([first, "refused"]);
  now++; await pass(deps()); await pass(deps());
  expect(sent).toEqual([first, "refused", second]);
});

test("one unreadable server check ends the wake batch even if the same server returns", async () => {
  await relaunched([interrupted(), { ...interrupted(), id: "other" }]);
  now = start + WAIT_MS;
  const read = deps().server;
  let reads = 0;
  await pass(deps({ server: () => {
    if (++reads === 2) throw Error("T3 server file unreadable");
    return read();
  } }));
  expect(sent).toEqual([]);
  await pass(deps());
  expect(sent.sort()).toEqual(["other", "work"]);
});

test("wake batch rechecks the server between account returns", async () => {
  t3State(state, [parked("a"), parked("b")]);
  await pass(deps({ send: async id => { sent.push(id); runs(101, now); } }));
  expect(sent).toHaveLength(1);
  expect(Object.keys(json("wake-memory.json").woken)).toEqual(sent);
  await pass(deps());
  expect(sent.sort()).toEqual(["a", "b"]);
});

test("wake batch on a stable server reads once at entry and once per message", async () => {
  serves = false;
  await relaunched([interrupted(), parked("a"), parked("b")]);
  serves = true; now = start + WAIT_MS;
  let reads = 0;
  const read = deps().server;
  await pass(deps({ server: () => { reads++; return read(); } }));
  expect(sent).toEqual(["work", "a", "b"]);
  expect(reads).toBe(4);
});

test("an unseen six-minute boot leaves its restart cut open until the next server has had five minutes", async () => {
  await pass(deps()); // A is the last server the helper sees before C.
  runs(202, start); alive = [202];
  const recovered = { ...cut(start + 500, "Server restarted"), began: start - minute };
  t3State(state, [
    { id: "work", runs: [recovered] },
    { id: "stopped", runs: [{ ...recovered, stop: true }] },
    { id: "failed", runs: [{ status: "failed", at: start - minute }] },
    { id: "progress", runs: [recovered, { status: "completed", at: start + minute }] },
    { id: "before-A", runs: [{ ...cut(start - 10 * hour + 500, "Server restarted"), began: start - 11 * hour }] },
  ]);
  restart(6, WAIT_MS - 1);
  await pass(deps());
  expect(sent).toEqual([]);
  const observed = json("wake-relaunch.json").relaunch;
  now++;
  await pass(deps());
  expect(sent).toEqual(["work"]);
  expect(observed).toMatchObject({ cut: 0, olderOpen: 1 });
  now += 12 * minute;
  await pass(deps());
  expect(sent).toEqual(["work"]);
});

for (const delta of [-1, 0, 1]) test(`unseen restart cut aged six hours plus ${delta}ms at server start, polled late`, async () => {
  await pass(deps());
  const at = start - delta;
  t3State(state, [{ id: "work", runs: [{ ...cut(at, "Server restarted"), began: start - minute }] }]);
  restart(360, 20 * minute);
  const first = await pass(deps());
  expect(sent).toEqual(delta > 0 ? [] : ["work"]);
  if (delta > 0) {
    expect(first.cuts[0]).toMatchObject({ kind: "left", wake: false });
    expect(posts()[0]).toContain("1 left out (1: unseen restart more than six hours earlier)");
    expect(json("wake-memory.json").open.work).toBeUndefined();
  }
  now += minute;
  await pass(deps());
  restart(390, WAIT_MS);
  await pass(deps());
  expect(sent).toEqual(delta > 0 ? [] : ["work"]);
});

for (const twice of [false, true]) test(`unseen restart too old stays report-only on replay after ${twice ? "two scans" : "one scan"} failed`, async () => {
  await pass(deps());
  const unreadable = deps({ cuts: () => { throw Error("unreadable"); } });
  if (twice) {
    restart(-30);
    await pass(unreadable);
  }
  t3State(state, [{ id: "work", runs: [{ ...cut(start - 1, "Server restarted"), began: start - minute }] }]);
  restart(360);
  await pass(unreadable);
  restart(370, WAIT_MS);
  await pass(deps());
  expect(sent).toEqual([]);
  expect(posts().at(-1)).toContain("unseen restart more than six hours earlier");
  expect(json("wake-memory.json").open.work).toBeUndefined();
  await pass(deps());
  expect(sent).toEqual([]);
});

for (const machine of ["m4", "m1"] as const) test(`the replay tally survives ${machine === "m4" ? "a failed post" : "a late read by the M4"}`, async () => {
  const local = machine === "m4", job = local ? deps() : deps({ machine, other: undefined });
  const poster = join(dir, "poster");
  mkdirSync(poster);
  writeFileSync(join(poster, "wake.json"), JSON.stringify({ inbox }));
  const reader = deps({ dir: poster, server: () => "off", other: async () => readFileSync(join(dir, "wake-relaunch.json"), "utf8") });
  await pass(job);
  if (!local) await pass(reader);
  t3State(state, [
    { id: "old", runs: [{ ...cut(start - 1, "Server restarted"), began: start - minute }] },
    { id: "new", runs: [cut(start + 369 * minute)] },
  ]);
  restart(360);
  await pass({ ...job, cuts: () => { throw Error("unreadable"); } });
  restart(370, WAIT_MS);
  const replay = await pass(local ? { ...job, post: () => { throw Error("unwritable"); } } : job);
  if (local) expect(replay.status.problem).toBe("the inbox could not be written");
  expect(json("wake-relaunch.json").relaunch.cut).toBe(2);
  await pass(job);
  await pass(local ? job : reader);
  await pass(local ? job : reader);
  expect(sent).toEqual(["new"]);
  const counts = posts().filter(line => !line.includes("could not read"));
  expect(counts).toHaveLength(1);
  expect(counts[0]).toContain("2 turns cut: 1 continued, 1 left out (1: unseen restart more than six hours earlier)");
});

test("an older replay cannot wake an unseen restart when its own interval is still unreadable", async () => {
  await pass(deps());
  const unreadable = deps({ cuts: () => { throw Error("unreadable"); } });
  restart(-30);
  await pass(unreadable);
  t3State(state, [{ id: "work", runs: [{ ...cut(start - 1, "Server restarted"), began: start - minute }] }]);
  restart(360);
  await pass(unreadable);
  restart(370, WAIT_MS);
  await pass(deps({ cuts: (a, b, only) => {
    if (b === start + 6 * hour) throw Error("unreadable");
    return cutThreads(state, a, b, only);
  } }));
  expect(sent).toEqual([]);
  await pass(deps());
  expect(sent).toEqual([]);
  expect(posts().at(-1)).toContain("unseen restart more than six hours earlier");
  expect(json("wake-memory.json").open.work).toBeUndefined();
});

async function legacyRestart(at: number) {
  await pass(deps());
  t3State(state, [{ id: "work", runs: [{ ...cut(at, "Server restarted"), began: start - minute }] }]);
  restart(360, 30_000);
  await pass(deps());
  // The old reader left even a stale cut open during this boot's grace period.
  const memory = json("wake-memory.json");
  memory.open = { work: { run: 1, cutAt: at, relaunch: iso(at) } };
  writeFileSync(join(dir, "wake-memory.json"), JSON.stringify(memory));
}

test("an unseen restart saved at its cut time by the previous version stays report-only", async () => {
  await legacyRestart(start - 1);
  now += WAIT_MS;
  await pass(deps());
  expect(sent).toEqual([]);
  expect(json("wake-memory.json").open.work).toBeUndefined();
  restart(380, WAIT_MS);
  await pass(deps());
  expect(sent).toEqual([]);
});

for (const stale of [true, false]) test(`another boot before upgrade keeps a legacy unseen restart ${stale ? "report-only" : "eligible"}`, async () => {
  const at = start - (stale ? 1 : 0);
  await legacyRestart(at);
  restart(380, WAIT_MS);
  const first = await pass(deps());
  await pass(deps());
  expect(sent).toEqual(stale ? [] : ["work"]);
  expect(json("wake-memory.json").open.work).toBeUndefined();
  if (stale) {
    expect(first.cuts[0]).toMatchObject({ kind: "left", wake: false });
    expect(first.posted[0]).toContain("1 left out (1: unseen restart more than six hours earlier)");
  } else {
    expect(json("wake-memory.json").continued.work.relaunch).toBe(iso(at));
  }
});

for (const failed of ["scan", "refresh"]) test(`another boot before upgrade cannot revive a stale restart after an unreadable ${failed}`, async () => {
  await legacyRestart(start - 1);
  restart(380, WAIT_MS);
  const first = await pass(deps({ cuts: (a, b, only) => {
    if (failed === "scan" ? a !== b : a === b) throw Error("unreadable");
    return cutThreads(state, a, b, only);
  } }));
  expect(first.status.problem).toBeTruthy();
  await pass(deps());
  await pass(deps());
  expect(sent).toEqual([]);
  expect(json("wake-memory.json").open.work).toBeUndefined();
});

test("an observed restart also found as an earlier restart keeps its recorded interval", async () => {
  await pass(deps());
  runs(202, start); alive = [202]; now = start + 30_000;
  // The helper reads B's server file, then a short-lived boot recovers a run begun on B
  // before the helper reads the projection. The next scan can find this same run both ways.
  await pass(deps({ cuts: (a, b, only) => {
    runs(250, start + 31_000); alive = [250]; now = start + 32_000;
    t3State(state, [{ id: "work", runs: [{ ...cut(start + 31_500, "Server restarted"), began: start + 1000 }] }]);
    return cutThreads(state, a, b, only);
  } }));
  expect(json("wake-memory.json").open.work.relaunch).toBe(iso(start));
  restart(6);
  expect(cutThreads(state, start, start + 6 * minute)[0]?.earlierRestart).toBe(true);
  await pass(deps());
  expect(json("wake-memory.json").open.work.relaunch).toBe(iso(start));
  expect(json("wake-relaunch.json").relaunch).toMatchObject({ cut: 0, olderOpen: 1 });
  now += WAIT_MS;
  await pass(deps());
  await pass(deps());
  expect(sent).toEqual(["work"]);
  expect(json("wake-memory.json").continued.work.relaunch).toBe(iso(start));
});

test("an observed restart keeps its recorded interval when the next boot is six minutes later", async () => {
  await relaunched([{ id: "work", runs: [{ ...cut(start + 500, "Server restarted"), began: start - minute }] }]);
  restart(6);
  expect(cutThreads(state, start, start + 6 * minute)).toEqual([]);
  await pass(deps());
  expect(json("wake-memory.json").open.work.relaunch).toBe(iso(start));
  expect(json("wake-relaunch.json").relaunch).toMatchObject({ cut: 0, olderOpen: 1 });
  now += WAIT_MS;
  await pass(deps());
  await pass(deps());
  expect(sent).toEqual(["work"]);
  expect(json("wake-memory.json").continued.work.relaunch).toBe(iso(start));
});

test("another restart during T3's grace period keeps the cut and gives T3 five minutes again", async () => {
  await relaunched([interrupted()]);
  restart(2); await pass(deps());
  expect(json("wake-relaunch.json").relaunch).toMatchObject({ cut: 0, olderOpen: 1 });
  expect(posts()[1]).toEndWith("No new turn was cut. 1 cut from an earlier relaunch is still open.");
  now = start + WAIT_MS; await pass(deps());
  expect(sent).toEqual([]);
  now = start + 8 * minute; await pass(deps());
  expect(sent).toEqual(["work"]);
});

test("T3 was off before the first wait ended and gets five minutes on the new server", async () => {
  await relaunched([interrupted()]);
  now = start + 2 * minute; alive = [];
  expect((await pass(deps())).status.t3).toBe(false);
  restart(9, 5000); await pass(deps());
  expect(sent).toEqual([]);
  now = start + 9 * minute + WAIT_MS; await pass(deps());
  expect(sent).toEqual(["work"]);
});
test("an account returns after three hours as T3 restarts and resumes the cut itself", async () => {
  const t = interrupted();
  serves = false; await relaunched([t]);
  now = start + 3 * hour; await pass(deps());
  serves = true; restart(181, 5000); await pass(deps());
  expect(sent).toEqual([]);
  t.runs.push({ status: "running", at: now, continues: 1 }); t3State(state, [t]);
  now += WAIT_MS; await pass(deps());
  expect(sent).toEqual([]);
});

test("three restarts share three places with refused threads, across an outage", async () => {
  serves = false;
  const threads = [interrupted(), parked("refused")];
  await relaunched(threads);
  for (const m of [6, 12]) {
    restart(m);
    threads.push({ id: "cut-" + m, runs: [cut(start + m * minute - 1000)] });
    t3State(state, threads); await pass(deps());
  }
  expect(sent).toEqual([]);
  serves = true; now += 5 * minute;
  await pass(deps());
  expect(sent.sort()).toEqual(["cut-12", "cut-6", "work"]);
  expect(json("wake-relaunch.json").relaunch.cut).toBe(1);
  now += minute; await pass(deps());
  expect(sent.slice(3)).toEqual(["refused"]);
});
test("a second restart does not extend a cut's 48 hours", async () => {
  serves = false; await relaunched([interrupted()]);
  restart(47 * 60); await pass(deps());
  serves = true; now = start + 48 * hour; await pass(deps());
  expect(sent).toEqual([]);
});
test("retained cuts check Stop, a newer run and exclusions again before sending", async () => {
  const threads = ["a", "b", "c", "d"].map(id => ({ ...interrupted(), id }));
  await relaunched(threads); restart(2); await pass(deps());
  now += 4 * minute;
  await pass(deps({ send: async id => {
    sent.push(id);
    threads[1]!.runs[0]!.stop = true;
    threads[2]!.runs.push({ status: "running", at: now });
    threads[3]!.title = "coach";
    t3State(state, threads);
  } }));
  await pass(deps());
  expect(sent).toEqual(["a"]);
});
test("lost reply with a later run already visible clears quietly, even across another restart", async () => {
  const t = interrupted(); await relaunched([t]);
  now = start + WAIT_MS;
  const r = await pass(deps({ send: async id => {
    sent.push(id);
    t.runs.push({ status: "running", at: now }); t3State(state, [t]);
    throw Error("lost reply");
  } }));
  expect(r.status).toMatchObject({ problem: null, problemSince: null });
  restart(10); await pass(deps());
  expect(sent).toEqual(["work"]);
});
test("lost cut reply stops reporting at the cut deadline even for an auto-settled child", async () => {
  const t: Fixture = { ...interrupted(), parent: "lead", settled: true, settledBy: ["T3"], title: "private" };
  await relaunched([lead, t]); now = start + WAIT_MS;
  await pass(deps({ send: async id => { sent.push(id); throw Error("lost"); } }));
  now = start - 5000 + 48 * hour - minute;
  expect((await pass(deps())).status.problemSince).toBe(iso(start + WAIT_MS));
  now += minute; servingText = "{";
  expect((await pass(deps())).status).toMatchObject({ problem: "which models are served: unreadable", problemSince: iso(now) });
  servingText = undefined; now += 60 * 24 * hour;
  expect((await pass(deps())).status.problem).toBeNull();
  expect(json("wake-memory.json").continued.work.outcome).toBe("unconfirmed");
  expect(sent).toEqual(["work"]);
});
test("lost refusal reply names only the id and ages out even after the parent disappears", async () => {
  const t = { ...parked("child"), parent: "lead", title: "private" };
  t3State(state, [lead, t]);
  await pass(deps({ send: async id => { sent.push(id); throw Error("lost"); } }));
  t3State(state, [{ ...lead, deleted: true }, t]);
  const dry = describe(await pass(deps({ dryRun: true }))).join("\n");
  expect(dry).toContain("child"); expect(dry).not.toContain("private");
  now += 8 * 24 * hour - hour + 1;
  expect((await pass(deps())).status.problem).toBeNull();
  expect(json("wake-memory.json").woken.child.outcome).toBe("unconfirmed");
  expect(sent).toEqual(["child"]);
});
test("a bad earlier interval stays red without delaying a newer cut or repeating a recorded send", async () => {
  let seed = 195;
  for (const end of ["open", "settled", "snoozed", "crash"]) {
    const base = start + n++ * hour;
    const folder = join(dir, end); mkdirSync(folder);
    const work = { id: "new", runs: [cut(base + minute)] };
    const old = { id: "old", runs: [cut(base - minute)] };
    const broken = { ...old, without: ["createdBy"] };
    t3State(state, []);
    const calls: string[] = [];
    let bad = false, crash = false, serverAt = base - hour;
    const step = async (event: string) => {
      now += minute;
      if (event === "restart") serverAt = now;
      if (event === "bad") { bad = true; t3State(state, [broken]); }
      if (event === "replay" && bad) { bad = false; t3State(state, [old, latest]); }
      if (event === "crash") crash = true;
      const result = await pass(deps({
        dir: folder, other: undefined, server: () => ({ pid: 1, startedAt: iso(serverAt) }),
        cuts: (from, at, only) => {
          if (event === "offline" || event === "replay" && from === at) throw Error("unreadable");
          return cutThreads(state, from, at, only);
        },
        save: (file, text) => {
          writeFileSync(file, text);
          if (crash && file.endsWith("wake-memory.json") && JSON.parse(text).continued.new?.outcome === "unconfirmed") {
            crash = false; throw Error("died after recording");
          }
        },
        send: async id => { calls.push(id); },
      }));
      if (bad) expect(result.status.problem).toBeTruthy();
      expect(new Set(calls).size).toBe(calls.length);
    };
    now = base - 2 * minute;
    await step("pass"); await step("restart"); await step("bad");
    t3State(state, [broken, work]); await step("restart");
    const latest = { ...work, settled: end === "settled", snoozedUntil: end === "snoozed" ? now + hour : null };
    t3State(state, [broken, latest]);
    now += WAIT_MS - minute;
    await step(end === "crash" ? "crash" : "pass");
    expect(calls).toEqual(end === "open" ? ["new"] : []);
    if (end === "crash") expect(crash).toBeFalse();
    await step("pass");
    for (let i = 0; i < 8; i++) {
      seed = (seed * 16807) % (2 ** 31 - 1);
      await step(["restart", "offline", "pass", "replay"][seed % 4]!);
    }
    now += WAIT_MS; await step("pass");
    expect(calls).toEqual([...(end === "open" ? ["new"] : []), ...(bad ? [] : ["old"])]);
  }
});
for (const source of ["old memory", "pending interval"]) test(`replay from ${source} survives two failed refreshes`, async () => {
  const first = new Date(start).setHours(10, 0);
  const turn = { id: "work", runs: [cut(first - minute)] };
  now = first - hour;
  await pass(deps());
  t3State(state, [turn]);
  const interval = { previous: iso(start - 10 * hour), at: iso(first) };
  const seen = { version: 1, server: { pid: 202, startedAt: iso(first) } };
  const legacy = source === "old memory";
  writeFileSync(join(dir, "wake-memory.json"), JSON.stringify({ woken: {}, continued: {}, posted: {}, open: legacy ? undefined : {} }));
  writeFileSync(join(dir, "wake-relaunch.json"), JSON.stringify({ ...seen, pending: legacy ? undefined : [interval],
    relaunch: legacy ? { ...interval, cut: 1, continued: 0, due: 1, left: 0, why: {} } : null }));
  runs(303, first + 10 * minute); alive = [303]; now = first + 10 * minute + WAIT_MS;
  const failed: (string | undefined)[] = [];
  await pass(deps({ cuts: (from, at, only) => {
    if (from === at) { failed.push(only); throw Error("unreadable"); }
    return cutThreads(state, from, at, only);
  } }));
  expect(failed).toEqual([undefined, "work"]);
  expect(sent).toEqual([]);
  expect(json("wake-relaunch.json").relaunch.olderOpen).toBe(1);
  await pass(deps()); await pass(deps());
  expect(sent).toEqual(["work"]);
  expect(json("wake-memory.json").open).toEqual({});
});
test("a snoozed older cut wakes once when its snooze ends", async () => {
  await relaunched([interrupted()]);
  restart(2);
  t3State(state, [{ ...interrupted(), snoozedUntil: now + 10 * minute }]);
  await pass(deps());
  expect(json("wake-relaunch.json").relaunch.olderOpen).toBe(0);
  now += 10 * minute;
  await pass(deps()); await pass(deps());
  expect(sent).toEqual(["work"]);
});
test("late replay cannot shorten a newer cut's 48 hours", async () => {
  serves = false;
  const broken = { ...interrupted(), without: ["createdBy"] };
  await relaunched([broken]);
  const newer = { id: "newer", runs: [cut(start + 24 * hour - minute)] };
  t3State(state, [broken, newer]);
  restart(24 * 60); await pass(deps());
  restart(25 * 60); await pass(deps());
  now = start + 47 * hour;
  t3State(state, [interrupted(), newer]); await pass(deps());
  expect(sent).toEqual([]);
  now = start + 50 * hour; serves = true;
  await pass(deps()); await pass(deps());
  expect(sent).toEqual(["newer"]);
});
test("a broken row in the wider scan still lets another older cut wake", async () => {
  const other = { ...interrupted(), id: "other" };
  await relaunched([interrupted(), other]);
  t3State(state, [interrupted(), { ...other, without: ["createdBy"] }]);
  restart(2, WAIT_MS);
  expect((await pass(deps())).status.problem).toBeTruthy();
  expect(sent).toEqual(["work"]);
});
test("only due cuts count as open on the next restart", async () => {
  await relaunched([interrupted(), ...[
    { createdBy: "user" }, { title: "coach" }, { from: "outside" as const },
    { snoozedUntil: start + hour }, { parent: "parent" },
  ].map((fields, i) => ({ ...interrupted(), id: String(i), ...fields })), { id: "parent", settled: true, runs: [] }]);
  restart(2); await pass(deps());
  expect(json("wake-relaunch.json").relaunch.olderOpen).toBe(1);
});
test("one unreadable warning is followed by the real counts once across job restarts", async () => {
  const unreadable = { cuts: () => { throw Error("unreadable"); } };
  await relaunched([interrupted()], unreadable);
  await pass(deps(unreadable)); await pass(deps()); await pass(deps());
  await pass(deps(unreadable)); await pass(deps());
  expect(posts()).toHaveLength(2);
  expect(posts()[0]).toContain("could not read");
  expect(posts()[1]).toContain("1 turn cut");
});
test("unreadable cuts are recovered after a second restart, once per cut", async () => {
  await relaunched([]);
  t3State(state, [{ id: "work", runs: [cut(start + minute)] }, { id: "recovered", runs: [cut(start + 2 * minute + 1000, "Server restarted")] }]);
  const unreadable = deps({ cuts: () => { throw Error("unreadable"); } });
  restart(2); await pass(unreadable);
  restart(12); await pass(unreadable);
  restart(22); await pass(deps());
  expect(sent).toEqual([]);
  now += WAIT_MS; await pass(deps()); await pass(deps());
  expect(sent.sort()).toEqual(["recovered", "work"]);
  expect(posts()[1]).toContain("could not read");
  expect(posts()[3]).toContain("2 cuts from earlier relaunches are still open");
  expect(json("wake-relaunch.json").pending).toBeUndefined();
});
test("the old memory and relaunch records carry both a pending and an already sent turn through upgrade", async () => {
  await relaunched([interrupted(), { ...interrupted(), id: "sent" }]);
  const old = { woken: {}, continued: { sent: { at: iso(start + WAIT_MS), relaunch: iso(start) } }, posted: { m4: iso(start), m1: null } };
  writeFileSync(join(dir, "wake-memory.json"), JSON.stringify(old));
  restart(7); await pass(deps());
  expect(sent).toEqual([]);
  now = start + 7 * minute + WAIT_MS; await pass(deps());
  expect(sent).toEqual(["work"]);
  expect(json("wake-memory.json")).toMatchObject({ ...old, posted: { m4: iso(start + 7 * minute), m1: null } });
});

test("all wake event sequences through length five send once when eligible and never after Stop", async () => {
  // Branch from the same first pass. Cache reads of the three immutable SQLite fixtures, never pass decisions.
  serves = false;
  await relaunched([interrupted()]);
  const snapshots = ["open", "stop", "continued"].map(kind => {
    const t = interrupted();
    if (kind === "stop") t.runs[0]!.stop = true;
    if (kind === "continued") t.runs.push({ status: "running", at: start + minute, continues: 1 });
    t3State(state, [t]);
    return { cut: cutThreads(state, start - hour, start)[0]!, result: outcome(state, t.id, 1) };
  });
  const files = ["relaunch", "memory", "status"].map(name => join(dir, "wake-" + name + ".json"));
  const initial = Object.fromEntries(files.map(f => [f, readFileSync(f, "utf8")]));
  type Step = [event: string, minutes: number];
  const choices: Step[] = ["restart", "pass", "T3", "serves", "fail", "Stop"].map(event => [event, 6]);
  let count = 0;
  async function visit(events: string[], saved: Record<string, string>, serverAt: number, attempted: boolean, time: number, steps?: Step[]) {
    if (events.length === 5) return;
    for (const [event, minutes] of steps ? steps.slice(0, 1) : choices) {
      count++;
      const path = [...events, event], at = time + minutes * minute;
      if (event !== "pass" && event !== "fail" && event !== "unreadable") {
        await visit(path, saved, event === "restart" ? at : serverAt, attempted, at, steps?.slice(1));
        continue;
      }
      const stopped = path.includes("Stop"), resumed = path.includes("T3");
      const { cut, result } = snapshots[stopped ? 1 : resumed ? 2 : 0]!;
      now = at; serves = path.includes("serves");
      for (const file of files) writeFileSync(file, saved[file]!);
      const next = { ...saved };
      let calls = 0;
      await pass(deps({
        other: undefined, server: () => ({ pid: 202, startedAt: iso(serverAt) }),
        cuts: previous => {
          if (event === "unreadable") throw Error("unreadable");
          return cut.cutAt >= previous ? [cut] : [];
        }, threads: () => [], outcome: () => result,
        save: (file, text) => { next[file] = text; },
        send: async () => { calls++; if (event === "fail") throw Error("lost reply"); },
      }));
      const due = serves && !stopped && !resumed && !attempted && at - serverAt >= WAIT_MS;
      expect({ path, calls }).toEqual({ path, calls: due ? 1 : 0 });
      await visit(path, next, serverAt, attempted || calls > 0, at, steps?.slice(1));
    }
  }
  await visit([], initial, start, false, start);
  expect(count).toBe(9330);
  // One extra path checks the new server at four minutes and again at its five-minute deadline.
  await visit([], initial, start, false, start, [["serves", 6], ["restart", 1], ["pass", 4], ["pass", 1]]);
  expect(count).toBe(9334);
  const unseen = { ...initial, [files[1]!]: JSON.stringify({ ...JSON.parse(initial[files[1]!]!), open: {} }) };
  await visit([], unseen, start, false, start, [["unreadable", 1], ["restart", 1], ["serves", 1], ["pass", 4], ["pass", 1]]);
}, 30_000);
test("a new serving problem does not inherit the age of a resolved send", async () => {
  const t = interrupted();
  await relaunched([t]);
  now = start + 6 * minute;
  await pass(deps({ send: async () => { throw Error("lost reply"); } }));
  now = start + 119 * minute;
  expect((await pass(deps())).status.problemSince).toBe(iso(start + 6 * minute));
  now += minute;
  t.runs.push({ status: "running", at: now }); t3State(state, [t]);
  servingText = "{";
  const { status } = await pass(deps());
  expect(status).toMatchObject({ problem: "which models are served: unreadable", problemSince: iso(now) });
  expect(wakePart("M4", JSON.stringify(status), now)).toHaveProperty("skip");
  now += minute;
  expect((await pass(deps())).status.problemSince).toBe(status.problemSince);
});
test("a lost reply stays unconfirmed across passes and restarts until a later run", async () => {
  const t = interrupted();
  await relaunched([t]);
  now = start + 6 * minute;
  const failed = await pass(deps({ send: async id => { sent.push(id); throw Error("lost reply"); } }));
  expect(failed.status).toMatchObject({ problem: "t3 did not take a message", problemSince: iso(now), woke: 0 });
  const since = iso(now);
  now += minute;
  const next = await pass(deps());
  expect(next.status.problem).toBe(failed.status.problem);
  expect(json("wake-relaunch.json").relaunch.continued).toBe(0);
  restart(17);
  const late = await pass(deps());
  expect(late.status).toMatchObject({ problem: failed.status.problem, problemSince: since });
  expect(wakePart("M4", JSON.stringify(late.status), now)).toHaveProperty("wrong");
  t.runs.push({ status: "running", at: now }); t3State(state, [t]);
  expect((await pass(deps())).status).toMatchObject({ problem: null, problemSince: null });
  expect(sent).toEqual(["work"]);
});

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
  // An hour later the second cut is still unsafe. A different turn cut outside the hour is eligible.
  now += hour; await pass(deps()); expect(sent).toEqual(["t"]);
  restart(90);
  t3State(state, [{ id: "t", runs: [cut(start - 5000), cut(again - 1000), cut(start + 90 * minute - 1000)] }]);
  now += WAIT_MS; await pass(deps()); expect(sent).toEqual(["t", "t"]);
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
const refused = (at: number, began = at) => ({ status: "failed", at, began, ...shown[503]() });
function returns(...times: number[]) {
  const since = iso(times.at(-1)!);
  servingText = JSON.stringify({ ...serving(), models: { [opus]: { serves: true, since }, "claude-other": { serves: true, since } },
    outages: times.map(t => ({ model: opus, from: iso(t - 3 * minute), since: iso(t) })) });
}
for (const fails of [true, false]) {
  const result = fails ? "refused again" : "running";
  test(`newest return with the first agent ${result}: a peer from an older outage`, async () => {
    const a: Fixture = { id: "a", runs: [refused(start - 2 * minute)] }, b = { id: "b", runs: [refused(start - 2 * minute)] };
    now = start + minute; returns(start);
    t3State(state, [a]); await pass(deps());
    a.runs.push(refused(now + 1000));
    const second = start + 6 * minute;
    now = second; returns(start, second);
    t3State(state, [a, { ...b, snoozedUntil: second + 30_000 }]); await pass(deps());
    expect(sent).toEqual(["a", "a"]);
    a.runs.push(fails ? refused(now + 1000) : { status: "running", at: now });
    now += minute; returns(start, second);
    t3State(state, [a, b]);
    const r = await pass(deps());
    expect(sent.slice(2)).toEqual(fails ? [] : ["b"]);
    expect(r.verdicts.find(v => v.thread.id === "b")?.since).toBe(iso(start));
    expect(r.status.waiting).toBe(fails ? 2 : 1);
    now += minute; returns(start, second, now); await pass(deps());
    expect(sent.slice(2).sort()).toEqual(fails ? ["a", "b"] : ["b"]);
  });
  test(`newest return with the first agent ${result}: a restart cut and two other models`, async () => {
    const a: Fixture = { id: "a", runs: [refused(start - 2 * minute)] };
    await pass(deps());
    now = start + minute; runs(202, start); alive = [202]; returns(start);
    t3State(state, [a]); await pass(deps());
    expect(sent).toEqual(["a"]);
    a.runs.push(fails ? refused(now + 1000) : { status: "running", at: now });
    t3State(state, [a, interrupted(), { ...interrupted(), id: "other", model: "claude-other" },
      { ...interrupted(), id: "direct", model: "gpt-6" }]);
    now += WAIT_MS; returns(start);
    const r = await pass(deps());
    expect(sent.slice(1).sort()).toEqual(fails ? ["direct", "other"] : ["direct", "other", "work"]);
    expect(r.status.waiting).toBe(fails ? 2 : 0);
    expect(r.cuts.find(v => v.thread.id === "work")).toMatchObject({ kind: "due", wake: !fails });
    now += minute; returns(start, now); await pass(deps());
    expect(sent.filter(id => id === "work")).toHaveLength(1);
  });
}
async function failedWake(after = 1000) {
  const a: Fixture = { id: "a", runs: [refused(start - 2 * minute)] };
  now = start; returns(start);
  now += after - 1000; // The local clock can lag the controller's.
  t3State(state, [a]); await pass(deps());
  expect(sent).toEqual(["a"]);
  a.runs.push(refused(start + after));
  return a;
}
test("failed wake: a cut three days later is continued before its 48 hours expire", async () => {
  const a = await failedWake();
  const boot = start + 72 * hour;
  now = boot + WAIT_MS; runs(202, boot); alive = [202];
  t3State(state, [a, { id: "work", runs: [cut(boot - 1000)] }]);
  const steady = () => JSON.stringify({ ...serving(), models: { [opus]: { serves: true, since: iso(start) } } });
  servingText = steady(); await pass(deps());
  now = boot + 49 * hour; servingText = steady(); await pass(deps());
  expect(sent).toEqual(["a", "work"]);
});
test("failed wake: a separate short refusal can wake after 90 hours without another outage", async () => {
  const a = await failedWake();
  now = start + 90 * hour;
  servingText = JSON.stringify({ ...serving(), models: { [opus]: { serves: true, since: iso(start) } } });
  t3State(state, [a, { id: "b", runs: [refused(start + minute)] }]);
  await pass(deps());
  expect(sent).toEqual(["a", "b"]);
});
test("failed wake: only peers on the same return stay held at 15 minutes on the controller clock", async () => {
  const a = await failedWake();
  runs(202, start); alive = [202];
  t3State(state, [a, interrupted(), { id: "same", runs: [refused(start - minute)] }, { id: "later", runs: [refused(start + minute)] }]);
  now = start + 15 * minute + 999; returns(start);
  now += 5000; // Local time has already passed the deadline.
  const held = await pass(deps());
  expect(held.status.waiting).toBe(4);
  expect(sent).toEqual(["a"]);
  now = start + 15 * minute + 1000; returns(start); now += 5000;
  await pass(deps());
  expect(sent.slice(1).sort()).toEqual(["later", "work"]);
  now += minute; returns(start, now); await pass(deps());
  expect(sent.slice(3).sort()).toEqual(["a", "same"]);
});
test("failed wake: five seconds behind the hub still holds peers until a new return", async () => {
  const a = await failedWake(-5000);
  t3State(state, [a, { id: "b", runs: [refused(start - minute)] }]);
  now += minute; returns(start);
  const r = await pass(deps());
  expect(sent).toEqual(["a"]);
  expect(r.status).toMatchObject({ waiting: 2, unsure: 0 });
  now += 5 * minute; returns(start, now); await pass(deps());
  expect(sent.slice(1).sort()).toEqual(["a", "b"]);
});
test("failed wake: one unreadable outcome leaves only that attempt unconfirmed", async () => {
  const a = parked("a");
  t3State(state, [a]); await pass(deps({ send: async () => { throw Error("lost"); } }));
  t3State(state, [a, parked("b")]);
  const r = await pass(deps({ outcome: () => { throw Error("unreadable"); } }));
  expect(sent).toEqual(["b"]);
  expect(r.unconfirmed).toEqual(["a"]);
  expect(r.status.problem).toBe("T3 state unreadable");
});
test("newest return: a full fifteen minutes of service does not hold a restart cut", async () => {
  const a: Fixture = { id: "a", runs: [refused(start - 2 * minute)] };
  await pass(deps());
  now = start + minute; runs(202, start); alive = [202]; returns(start);
  t3State(state, [a]); await pass(deps());
  a.runs.push(refused(now + 15 * minute, now));
  now += 16 * minute; returns(start);
  t3State(state, [a, interrupted()]); await pass(deps());
  expect(sent).toEqual(["a", "work"]);
});
test("newest return releases peers even when the previous return and refusal had the same timestamp", async () => {
  const a: Fixture = { id: "a", runs: [refused(start - 2 * minute)] };
  now = start; returns(start); t3State(state, [a]); await pass(deps());
  a.runs.push(refused(start));
  t3State(state, [a, { id: "b", runs: [refused(start - minute)] }]);
  now += minute; returns(start); await pass(deps());
  expect(sent).toEqual(["a"]);
  now += minute; returns(start, now); await pass(deps());
  expect(sent.slice(1).sort()).toEqual(["a", "b"]);
});
for (const fails of [true, false]) test(`newest return: the first wake is ${fails ? "refused" : "running"} before the next send`, async () => {
  const peers = ["a", "b"].map((id): Fixture => ({ id, runs: [refused(start - 2 * minute)] }));
  now = start + minute; returns(start); t3State(state, peers);
  await pass(deps({ send: async id => {
    sent.push(id);
    peers.find(t => t.id === id)!.runs.push(fails ? refused(now) : { status: "running", at: now });
    t3State(state, peers);
  } }));
  expect(sent).toHaveLength(fails ? 1 : 2);
});
test("newest return: unreadable refusals delay only cuts that need the hub", async () => {
  await relaunched([interrupted(), { ...interrupted(), id: "direct", model: "gpt-6" }]);
  now = start + WAIT_MS;
  const r = await pass(deps({ threads: () => { throw Error("unreadable"); } }));
  expect(r.status.problem).toBe("T3 state unreadable");
  expect(sent).toEqual(["direct"]);
  await pass(deps()); expect(sent).toEqual(["direct", "work"]);
});

for (const key of ["woken", "continued", "posted"]) test(`damaged wake memory: an array cannot guard ${key}`, async () => {
  t3State(state, [parked("waiting")]);
  const file = join(dir, "wake-memory.json");
  const damaged = JSON.stringify({ woken: {}, continued: {}, posted: {}, [key]: [] });
  writeFileSync(file, damaged);
  expect((await pass(deps())).status.problem).toBe("wake memory unreadable");
  expect(sent).toEqual([]);
  expect(readFileSync(file, "utf8")).toBe(damaged);
});

for (const kind of ["truncated", "unknown version"]) test(`damaged relaunch record: ${kind} waits for repair`, async () => {
  await relaunched([interrupted()]);
  const file = join(dir, "wake-relaunch.json"), intact = readFileSync(file, "utf8");
  const damaged = kind === "truncated" ? intact.slice(0, -2) : JSON.stringify({ ...JSON.parse(intact), version: 2 });
  const open = json("wake-memory.json").open;
  expect(open.work).toBeDefined();
  writeFileSync(file, damaged);
  now = start + WAIT_MS;
  t3State(state, [interrupted(), parked("waiting")]);
  const problems = [];
  for (let i = 0; i < 3; i++, now += minute) problems.push((await pass(deps())).status.problem);
  expect(problems).toEqual(Array(3).fill("relaunch record unreadable"));
  expect(readFileSync(file, "utf8")).toBe(damaged);
  expect(json("wake-memory.json").open).toEqual(open);
  expect(sent).toEqual(["waiting"]);
  writeFileSync(file, intact);
  expect((await pass(deps())).status.problem).toBeNull();
  now += minute; await pass(deps());
  expect(sent).toEqual(["waiting", "work"]);
});
/** T3 settles a delegated child by itself as soon as its parent has the result, also when that result is "failed". */
const lead: Fixture = { id: "lead", runs: [{ status: "completed", at: start - 5 * hour }] };
test("a delegated child that T3 itself settled after the refusal is woken; one that somebody settled is not", async () => {
  const settled = (id: string, settledBy: Fixture["settledBy"], o: Partial<Fixture> = {}): Fixture => ({ ...parked(id), parent: "lead", settled: true, settledBy, ...o });
  t3State(state, [lead, settled("by-t3", ["T3"]), settled("by-t3-again", ["somebody", "T3"]), settled("from-the-other-mac", ["T3", "somebody, refused"], { parent: undefined, from: { remoteParent: "far" } }),
    settled("by-somebody", ["somebody"]), settled("by-both", ["T3", "somebody"]), settled("nobody-knows", []),
    // T3 settles other threads for their age or a merged pull request: that work is over.
    settled("no-child", ["T3"], { parent: undefined })]);
  const r = await pass(deps());
  expect(sent.sort()).toEqual(["by-t3", "by-t3-again", "from-the-other-mac"]);
  expect(r.verdicts.filter(v => !v.wake).map(v => [v.thread.id, v.reason]).sort()).toEqual(["by-both", "by-somebody", "no-child", "nobody-knows"].map(id => [id, "settled"]));
});
test("a delegated child that a relaunch cut, and that T3 then settled itself, goes on too", async () => {
  await relaunched([lead, { id: "by-t3", parent: "lead", settled: true, settledBy: ["T3"], runs: [cut(start - 5000)] }, { id: "by-somebody", parent: "lead", settled: true, runs: [cut(start - 5000)] }]);
  now = start + WAIT_MS + 1000; await pass(deps()); expect(sent).toEqual(["by-t3"]);
});
test("a dry run prints every candidate and sends, posts and writes nothing", async () => {
  await pass(deps());
  t3State(state, [parked("asleep"), { ...parked("mine"), createdBy: "user" }, { ...parked("typed"), from: "outside" }, { id: "cut", runs: [cut(start - 5000)] }]);
  runs(202, start); alive = [202]; now = start + WAIT_MS + 1000;
  const files = ["wake-memory.json", "wake-status.json", "wake-relaunch.json"], before = files.map(f => readFileSync(join(dir, f), "utf8"));
  const text = describe(await pass(deps({ dryRun: true }))).join("\n");
  expect(text).toMatch(/^POST .*RELAUNCHED on M4/m);
  expect(text).toMatch(/^WAKE .*cut /m); expect(text).toMatch(/^WAKE .*asleep/m); expect(text).toMatch(/^leave .*mine .*the owner's own thread$/m);
  expect(text).toMatch(/^WAKE .*asleep .*\(launched by an agent here\)/m); expect(text).toMatch(/^leave .*typed .*\(started with the t3 command line or another app\)  T3 does not say whether/m);
  expect(text).toContain("2 to wake, 2 left alone, 2 of them for a person to continue");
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
test("a relaunch and a return in one pass share the three messages", async () => {
  const refused = (id: string): Fixture => ({ id, runs: [{ status: "failed", at: start - hour, ...shown[401]() }] }), c = { runs: [cut(start - 5000)] };
  const threads = [{ id: "cut1", ...c }, { id: "cut2", ...c }, refused("r1"), refused("r2"), refused("r3")];
  serves = false; await relaunched(threads); serves = true; now = start + WAIT_MS + 1000;
  const dry = await pass(deps({ dryRun: true })); expect([...dry.cuts, ...dry.verdicts].filter(v => v.wake)).toHaveLength(3);
  expect((await pass(deps())).status.woke).toBe(3); expect(sent.sort()).toEqual(["cut1", "cut2", "r1"]);
  now += minute; await pass(deps()); expect(sent.slice(3).sort()).toEqual(["r2", "r3"]);
  // The relaunch alone takes all three.
  sent = []; rmSync(join(dir, "wake-memory.json")); t3State(state, [...threads, { id: "cut3", ...c }]); now += minute; await pass(deps());
  expect(sent.sort()).toEqual(["cut1", "cut2", "cut3"]);
});
test("a thread T3 goes on with itself between two looks gets no second message", async () => {
  const wait = "1h1m0s", at = now - hour, refused = { status: "failed", at, ...shown[429](`All credentials for model ${opus} are cooling down via provider claude (retry after ${wait})`) };
  const parked: Fixture = { id: "t", recovery: { snooze: true, autoResume: true }, snoozedUntil: at + 61 * minute, runs: [refused] };
  t3State(state, [parked]); expect((await pass(deps())).status).toMatchObject({ woke: 0, waiting: 1 });
  now += minute + 5000; await pass(deps());
  t3State(state, [{ ...parked, runs: [refused, { status: "running", at: now }] }]); now += minute; expect((await pass(deps())).status.waiting).toBe(0);
  expect(sent).toEqual([]);
});
test("the exclude list in the config replaces the default", async () => {
  t3State(state, [{ ...parked("t"), title: "coach" }, { ...parked("u"), project: "secret work" }]);
  writeFileSync(join(dir, "wake.json"), JSON.stringify({ inbox, exclude: [{ project: "Secret Work" }] }));
  await pass(deps()); expect(sent).toEqual(["t"]);
});
test("a refused thread that somebody stopped gets nothing: stopped itself after a 429 or a 401, or through its parent", async () => {
  const refused = (status: 401 | 429, stop = false) => ({ status: "failed", at: now - hour, stop, ...shown[status]() });
  t3State(state, [{ id: "after-429", runs: [refused(429, true)] }, { id: "after-401", runs: [refused(401, true)] },
    { id: "parent", runs: [{ status: "interrupted", at: now - hour, stop: true }] }, { id: "child", parent: "parent", runs: [refused(401)] }, { id: "control", runs: [refused(429)] }]);
  const { status } = await pass(deps());
  expect(sent).toEqual(["control"]); expect(status).toMatchObject({ problem: null, waiting: 1, unsure: 0 });
});
test("T3 was closed while the account came back: waiting is counted from when it runs again, so the live check gives the job its time", async () => {
  await pass(deps()); alive = []; t3State(state, [parked("t")]);
  for (const end = now + 3 * hour; now < end;) { now += minute; expect((await pass(deps())).status).toMatchObject({ t3: false, upSince: null }); }
  alive = [101]; now += minute; const text = () => readFileSync(join(dir, "wake-status.json"), "utf8");
  const opened = now, first = await pass(deps({ send: async () => { throw Error("no answer"); } }));
  expect(first.status).toMatchObject({ waiting: 1, waitingSince: iso(opened), upSince: iso(opened) });
  expect(wakePart("M4", JSON.stringify({ ...first.status, problem: null, problemSince: null }), now)).toBe("ok");
  // It never goes on: then it is red after all.
  while (now < opened + 12 * minute) { now += minute; await pass(deps()); }
  expect(wakePart("M4", text(), now)).toEqual({ cause: "M4 threads", wrong: "1 agent thread on the M4 still stopped by the hub's refusal, 12 min after an account serves again" });
});
test("a t3 program that never started sent nothing, so the thread gets its message once the program is back", async () => {
  t3State(state, [parked("t")]); writeFileSync(join(dir, "wake-memory.json"), JSON.stringify({ woken: {}, continued: {}, posted: {} }));
  const r = await pass(deps({ send: async () => { throw new NotStarted(); } }));
  expect(r.status).toMatchObject({ woke: 0, waiting: 1, problem: "t3 could not be started" }); expect(json("wake-memory.json").woken).toEqual({});
  now += minute; await pass(deps()); expect(sent).toEqual(["t"]); expect(json("wake-memory.json").woken.t).toBeDefined();
  now += minute; await pass(deps()); expect(sent).toEqual(["t"]);
});
test("the real job tells a missing t3 program from one that ran and failed", async () => {
  now = Date.now(); const base = join(dir, "t3"); state = join(base, "userdata/statev2.sqlite"); mkdirSync(join(base, "userdata"), { recursive: true });
  t3State(state, [parked("t")]); writeFileSync(join(base, "userdata/server-runtime.json"), JSON.stringify({ version: 1, pid: process.pid, startedAt: iso(now - 10 * hour) }));
  writeFileSync(join(dir, "serving.json"), JSON.stringify({ ...serving(), models: { [opus]: { serves, since: iso(now - 9 * hour) } } }));
  const run = async (t3: string) => {
    const p = Bun.spawn([process.execPath, "src/wake/main.ts"], { stdout: "ignore", stderr: "ignore", env: childEnv({ HOME: dir, TOKENLAYER_MACHINE: "m1", TOKENLAYER_WAKE_DIR: dir,
      TOKENLAYER_WAKE_T3_BASE: base, TOKENLAYER_WAKE_T3: t3, TOKENLAYER_SERVING_FILE: join(dir, "serving.json") }) });
    await p.exited; return [json("wake-status.json").problem, Object.keys(json("wake-memory.json").woken)];
  };
  expect(await run(join(dir, "no-such-t3"))).toEqual(["t3 could not be started", []]);
  expect(await run("/usr/bin/false")).toEqual(["t3 did not take a message", ["t"]]);
});
