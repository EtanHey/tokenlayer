// The hub gives a page away once. What one failed write must not cost: the rest of that page.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drainOnce } from "../../src/drain/drain";
import { Spool } from "../../src/drain/spool";
import { ClickHouse } from "../../src/lib/clickhouse";
import { TOO_BIG, underFileLimit } from "../support/file-limit";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "drain-short-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ids = () => new Spool(dir).batches().flatMap(b => b.rows.map(row => (row as { execution_id: string }).execution_id));
const rejects = () => readFileSync(join(dir, "rejects.ndjson"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line).item);
const good = (id: string) => ({ timestamp: new Date(0).toISOString(), execution_id: id });

/** One pass over full pages of good, bad, good, bad, while every line that contains `marker` finds no room. ClickHouse is away. */
async function passWithoutRoomFor(marker: string) {
  let polls = 0;
  const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { polls++; return Response.json([good("good 1"), "bad 1", good("good 2"), "bad 2"]); } });
  const { writeSync, writeFileSync } = { ...fs };
  const check = (data: unknown) => { if (String(data).includes(marker)) throw Object.assign(Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); };
  const spies = [
    spyOn(fs, "writeSync").mockImplementation(((fd: number, data: string) => { check(data); return writeSync(fd, data); }) as typeof writeSync),
    spyOn(fs, "writeFileSync").mockImplementation((fd, data) => { check(data); writeFileSync(fd, data); }),
  ];
  const clickhouse = new ClickHouse({ url: "http://127.0.0.1:1", database: "tokenlayer", user: "test", password: "" });
  try {
    const error = await drainOnce({ hubUrl: String(hub.url), mgmtKey: "test", hub: "test", spool: new Spool(dir), pageSize: 4, maxPages: 3, clickhouse }).then(() => "", (e: Error) => e.message);
    return { error, polls };
  } finally { for (const spy of spies) spy.mockRestore(); hub.stop(true); }
}

test("the rejects file has no room: the good rows of the page are kept and the pass ends with the error", async () => {
  const { error, polls } = await passWithoutRoomFor('"reason"');
  expect(ids()).toEqual(["good 1", "good 2"]);
  expect(error).toBe("rejects write failed for 2 of 2 items: ENOSPC: no space left on device, write"); expect(polls).toBe(1);
});

test("the spool has no room: the batches in it stay, the rejects are recorded, and the error counts the lost rows", async () => {
  new Spool(dir).append([good("waiting")]);
  const { error, polls } = await passWithoutRoomFor('"token"');
  expect(ids()).toEqual(["waiting"]); expect(rejects()).toEqual(["bad 1", "bad 2"]);
  expect(error).toBe("spool write failed for 2 usage rows: ENOSPC: no space left on device, write"); expect(polls).toBe(1);
});

test("one reject that is cut by a full disk costs neither the good rows nor the reject after it", async () => {
  const error = await underFileLimit<string>(`
    import { drainOnce } from "./src/drain/drain"; import { Spool } from "./src/drain/spool"; import { ClickHouse } from "./src/lib/clickhouse";
    const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json([...JSON.parse(args[1]), "bad ".repeat(${TOO_BIG / 4}), "bad 2"]) });
    const failed = await attempt(() => drainOnce({ hubUrl: String(hub.url), mgmtKey: "test", hub: "test", spool: new Spool(args[0]),
      clickhouse: new ClickHouse({ url: "http://127.0.0.1:1", database: "tokenlayer", user: "test", password: "" }) }));
    hub.stop(true); done(failed ?? "");`, dir, JSON.stringify([good("good 1")]));
  expect(ids()).toEqual(["good 1"]); expect(rejects()).toEqual(["bad 2"]);
  expect(error).toMatch(/^rejects write failed for 1 of 2 items: EFBIG/);
});

test("when only the fsync fails, the error does not call the rows lost, and they are still in the spool", async () => {
  const spy = spyOn(fs, "fsyncSync").mockImplementation(() => { throw Error("EIO: i/o error, fsync"); });
  const { error } = await passWithoutRoomFor("no line has this").finally(() => spy.mockRestore());
  expect(error).toBe("spool write failed for 2 usage rows: EIO: i/o error, fsync; rejects write failed for 2 of 2 items: EIO: i/o error, fsync");
  expect(ids()).toEqual(["good 1", "good 2"]); expect(rejects()).toEqual(["bad 1", "bad 2"]);
});
