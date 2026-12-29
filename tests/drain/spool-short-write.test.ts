import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { drainOnce } from "../../src/drain/drain";
import { ClickHouse } from "../../src/lib/clickhouse";
import * as fs from "node:fs";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Spool } from "../../src/drain/spool";
import { fetchTo } from "../support/fetch-to";
import { TOO_BIG, underFileLimit } from "../support/file-limit";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "spool-short-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const waiting = () => new Spool(dir).batches().map(b => (b.rows[0] as { id: string }).id);
const rejects = () => readFileSync(join(dir, "rejects.ndjson"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
const child = `import { Spool } from "./src/drain/spool"; const spool = new Spool(args[0]);`;

test("an append that does not fit throws and takes its piece out; the batches before and after it stay", async () => {
  const out = await underFileLimit<Record<string, unknown>>(`${child}
    spool.append([{ id: "before" }]);
    const error = await attempt(() => spool.append([{ id: "cut", text: "x".repeat(${TOO_BIG}) }]));
    const next = await attempt(() => spool.append([{ id: "same run" }]));
    done({ error, next });`, dir);
  new Spool(dir).append([{ id: "next run" }]);
  expect(out).toEqual({ error: "EFBIG" });
  expect(waiting()).toEqual(["before", "same run", "next run"]);
  expect(readdirSync(dir)).toEqual(["spool.ndjson"]);
});

test("a batch added after a torn piece is not glued to it", () => {
  const spool = new Spool(dir);
  spool.append([{ id: "before" }]);
  appendFileSync(spool.file, '{"token":"abc","rows":[{"id":"torn"');
  spool.append([{ id: "after" }]);
  expect(waiting()).toEqual(["before", "after"]);
  expect(rejects()).toMatchObject([{ reason: "torn spool line" }]);
});

test("when the torn piece cannot be taken out, the write's error is thrown and the next batch gets its own line", () => {
  const spool = new Spool(dir), { writeFileSync } = { ...fs };
  spool.append([{ id: "before" }]);
  const spies = [
    spyOn(fs, "writeFileSync").mockImplementation((fd, data) => { writeFileSync(fd, String(data).slice(0, 20)); throw Error("the first error"); }),
    spyOn(fs, "ftruncateSync").mockImplementation(() => { throw Error("the second error"); }),
  ];
  try { expect(() => spool.append([{ id: "cut" }])).toThrow("the first error"); } finally { for (const spy of spies) spy.mockRestore(); }
  spool.append([{ id: "after" }]);
  expect(waiting()).toEqual(["before", "after"]);
});

test("a whole line whose fsync fails is reported and stays in the spool", () => {
  const spool = new Spool(dir);
  spool.append([{ id: "before" }]);
  const spy = spyOn(fs, "fsyncSync").mockImplementation(() => { throw Error("fsync failed"); });
  try { expect(() => spool.append([{ id: "whole" }])).toThrow("fsync failed"); } finally { spy.mockRestore(); }
  expect(waiting()).toEqual(["before", "whole"]);
});

test("a rewrite that does not fit throws and keeps every waiting batch with its token", async () => {
  const spool = new Spool(dir), half = "x".repeat(TOO_BIG / 2);
  const tokens = [spool.append([{ id: "sent" }]), spool.append([{ id: "waiting 1", half }]), spool.append([{ id: "waiting 2", half }])];
  const out = await underFileLimit<Record<string, unknown>>(`${child} const sent = [];
    const error = await attempt(() => spool.flush(async (rows, token) => { if (sent.length) throw Error("insert failed"); sent.push(token); }));
    done({ error, sent });`, dir);
  expect(out).toEqual({ error: "EFBIG", sent: [tokens[0]] });
  expect(readdirSync(dir)).toEqual(["spool.ndjson"]); // The cut copy is gone, so the next page has its room.
  expect(waiting()).toEqual(["sent", "waiting 1", "waiting 2"]);
  expect(new Spool(dir).batches().map(b => b.token)).toEqual(tokens); // Sent again, "sent" has the token it had.
});

test("when only an empty rewrite fits, the next flush drains past its cutoff once", async () => {
  const spool = new Spool(dir);
  const tokens = [1, 2, 3].map(id => spool.append([{ id }]));
  const sent: string[] = [];
  const flush = () => spool.flush(async (_, token) => { sent.push(token); }, () => true);
  const { writeFileSync } = { ...fs };
  const full = spyOn(fs, "writeFileSync").mockImplementation((fd, data) => {
    if (data !== "") throw Object.assign(Error("no space"), { code: "ENOSPC" });
    writeFileSync(fd, data);
  });
  try {
    await expect(flush()).rejects.toThrow("no space");
    expect(sent).toEqual(tokens.slice(0, 1));
    expect(spool.batches().map(b => b.token)).toEqual(tokens);
    expect(await flush()).toBe(3);
    expect(sent).toEqual([tokens[0], ...tokens]);
    expect(spool.pending()).toBe(0);
  } finally { full.mockRestore(); }
  spool.append([{ id: 4 }]);
  spool.append([{ id: 5 }]);
  expect(await flush()).toBe(1);
  expect(spool.pending()).toBe(1);
});

test("shutdown during the first recovery insert leaves the other batches on disk without polling", async () => {
  const spool = new Spool(dir);
  const batches = [1, 2, 3].map(id => {
    const rows = [{ id }];
    return { rows, token: spool.append(rows) };
  });
  const full = Object.assign(Error("no space"), { code: "ENOSPC" });
  const write = spyOn(fs, "writeFileSync").mockImplementationOnce((_, data) => {
    if (data === "") throw Error("expected a nonempty suffix");
    throw full;
  });
  try {
    await expect(spool.flush(async () => {}, () => true)).rejects.toBe(full);
  } finally { write.mockRestore(); }
  expect(new Spool(dir).batches()).toEqual(batches);

  const clickhouse = new ClickHouse({ database: "tokenlayer", url: "", user: "", password: "" });
  const options = {
    spool, clickhouse, hubUrl: "https://queue.invalid", hub: "test", mgmtKey: "test", stopping: false,
    nowMs: () => 0, onInsertError: (error: unknown) => { throw error; },
  };
  const sent: string[] = [];
  clickhouse.insert = async (_, _rows, token) => {
    sent.push(token!);
    options.stopping = true;
  };
  const queue = fetchTo(options.hubUrl, () => Object.assign(async () => Response.json([]), { preconnect: fetch.preconnect }));
  try {
    const result = await drainOnce(options);
    expect(sent.length).toBe(1);
    expect(sent[0]).toBe(batches[0].token);
    expect(result).toEqual({ inserted: 1, spooled: 2, drained: 0, rejected: 0 });
    expect(new Spool(dir).batches()).toEqual(batches.slice(1));
    expect(queue.calls).toHaveLength(0);
  } finally { queue.restore(); }
});

test("a torn line is recorded once, however many passes the rewrite has no room for", async () => {
  const spool = new Spool(dir), half = "some words ".repeat(TOO_BIG / 22);
  spool.append([{ id: "waiting 1", half }]); spool.append([{ id: "waiting 2", half }]);
  spool.reject({ reason: "before" });
  appendFileSync(spool.file, '{"token":"abc","rows":[{"id":"torn"');
  const errors = await underFileLimit(`${child} const errors = [];
    for (let i = 0; i < 3; i++) errors.push(await attempt(() => spool.flush(async () => {})));
    done(errors);`, dir);
  expect(errors).toEqual(["EFBIG", "EFBIG", "EFBIG"]);
  expect(rejects().map(r => r.reason)).toEqual(["before"]);
  // With room again:
  expect(waiting()).toEqual(["waiting 1", "waiting 2"]); expect(waiting()).toEqual(["waiting 1", "waiting 2"]);
  expect(rejects().map(r => r.reason)).toEqual(["before", "torn spool line"]);
});

test("a reject that does not fit throws, and the rejects before and after it are whole lines", async () => {
  const out = await underFileLimit<Record<string, unknown>>(`${child}
    spool.reject({ reason: "before" });
    const error = await attempt(() => spool.reject({ reason: "cut", item: "x ".repeat(${TOO_BIG / 2}) }));
    done({ error, next: await attempt(() => spool.reject({ reason: "after" })) });`, dir);
  expect(out).toEqual({ error: "EFBIG" });
  expect(rejects().map(r => r.reason)).toEqual(["before", "after"]);
});

test("a torn line whose rewrite cannot fit still allows a page to be appended", async () => {
  const spool = new Spool(dir);
  spool.append([{ id: "waiting" }]);
  appendFileSync(spool.file, '{"token":"torn"');
  const full = Object.assign(Error("rewrite cannot fit"), { code: "ENOSPC" });
  const errors: unknown[] = [];
  let polls = 0;
  const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    polls++;
    return Response.json([{ timestamp: new Date(0).toISOString(), execution_id: "new" }]);
  } });
  const clickhouse = new ClickHouse({ database: "tokenlayer", url: "", user: "", password: "" });
  const rename = spyOn(fs, "renameSync").mockImplementation(() => { throw full; });
  try {
    // Counting the remaining rows also needs the rewrite.
    await expect(drainOnce({ spool, clickhouse, hubUrl: String(hub.url), hub: "test", mgmtKey: "test",
      onInsertError: err => errors.push(err) })).rejects.toBe(full);
    expect(polls).toBe(1);
    expect(errors).toContain(full);
    const last = readFileSync(spool.file, "utf8").trim().split("\n").at(-1)!;
    expect(JSON.parse(last).rows).toMatchObject([{ execution_id: "new" }]);
  } finally {
    rename.mockRestore();
    hub.stop(true);
  }
});

