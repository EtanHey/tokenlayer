import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { shipOnce, type ShipOptions } from "../../src/ship/ship";
import { loadState } from "../../src/ship/state";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  fs.mkdirSync(".local", { recursive: true });
  const dir = fs.mkdtempSync(join(process.cwd(), ".local/idle-"));
  dirs.push(dir);
  const rows: unknown[] = [];
  let time = Date.now() + 5000;
  const opts: ShipOptions = {
    machine: "fixture", statePath: join(dir, "state"), roots: [], now: () => time,
    clickhouse: { async insert(_table: string, batch: unknown[]) { rows.push(...batch); } } as ShipOptions["clickhouse"],
    cache: {},
  };
  const add = (path: string) => {
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.appendFileSync(path, "{}\n");
  };
  return { dir, opts, add, rows, tick: () => time += 600_000 };
}

test("failed read delays only the affected Kiro session by one pass", async () => {
  const { dir, opts, add, rows } = fixture();
  const root = join(dir, "kiro"), logs: string[] = [];
  opts.log = line => logs.push(line);
  opts.roots = [{kind:"kiro", dir:root}];
  const messages = (id:string) => join(root, "project", id, "messages.jsonl");
  const meta = (id:string) => join(dirname(messages(id)), "session.json");
  for (const id of ["waiting","broken","absent"]) add(messages(id));
  fs.writeFileSync(meta("waiting"), "{");
  fs.mkdirSync(meta("broken"));
  await shipOnce(opts);
  expect(rows).toMatchObject([{session_id:"absent"}]);
  expect(loadState(opts.statePath).files[messages("waiting")]).toBeUndefined();
  fs.writeFileSync(meta("waiting"), JSON.stringify({workspacePaths:["/project"],modelId:"fixture"}));
  await shipOnce({...opts,cache:{},sinceMs:Date.now()+1000});
  expect(rows).toContainEqual(expect.objectContaining({session_id:"waiting",cwd:"/project",model:"fixture"}));
  expect(rows).toContainEqual(expect.objectContaining({session_id:"broken",cwd:"",model:""}));
  expect(logs.filter(line => line.includes("session.json"))).toHaveLength(2);
});

test("Kiro attribution replay keeps checkpoint details during a partial metadata write", async () => {
  const { dir, opts, add, rows } = fixture();
  const root = join(dir, "kiro"), session = join(root, "project/k");
  opts.roots = [{ kind: "kiro", dir: root }];
  opts.kiroT3StatePath = join(dir, "registry");
  add(join(session, "messages.jsonl"));
  const path = join(session, "session.json");
  fs.writeFileSync(path, JSON.stringify({workspacePaths:["/repo"], modelId:"fixture"}));
  await shipOnce(opts);
  const details = { session_id:"k", cwd:"/repo", model:"fixture" };
  expect(rows).toMatchObject([{ ...details, harness:"kiro" }]);
  fs.writeFileSync(path, "{");
  const db = new Database(opts.kiroT3StatePath);
  try {
    db.run("CREATE TABLE orchestration_v2_projection_provider_threads (driver TEXT, payload_json TEXT)");
    db.run("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('kiro', ?)",
      [JSON.stringify({nativeThreadRef:{nativeId:"k"}})]);
  } finally { db.close(); }
  await shipOnce(opts);
  expect(rows).toMatchObject([{ ...details, harness:"kiro" }, { ...details, harness:"t3" }]);
});

test("a missing registry costs one check and both sources recover next pass", async () => {
  const { dir, opts, add, rows } = fixture();
  add(join(dir, "cursor/repo/agent-transcripts/c/c.jsonl"));
  add(join(dir, "kiro/project/k/messages.jsonl"));
  opts.roots = [{ kind: "cursor", dir: join(dir, "cursor") }, { kind: "kiro", dir: join(dir, "kiro") }];
  const path = opts.cursorT3StatePath = opts.kiroT3StatePath = join(dir, "registry");
  const checks = spyOn(fs, "existsSync");
  try {
    await shipOnce(opts);
    const probes = checks.mock.calls.filter(([file]) => file === path).length;
    rows.length = 0;
    const db = new Database(path);
    db.run("CREATE TABLE projection_projects (workspace_root TEXT)");
    db.run("INSERT INTO projection_projects VALUES ('/repo')");
    db.run("CREATE TABLE orchestration_v2_projection_provider_threads (driver TEXT, payload_json TEXT)");
    db.run("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('kiro', ?)",
      [JSON.stringify({ nativeThreadRef: { nativeId: "k" } })]);
    db.close();
    await shipOnce(opts);
    expect(rows).toContainEqual(expect.objectContaining({ cwd: "/repo", session_id: "c" }));
    expect(rows).toContainEqual(expect.objectContaining({ harness: "t3", session_id: "k" }));
    expect(probes).toBe(1);
  } finally { checks.mockRestore(); }
});

