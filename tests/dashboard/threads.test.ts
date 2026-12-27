// V4 Routing: Top threads are named by their T3 thread title, read READ-ONLY from this Mac's T3 state. A missing or
// unreadable state file means "no title" (a session label), never a page error; a WAL file without its sidecars is still
// read through the immutable fallback (#241's openWorkspaceDb).
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readT3Threads, t3ThreadSource, threadName, type SessionRow, type T3Thread } from "../../src/dashboard/threads";
import { test as clickHouseTest } from "../support/clickhouse-gate";
import { startLocalClickHouse } from "../../src/lib/local-clickhouse";
import { applySchema } from "../../src/lib/schema";
import { m4ThreadSource } from "../../src/dashboard/m4-threads";
import { recentDay } from "../support/recent-day";
import { sessionsSQL } from "../../src/dashboard/advice";
import { createHandler, whoWords } from "../../src/dashboard/server";
import { fakeHub } from "../fable/fixtures";
import { labelHash } from "../../src/lib/hash";

const dirs: string[] = [], locked: string[] = [];
afterEach(() => {
  for (const d of locked.splice(0)) chmodSync(d, 0o755);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const SID = "733eb701-fb46-4f95-8597-952e5e80cf4d";

function t3State(opts: { wal?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "t3-threads-#?-"));
  dirs.push(dir);
  const path = join(dir, "statev2.sqlite"), db = new Database(path);
  if (opts.wal) db.run("PRAGMA journal_mode=WAL");
  db.run("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, title TEXT, deleted_at TEXT, payload_json TEXT)");
  db.run("CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT, thread_id TEXT, driver TEXT, payload_json TEXT)");
  const bind = (thread: string, title: string, session: string, driver = "claudeAgent", deleted: string | null = null) => {
    db.run("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, '{}')", [thread, title, deleted]);
    db.run("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)",
      ["p:" + thread, thread, driver, JSON.stringify({ nativeThreadRef: { driver, nativeId: session, strength: "strong" } })]);
  };
  bind("thread:lead", "Tokenlayer lead: dashboard v2", SID);
  bind("thread:codex", "A Codex thread", "codex-session", "codex");
  bind("thread:gone", "Deleted thread", "deleted-session", "claudeAgent", "yesterday");
  bind("thread:blank", "  ", "blank-session");
  return { dir, path, db };
}

test("the M1's T3 state maps each Claude session to its thread, titled or not, deleted or not (Claude threads only)", () => {
  const f = t3State();
  f.db.close();
  const map = readT3Threads(f.path);
  expect(Object.fromEntries(map)).toEqual({
    [SID]: { threadId: "thread:lead", title: "Tokenlayer lead: dashboard v2" },
    "deleted-session": { threadId: "thread:gone", title: "Deleted thread", deleted: true },
    "blank-session": { threadId: "thread:blank", title: null }, // a blank title is no title, not "not a T3 thread"
  });
  expect(map.has("codex-session")).toBe(false);
});

test("R-247-codex #2: a T3 binding with no title keeps its thread id to copy; only an absent binding is 'not a T3 thread'", () => {
  const f = t3State();
  f.db.run("INSERT INTO orchestration_v2_projection_threads VALUES ('thread:gone-blank', '', 'yesterday', '{}')");
  f.db.run("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('p:gb', 'thread:gone-blank', 'claudeAgent', ?)",
    [JSON.stringify({ nativeThreadRef: { driver: "claudeAgent", nativeId: "gone-blank-session" } })]);
  f.db.close();
  const map = readT3Threads(f.path);
  const name = (session_id: string, project = "tokenlayer") => threadName({ session_id, machine: "m1", harness: "claude", project }, map);
  // Existing, not deleted, whitespace title: a session label, the T3 thread id as the copy target.
  expect(name("blank-session")).toEqual({ title: "M1 · tokenlayer", where: "T3 thread on the M1, no title yet", t3: true,
    threadId: "thread:blank", copy: { value: "thread:blank", kind: "thread" } });
  expect(name("blank-session", "").title).toBe("M1 session blank-se"); // no folder: the short id keeps rows apart
  // Deleted in T3 but still sending requests: still its T3 thread.
  expect(name("gone-blank-session")).toEqual({ title: "M1 · tokenlayer", where: "T3 thread on the M1, deleted in T3", t3: true,
    threadId: "thread:gone-blank", copy: { value: "thread:gone-blank", kind: "thread" } });
  expect(name("deleted-session")).toMatchObject({ title: "Deleted thread", where: "tokenlayer, on the M1, deleted in T3",
    copy: { value: "thread:gone", kind: "thread" } });
  // Truly absent from the M1's readable state: the only case that says "not a T3 thread".
  expect(name("no-binding")).toMatchObject({ where: "on the M1, not a T3 thread", t3: false, copy: { value: "no-binding", kind: "session" } });
});

clickHouseTest("a session with any row that names its folder is labelled by it ('M4 · <project>', not 'M4 session <id>')", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  try {
    await ch.client.exec(`INSERT INTO tokenlayer.proxy_usage (ts, provider, session_id)
      SELECT now(), 'claude', 'synthetic'`);
    await ch.client.exec(`INSERT INTO tokenlayer.session_events (ts, session_id, machine, harness, byte_offset, project, cwd)
      SELECT now() - INTERVAL 2 MINUTE, 'synthetic', 'm4', 'claude', 1, 'repo', '/x/repo'
      UNION ALL SELECT now() - INTERVAL 1 MINUTE, 'synthetic', 'm4', 'claude', 2, '', ''`);
    for (const hours of [3, 24]) {
      const [row] = await ch.client.queryJSON<SessionRow & { cwd: string }>(sessionsSQL(hours));
      expect(row).toMatchObject({ project: "repo", cwd: "/x/repo" });
      expect(threadName(row, null).title).toBe("M4 · repo");
    }
  } finally { await ch.stop(); }
}, 40_000);