test("a transient rename failure with eight batches still polls before hub retention expires", async () => {
  const spool = new Spool(dir);
  const tokens = Array.from({ length: 9 }, (_, id) => spool.append([{ id }]));
  const clickhouse = new ClickHouse({ database: "tokenlayer", url: "", user: "", password: "" });
  let now = 0;
  const sent: string[] = [], polls: number[] = [], errors: unknown[] = [];
  clickhouse.insert = async (_, _rows, token) => {
    sent.push(token!);
    now += 40_000;
  };
  const pass = () => drainOnce({
    spool, clickhouse, hubUrl: "https://queue.invalid", hub: "test", mgmtKey: "test",
    nowMs: () => now, onInsertError: error => errors.push(error),
  });
  const pending = () => new Spool(dir).batches().map(b => b.token);
  const busy = Object.assign(Error("rename busy"), { code: "EBUSY" });
  const originalRename = fs.renameSync;
  const rename = spyOn(fs, "renameSync").mockImplementationOnce(originalRename)
    .mockImplementationOnce(() => { throw busy; });
  const queue = fetchTo("https://queue.invalid", () => {
    polls.push(now);
    return Object.assign(async () => Response.json([]), { preconnect: fetch.preconnect });
  });
  const timeout = spyOn(AbortSignal, "timeout");
  try {
    await pass();
    rename.mockRestore();
    expect(errors).toEqual([busy]);
    expect(pending()).toEqual(tokens.slice(1));
    const recovered = await pass();
    expect(polls[1] - polls[0]).toBeLessThan(300_000);
    expect(polls).toEqual([40_000, 120_000]);
    expect(recovered).toMatchObject({ inserted: 2, spooled: 6 });
    expect(pending()).toEqual(tokens.slice(3));
    for (let i = 0; i < 3; i++) await pass();
    expect(sent).toEqual([tokens[0], tokens[1], ...tokens.slice(1)]);
    expect(timeout.mock.calls).toEqual(polls.flatMap(() => [[45_000], [20_000], [45_000]]));
    expect(errors).toEqual([busy]);
    expect(pending()).toEqual([]);
  } finally {
    timeout.mockRestore();
    queue.restore();
    rename.mockRestore();
  }
});