test("an unreadable refresh discards the previous workspace even for unchanged files", async () => {
  const { dir, opts, add, rows } = fixture();
  const root = join(dir, "cursor");
  opts.roots = [{ kind: "cursor", dir: root }];
  const path = opts.cursorT3StatePath = join(dir, "registry");
  const db = new Database(path);
  db.run("CREATE TABLE projection_projects (workspace_root TEXT)");
  db.run("INSERT INTO projection_projects VALUES ('/repo')");
  db.close();
  const first = join(root, "repo/agent-transcripts/c/c.jsonl");
  const second = join(root, "repo/agent-transcripts/d/d.jsonl");
  add(first);
  await shipOnce(opts);
  fs.writeFileSync(path, "invalid");
  add(second);
  opts.files = [second];
  await shipOnce(opts);
  opts.files = [first];
  rows.length = 0;
  await shipOnce(opts);
  expect(rows).toContainEqual(expect.objectContaining({ cwd: "", session_id: "c" }));
});

test("a backward clock jump refreshes the registry", async () => {
  const { dir, opts, add, rows } = fixture();
  const root = join(dir, "cursor");
  opts.roots = [{ kind: "cursor", dir: root }];
  add(join(root, "repo/agent-transcripts/c/c.jsonl"));
  const path = opts.cursorT3StatePath = join(dir, "registry");
  const db = new Database(path);
  try {
    db.run("CREATE TABLE projection_projects (workspace_root TEXT)");
    await shipOnce(opts);
    db.run("INSERT INTO projection_projects VALUES ('/repo')");
    opts.now = () => 0;
    await shipOnce(opts);
    expect(rows).toContainEqual(expect.objectContaining({ cwd: "/repo" }));
  } finally { db.close(); }
});

test("a backward clock jump behind the folder timestamp forces a listing", async () => {
  const { dir, opts, add } = fixture();
  const root = join(dir, "root");
  opts.roots = [{ kind: "codex", dir: root }];
  add(join(root, "first.jsonl"));
  await shipOnce(opts);
  opts.now = () => 0;
  const lists = spyOn(fs, "readdirSync");
  try {
    await shipOnce(opts);
    expect(lists).toHaveBeenCalledTimes(1);
  } finally { lists.mockRestore(); }
});

test("idle pass skips listings and both SQLite opens, growth refreshes and late attribution replays", async () => {
  const { dir, opts, add, tick } = fixture();
  const cursor = join(dir, "cursor/repo/agent-transcripts/c/c.jsonl");
  const kiro = join(dir, "kiro/project/k/messages.jsonl");
  add(cursor);
  add(kiro);
  opts.roots = [{ kind: "cursor", dir: join(dir, "cursor") }, { kind: "kiro", dir: join(dir, "kiro") }];
  const path = opts.cursorT3StatePath = opts.kiroT3StatePath = join(dir, "registry");
  const db = new Database(path);
  db.run("CREATE TABLE projection_projects (workspace_root TEXT)");
  db.run("CREATE TABLE orchestration_v2_projection_provider_threads (driver TEXT, payload_json TEXT)");
  db.close();
  const lists = spyOn(fs, "readdirSync");
  const closes = spyOn(Database.prototype, "close");
  try {
    expect((await shipOnce(opts)).lines).toBe(2);
    expect([lists.mock.calls.length, closes.mock.calls.length]).toEqual([7, 2]);
    lists.mockClear();
    closes.mockClear();
    await shipOnce(opts);
    expect([lists.mock.calls.length, closes.mock.calls.length]).toEqual([0, 0]);
    const writer = new Database(path);
    writer.run("INSERT INTO projection_projects VALUES ('/repo')");
    writer.run("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('kiro', ?)",
      [JSON.stringify({ nativeThreadRef: { nativeId: "k" } })]);
    writer.close();
    add(cursor);
    expect((await shipOnce(opts)).lines).toBe(2);
    expect(loadState(opts.statePath).files[cursor].parser.cwd).toBe("/repo");
    tick();
    expect((await shipOnce(opts)).lines).toBe(1);
    expect(loadState(opts.statePath).files[kiro].parser.harness).toBe("t3");
    fs.writeFileSync(path, "invalid");
    add(cursor);
    add(kiro);
    await expect(shipOnce(opts)).rejects.toThrow("ship failed");
    expect(loadState(opts.statePath).files[cursor].parser.cwd).toBe("");
    fs.unlinkSync(path);
    expect((await shipOnce(opts)).lines).toBe(1);
  } finally {
    lists.mockRestore();
    closes.mockRestore();
  }
});