test("a session bound twice keeps its live, titled binding over a deleted or blank one", () => {
  const f = t3State();
  const bind = (thread: string, title: string, deleted: string | null) => {
    f.db.run("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, '{}')", [thread, title, deleted]);
    f.db.run("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, 'claudeAgent', ?)",
      ["p:" + thread, thread, JSON.stringify({ nativeThreadRef: { driver: "claudeAgent", nativeId: "twice" } })]);
  };
  bind("thread:old", "Old title", "yesterday");
  bind("thread:new", "", null);
  bind("thread:best", "Live title", null);
  bind("thread:later-blank", " ", null);
  f.db.close();
  expect(readT3Threads(f.path).get("twice")).toEqual({ threadId: "thread:best", title: "Live title" });
});

test("the read never writes: no sidecar or journal appears beside a rollback-journal state file", () => {
  const f = t3State();
  f.db.close();
  const before = readdirSync(f.dir).sort(), bytes = readFileSync(f.path);
  readT3Threads(f.path);
  expect(readdirSync(f.dir).sort()).toEqual(before);
  expect(readFileSync(f.path).equals(bytes)).toBe(true);
});

test("a closed WAL state file without its -wal/-shm sidecars is still read, through the immutable fallback", () => {
  const f = t3State({ wal: true });
  f.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  f.db.close();
  // Bun can keep the sidecars after close; remove only this checkpointed fixture's own (as #241's closeWal does).
  for (const s of ["-wal", "-shm"]) { rmSync(f.path + s, { force: true }); expect(existsSync(f.path + s)).toBe(false); }
  expect([...readFileSync(f.path).subarray(18, 20)]).toEqual([2, 2]); // still a WAL-mode file
  // The sidecars must be unavailable, not merely absent: Linux's bundled SQLite lets a read-only open CREATE a missing
  // -shm in a writable folder (CI at 5b5fcd2), which is neither the fallback nor read-only. A read-only folder is the
  // condition on every platform: the normal open cannot make its -shm, so only the immutable open can read the file.
  chmodSync(f.dir, 0o555);
  locked.push(f.dir);
  expect(readT3Threads(f.path).get(SID)?.title).toBe("Tokenlayer lead: dashboard v2");
  expect(readdirSync(f.dir).sort()).toEqual(["statev2.sqlite"]); // no -wal or -shm left behind
});

