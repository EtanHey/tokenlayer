import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { drainOnce, type DrainOptions } from "../../src/drain/drain";
import { Spool } from "../../src/drain/spool";
import { ClickHouse } from "../../src/lib/clickhouse";
import { flockLock } from "../../src/lib/flock";
import { fetchTo } from "../support/fetch-to";

const row = (id: string) => ({ execution_id: id, timestamp: new Date(0).toISOString() });
const full = Object.assign(Error("no space"), { code: "ENOSPC" });
const offline = Error("insert failed");
let spool: Spool, temp: string, release: () => void, queue: ReturnType<typeof fetchTo>;
let opts: DrainOptions, attempts: string[], errors: unknown[], atPoll: boolean[];
const contents = () => fs.readFileSync(spool.file, "utf8");
const restart = () => drainOnce({ ...opts, spool: new Spool(spool.dir) });

beforeEach(() => {
  fs.mkdirSync(".local", { recursive: true });
  spool = new Spool(fs.mkdtempSync(".local/drain-restart-"));
  temp = spool.file + ".tmp";
  release = flockLock(join(spool.dir, "drain.lock"))!;
  expect(release).toBeFunction();
  attempts = [];
  errors = [];
  atPoll = [];
  const clickhouse = new ClickHouse({ database: "tokenlayer", url: "", user: "", password: "" });
  clickhouse.insert = async (_, _rows, id) => { attempts.push(id!); };
  opts = {
    spool, clickhouse, hubUrl: "https://queue.invalid", hub: "test", mgmtKey: "test",
    maxPages: 0, onInsertError: error => errors.push(error),
  };
  queue = fetchTo(opts.hubUrl, () => Object.assign(async () => {
    atPoll.push(fs.existsSync(temp));
    return Response.json([row("C")]);
  }, { preconnect: fetch.preconnect }));
});

afterEach(() => {
  queue.restore();
  release();
  fs.rmSync(spool.dir, { recursive: true });
});

test.each([false, true])("a failed replay still leaves space for the popped page (orphan: %s)", async orphan => {
  const ids = ["A", "B"].map(id => spool.append([row(id)]));
  const original = contents();
  if (orphan) fs.writeFileSync(temp, original.slice(original.indexOf("\n") + 1));
  fs.writeFileSync(temp + ".other", "unrelated");
  opts.maxPages = 1;
  opts.clickhouse.insert = async (_, _rows, id) => { attempts.push(id!); throw offline; };
  const write = fs.writeFileSync;
  const fault = spyOn(fs, "writeFileSync").mockImplementation((fd, data) => {
    if (fs.existsSync(temp) && String(data).includes('"execution_id":"C"')) throw full;
    write(fd, data);
  });
  const result = await restart().catch((error: Error) => error.message).finally(() => fault.mockRestore());
  const saved = new Spool(spool.dir).batches();
  expect({ atPoll, count: saved.length, orphan: fs.existsSync(temp), result }).toEqual({
    atPoll: [false], count: 3, orphan: false, result: { drained: 1, spooled: 3, inserted: 0, rejected: 0 },
  });
  expect(contents().startsWith(original)).toBe(true);
  expect(saved.flatMap(b => b.rows)).toMatchObject([row("A"), row("B"), { execution_id: "C" }]);
  expect(saved.slice(0, 2).map(b => b.token)).toEqual(ids);
  expect(attempts).toEqual([ids[0], ids[0]]);
  expect(fs.readFileSync(temp + ".other", "utf8")).toBe("unrelated");
});

test.each(["missing", "unreadable", "cannot remove"])("unsafe orphan cleanup stops before GET: %s", async reason => {
  if (reason !== "missing") spool.append([row("A")]);
  if (reason === "unreadable") fs.chmodSync(spool.file, 0);
  if (reason === "cannot remove") fs.mkdirSync(temp);
  else fs.writeFileSync(temp, "unconfirmed copy");
  opts.maxPages = 1;
  opts.clickhouse.insert = async () => { throw offline; };
  await expect(restart()).rejects.toThrow();
  expect(queue.calls).toHaveLength(0);
  if (reason === "cannot remove") expect(fs.statSync(temp).isDirectory()).toBe(true);
  else expect(fs.readFileSync(temp, "utf8")).toBe("unconfirmed copy");
  if (reason === "missing") expect(fs.existsSync(spool.file)).toBe(false);
});

test("an observer between temp sync and rename leaves the writer's copy alone", async () => {
  spool.append([row("A")]);
  const rename = fs.renameSync;
  const cut = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    const observer = new Spool(spool.dir);
    expect(observer.pending()).toBe(1);
    expect(fs.readFileSync(temp, "utf8")).toBe("");
    rename(from, to);
  });
  try {
    expect((await restart()).spooled).toBe(0);
    expect(cut).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
  } finally { cut.mockRestore(); }
});

test("a stale holder note cannot authorize removing the writer's copy", async () => {
  spool.append([row("A")]);
  fs.writeFileSync(temp, "still in use");
  release();
  release = () => {};
  opts.maxPages = 1;
  opts.clickhouse.insert = async () => { throw offline; };
  await expect(restart()).rejects.toThrow();
  expect(fs.readFileSync(temp, "utf8")).toBe("still in use");
  expect(queue.calls).toHaveLength(0);
});