test("cached and plain passes agree after each tree change", async () => {
  const { dir, opts, rows, add } = fixture();
  const tick = Date.now();
  const ahead = opts.now;
  opts.now = () => tick;
  const root = join(dir, "rollouts");
  opts.roots = [{ kind: "codex", dir: root }];
  const plain = { ...opts, statePath: join(dir, "plain"), cache: undefined };
  async function compare() {
    const expected = await shipOnce(plain);
    const batch = rows.splice(0);
    expect(await shipOnce(opts)).toEqual(expected);
    expect(rows.splice(0)).toEqual(batch);
    return expected.lines;
  }
  const file = join(root, "a/file.jsonl");
  add(file);
  const parent = dirname(file);
  const stat = fs.statSync;
  // Start with a cacheable folder, then unlink and recreate in the same directory tick.
  const stamp = Object.assign(stat(parent), { mtimeMs: tick - 5000, ctimeMs: tick - 5000 });
  const stats = spyOn(fs, "statSync").mockImplementation(((...args: Parameters<typeof stat>) =>
    args[0] === parent ? stamp : stat(...args)) as typeof stat);
  try {
    expect(await compare()).toBe(1);
    add(file);
    expect(await compare()).toBe(1);
    add(join(root, "a/new.jsonl"));
    stamp.mtimeMs = stamp.ctimeMs = tick - 3000;
    expect(await compare()).toBe(1);
    fs.unlinkSync(file);
    stamp.mtimeMs = stamp.ctimeMs = tick;
    expect(await compare()).toBe(0);
    add(file); // Six bytes became three, so the checkpoint must reset.
    expect(await compare()).toBe(1);
  } finally { stats.mockRestore(); }
  // Exercise stable listings again. Give each name change a distinct stamp even on coarse clocks.
  opts.now = plain.now = ahead;
  let seconds = 0;
  function changed(folder: string) {
    seconds++;
    fs.utimesSync(folder, seconds, seconds);
  }
  add(join(root, "b/x.jsonl"));
  changed(root);
  expect(await compare()).toBe(1);
  fs.renameSync(join(root, "b"), join(root, "c"));
  changed(root);
  expect(await compare()).toBe(1);
  fs.renameSync(join(root, "c"), join(dir, "moved"));
  changed(root);
  const visited: string[] = [];
  opts.stat = path => { visited.push(path); return fs.statSync(path); };
  expect(await compare()).toBe(0);
  expect(visited).not.toContain(join(root, "c/x.jsonl"));
  delete opts.stat;
  fs.renameSync(join(root, "a"), join(dir, "old"));
  fs.renameSync(join(dir, "moved"), join(root, "a"));
  changed(root);
  expect(await compare()).toBe(1);
  fs.symlinkSync(join(dir, "old"), join(root, "link"));
  fs.symlinkSync(join(dir, "old/file.jsonl"), join(root, "link.jsonl"));
  changed(root);
  expect(await compare()).toBe(0);
  const x = join(root, "a/x.jsonl");
  if (Bun.which("zstd")) {
    add(x);
    expect(Bun.spawnSync(["zstd", "-q", x]).exitCode).toBe(0);
    fs.unlinkSync(x);
    changed(dirname(x));
    expect(await compare()).toBe(1);
  }
  let seed = 109;
  let reused = 0;
  for (let i = 0; i < 40; i++) {
    // xorshift32 gives a repeatable sequence of edits.
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed = (seed ^ (seed << 5)) >>> 0;
    const path = join(root, String(seed % 3), (seed >>> 8) % 4 + ".jsonl");
    const newFolder = !fs.existsSync(dirname(path));
    const exists = fs.existsSync(path);
    if (exists && seed % 2) fs.unlinkSync(path);
    else add(path);
    if (newFolder) changed(root);
    if (!exists || seed % 2) changed(dirname(path));
    const previous = opts.cache?.folders;
    await compare();
    for (const [folder, listing] of opts.cache?.folders ?? []) {
      if (previous?.get(folder) === listing) reused++;
    }
  }
  expect(reused).toBeGreaterThan(0);
});

test("a listing from the modification tick is never reused", async () => {
  const { dir, opts, add } = fixture();
  const root = join(dir, "root");
  opts.roots = [{ kind: "codex", dir: root }];
  add(join(root, "first.jsonl"));
  opts.now = () => fs.statSync(root).mtimeMs;
  await shipOnce(opts);
  const lists = spyOn(fs, "readdirSync");
  try {
    opts.now = () => Date.now() + 5000;
    await shipOnce(opts);
    expect(lists).toHaveBeenCalledTimes(1);
  } finally { lists.mockRestore(); }
});

test("a file created just after enumeration appears next pass", async () => {
  const { dir, opts, add } = fixture();
  const root = join(dir, "root");
  opts.roots = [{ kind: "codex", dir: root }];
  add(join(root, "first.jsonl"));
  const original = fs.readdirSync;
  const lists = spyOn(fs, "readdirSync");
  try {
    lists.mockImplementationOnce(((path: string) => {
      const entries = original(path, { withFileTypes: true });
      add(join(root, "second.jsonl"));
      return entries;
    }) as unknown as typeof fs.readdirSync);
    expect((await shipOnce(opts)).lines).toBe(1);
    expect((await shipOnce(opts)).lines).toBe(1);
  } finally { lists.mockRestore(); }
});