test("missing or corrupt T3 state: no titles (null) and no error; a read is cached for 60 s", () => {
  const f = t3State();
  f.db.close();
  let clock = 0;
  const missing = join(f.dir, "nowhere.sqlite");
  expect(t3ThreadSource(missing, 60_000, () => clock)()).toBe(null);
  expect(existsSync(missing)).toBe(false); // a read-only open never creates the file
  const corrupt = join(f.dir, "corrupt.sqlite");
  writeFileSync(corrupt, "not a database");
  expect(t3ThreadSource(corrupt, 60_000, () => clock)()).toBe(null);
  const source = t3ThreadSource(f.path, 60_000, () => clock);
  expect(source()?.get(SID)?.title).toBe("Tokenlayer lead: dashboard v2");
  const db = new Database(f.path);
  db.run("UPDATE orchestration_v2_projection_threads SET title = 'Renamed' WHERE thread_id = 'thread:lead'");
  db.close();
  clock = 59_000;
  expect(source()?.get(SID)?.title).toBe("Tokenlayer lead: dashboard v2"); // still the cached read
  clock = 60_000;
  expect(source()?.get(SID)?.title).toBe("Renamed");
});

const threads = new Map<string, T3Thread>([[SID, { threadId: "thread:lead", title: "Tokenlayer lead: dashboard v2" }]]);
test("names: an M1 title where T3 has one; a session label for the M4; only the M1's state can say 'not a T3 thread'", () => {
  expect(threadName({ session_id: SID, machine: "m1", harness: "claude", project: "tokenlayer" }, threads)).toEqual({
    title: "Tokenlayer lead: dashboard v2", where: "tokenlayer, on the M1", t3: true, threadId: "thread:lead",
    copy: { value: "thread:lead", kind: "thread" } }); // the shipper said "claude", T3 knows the thread: the title wins
  expect(threadName({ session_id: "s-m1", machine: "m1", harness: "claude", project: "tokenlayer" }, threads)).toEqual({
    title: "Claude Code in tokenlayer", where: "on the M1, not a T3 thread", t3: false, threadId: null,
    copy: { value: "s-m1", kind: "session" } });
  expect(threadName({ session_id: "s-m1", machine: "m1", harness: "t3", project: "tokenlayer" }, null)).toEqual({
    title: "M1 · tokenlayer", where: "on the M1, T3 titles unavailable", t3: false, threadId: null,
    copy: { value: "s-m1", kind: "session" } }); // state unreadable: a label, and no claim either way
  expect(threadName({ session_id: "s-m4", machine: "m4", harness: "t3", project: "orchestrator" }, threads)).toEqual({
    title: "M4 · orchestrator", where: "T3 thread on the M4, M4 titles unavailable", t3: true, threadId: null, copy: { value: "s-m4", kind: "session" } });
  expect(threadName({ session_id: "s-cc", machine: "m4", harness: "claude", project: "voicelayer" }, threads)).toMatchObject({
    title: "M4 · voicelayer", where: "on the M4, M4 titles unavailable", t3: false, copy: { value: "s-cc", kind: "session" } });
  expect(threadName({ session_id: "3f2a9c1e-0000", machine: "m4", harness: "claude", project: "" }, threads)).toMatchObject({
    title: "M4 session 3f2a9c1e", where: "on the M4, M4 titles unavailable" }); // no folder: the short id keeps rows apart
  expect(threadName({ session_id: "abcdef12-0000", machine: null }, threads)).toMatchObject({
    title: "Claude session abcdef12", where: "no Mac or folder recorded", copy: { value: "abcdef12-0000", kind: "session" } });
  expect(threadName({ session_id: "" }, threads)).toMatchObject({ title: "Requests with no session id", copy: null });
});