test("a failed pre-poll rewrite that cannot clean up also stops the GET", async () => {
  spool.append([row("A")]);
  const saved = contents();
  opts.maxPages = 1;
  const remove = fs.rmSync;
  const stuck = spyOn(fs, "rmSync").mockImplementation((path, options) => {
    if (path === temp && fs.existsSync(temp)) throw Error("cannot remove");
    remove(path, options);
  });
  const write = spyOn(fs, "writeFileSync").mockImplementationOnce(() => { throw full; });
  try {
    await expect(restart()).rejects.toThrow("cannot remove");
    expect(queue.calls).toHaveLength(0);
    expect(contents() === saved).toBe(true);
    expect(fs.existsSync(temp)).toBe(true);
  } finally { write.mockRestore(); stuck.mockRestore(); }
});

test("an observer cannot remove a temporary copy even when inspection would repair a fragment", () => {
  spool.append([row("A")]);
  const saved = contents();
  fs.appendFileSync(spool.file, "{");
  const rename = fs.renameSync;
  const cut = spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
    expect(() => new Spool(spool.dir).pending()).toThrow(/EEXIST/);
    expect(fs.readFileSync(temp, "utf8") === saved).toBe(true);
    expect(fs.existsSync(spool.rejectsFile)).toBe(false);
    rename(from, to);
  });
  try {
    expect(spool.pending()).toBe(1);
    expect(cut).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(spool.rejectsFile, "utf8"))).toMatchObject({ line: "{" });
  } finally { cut.mockRestore(); }
});

function onlyEmptyFits() {
  const write = fs.writeFileSync;
  return spyOn(fs, "writeFileSync").mockImplementation((fd, data) => {
    if (fs.existsSync(temp) && data !== "") throw full;
    write(fd, data);
  });
}

test("a saved batch ahead of a fragment reaches the sink while only an empty rewrite fits", async () => {
  const id = spool.append([row("A")]);
  fs.appendFileSync(spool.file, "{");
  const fault = onlyEmptyFits();
  try {
    const result = await restart().catch((error: Error) => error.message);
    expect({ sends: attempts.length, empty: contents() === "", result }).toEqual({
      sends: 1, empty: true, result: { inserted: 1, spooled: 0, drained: 0, rejected: 0 },
    });
    expect(attempts).toEqual([id]);
    expect(errors).toEqual([]);
    expect((await restart()).inserted).toBe(0);
    expect(fs.readFileSync(spool.rejectsFile, "utf8").trim().split("\n").map(s => JSON.parse(s)))
      .toMatchObject([{ reason: "torn spool line", line: "{" }]);
  } finally { fault.mockRestore(); }
});

test.each(["failed insert", "lost reply", "shutdown"])("a blocked rewrite preserves the full replay after %s", async cut => {
  const ids = ["A", "B", "C"].map(id => spool.append([row(id)]));
  fs.appendFileSync(spool.file, "{");
  const original = contents();
  const fault = onlyEmptyFits();
  const lost = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() => lost.signal);
  let now = 0;
  opts.nowMs = () => now;
  opts.clickhouse.insert = async (_, _rows, id) => {
    attempts.push(id!);
    now += 16_000;
    if (cut === "lost reply") {
      if (id === ids[1]) lost.abort();
    } else {
      opts.stopping = true;
      if (cut === "failed insert") throw offline;
    }
  };
  try {
    // Recounting a torn file still requires a rewrite.
    await expect(drainOnce(opts)).rejects.toBe(full);
    expect(attempts.length).toBe(cut === "lost reply" ? 2 : 1);
    expect(attempts).toEqual(ids.slice(0, attempts.length));
    expect(errors).toContain(cut === "failed insert" ? offline : full);
    expect(contents() === original).toBe(true);
    expect(fs.existsSync(spool.rejectsFile)).toBe(false);
    timeout.mockRestore();
    attempts = [];
    opts.stopping = false;
    opts.clickhouse.insert = async (_, _rows, id) => { attempts.push(id!); now += 16_000; };
    expect((await restart()).spooled).toBe(0);
    expect(attempts).toEqual(ids);
    expect(contents()).toBe("");
    expect(JSON.parse(fs.readFileSync(spool.rejectsFile, "utf8"))).toMatchObject({ line: "{" });
  } finally { timeout.mockRestore(); fault.mockRestore(); }
});

test("a smaller rewrite keeps just the unconfirmed suffix and records the fragment after rename", async () => {
  const [first, second] = ["A", "B"].map(id => spool.append([row(id)]));
  fs.appendFileSync(spool.file, "{");
  const fault = spyOn(fs, "writeFileSync").mockImplementationOnce(() => { throw full; });
  opts.clickhouse.insert = async (_, _rows, id) => {
    expect(fs.existsSync(spool.rejectsFile)).toBe(false);
    attempts.push(id!);
    if (id === second) throw offline;
  };
  opts.onInsertError = error => { errors.push(error); opts.stopping = true; };
  try {
    expect(await drainOnce(opts)).toMatchObject({ inserted: 1, spooled: 1 });
    expect(attempts).toEqual([first, second]);
    expect(errors).toEqual([offline]);
    expect(new Spool(spool.dir).batches()).toEqual([{ token: second, rows: [row("B")] }]);
    expect(JSON.parse(fs.readFileSync(spool.rejectsFile, "utf8"))).toMatchObject({ line: "{" });
  } finally { fault.mockRestore(); }
});

test("direct flush and inspection still fail before sending or recording a torn line", async () => {
  spool.append([row("A")]);
  fs.appendFileSync(spool.file, "{");
  const fault = onlyEmptyFits();
  try {
    expect(() => spool.batches()).toThrow(full);
    await expect(spool.flush(async (_, id) => { attempts.push(id); })).rejects.toBe(full);
    expect(attempts.length).toBe(0);
    expect(fs.existsSync(spool.rejectsFile)).toBe(false);
  } finally { fault.mockRestore(); }
});
