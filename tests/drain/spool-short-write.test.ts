import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Spool } from "../../src/drain/spool";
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
    if (data !== "") throw Error("no space");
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