test("/api/sessions names each row; an unreadable T3 state gives session labels, not an error", async () => {
  const row = (session_id: string, machine: string) => ({ session_id, machine, harness: "t3", project: "tokenlayer",
    credentials: [labelHash("a")], requests: 1, tokens: 10, output_tokens: 1, fable_tokens: 0, fable_pct: 0 });
  const make = (t3Threads: () => Map<string, T3Thread> | null) => createHandler({ logins: ["owner"], origin: "https://dash.test",
    secret: "s", hub: fakeHub() as any, ch: { queryJSON: async () => [row(SID, "m1"), row("other", "m4")] as any }, t3Threads, m4Threads: () => ({ threads: null }) });
  const get = async (h: ReturnType<typeof make>, window = "3h") =>
    (await h(new Request("https://dash.test/api/sessions?window=" + window, { headers: { "Tailscale-User-Login": "owner" } }))).json();
  const named = await get(make(() => threads));
  expect(named.window).toBe("3h");
  expect((await get(make(() => threads), "24h")).window).toBe("24h");
  expect(named.rows.map((r: any) => r.name.title)).toEqual(["Tokenlayer lead: dashboard v2", "M4 · tokenlayer"]);
  expect(named.rows[0].accountLabels).toEqual(["a"]);
  const dir = mkdtempSync(join(tmpdir(), "t3-none-"));
  dirs.push(dir);
  const unread = await get(make(t3ThreadSource(join(dir, "statev2.sqlite"))));
  expect(unread.rows.map((r: any) => [r.name.title, r.name.where])).toEqual([["M1 · tokenlayer", "on the M1, T3 titles unavailable"],
    ["M4 · tokenlayer", "T3 thread on the M4, M4 titles unavailable"]]);
});

test("/api/sessions joins private M4 titles by session and falls back when the snapshot is unusable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m4-thread-titles-"));
  dirs.push(dir);
  const path = join(dir, "threads-m4.json");
  let now = Date.parse(`${recentDay(0)}T12:00:00Z`);
  const when = new Date(now).toISOString();
  const row = (session_id: string, machine: string) => ({ session_id, machine, harness: "claude", project: "fixture",
    credentials: [], requests: 1, tokens: 10 });
  const handler = createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "s",
    hub: fakeHub() as any, ch: { queryJSON: async () => [row(SID, "m4"), row("second", "m4"), row(SID, "m1")] as any },
    t3Threads: () => threads, m4Threads: m4ThreadSource(path, () => now) });
  const get = async () => {
    // A forced read skips #252's response cache, so this exercises the M4 title source's own cache and clock.
    const res = await handler(new Request("https://dash.test/api/sessions",
      { headers: { "Tailscale-User-Login": "owner", "X-Tokenlayer-Refresh": "1" } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    return (await res.json()).rows.map((r: any) => r.name);
  };
  expect((await get())[0]).toMatchObject({ title: "M4 · fixture", where: "on the M4, M4 titles unavailable" });
  writeFileSync(path, JSON.stringify({ observed_at: when, sessions: {
    [SID]: { threadId: "thread:sky", title: "Sky sample" },
    second: { threadId: "thread:lake", title: "Lake\u0000 sample", deleted: true },
  } }), { mode: 0o600 });
  expect((await get())[0].title).toBe("M4 · fixture"); // Missing-file result is cached as well.
  now += 60_000;
  const named = await get();
  expect(named[0]).toMatchObject({ title: "Sky sample", where: "fixture, on the M4",
    copy: { value: "thread:sky", kind: "thread" } });
  expect(named[1]).toMatchObject({ title: "Lake sample", where: "fixture, on the M4, deleted in T3",
    copy: { value: "thread:lake", kind: "thread" } });
  expect(named[2]).toMatchObject({ threadId: "thread:lead" });
  now += 86400_000;
  expect((await get())[0]).toMatchObject({ title: "M4 · fixture", where: `on the M4, M4 titles last sent ${when}`,
    copy: { value: SID, kind: "session" } });
  for (const invalid of ["{broken", JSON.stringify({ observed_at: new Date(now).toISOString(),
    sessions: { [SID]: { threadId: "thread:sky", title: { private: "sample" } } } })]) {
    writeFileSync(path, invalid);
    now += 60_000;
    expect((await get())[0]).toMatchObject({ title: "M4 · fixture", where: "on the M4, M4 titles unavailable" });
  }
});

test("the log's who: the viewer from this page, the controller, and anything else named plainly", () => {
  expect(whoWords("owner", ["owner"])).toBe("you, from this page");
  expect(whoWords(undefined, ["owner"])).toBe("the controller");
  expect(whoWords("", ["owner"])).toBe("the controller");
  expect(whoWords("proof", ["owner"])).toBe("a proof run");
  expect(whoWords("someone-else", ["owner"])).toBe("someone-else");
});
