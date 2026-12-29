import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shipBestEffort, shipEvents } from "../../src/fable/events";
import { event } from "../../src/fable/storage";
import { applyRouting } from "../../src/fable/routing";
import { fakeHub, state } from "./fixtures";
import * as egress from "../../src/lib/egress";

const row = (op: string) => ({ at: new Date().toISOString(), op, stage: "start" });
const fragment = '{"at":';
let dir: string, path: string;
let restoreLogger: () => void;
const sent: string[][] = [], logs: string[] = [];
const sink = { async insert(_: string, rows: readonly unknown[]) {
  sent.push(rows.map(r => (r as { op: string }).op));
} };
const ship = () => shipBestEffort(sink, message => logs.push(message), path);
const contents = () => fs.readFileSync(path, "utf8");
function savedTail() {
  const files = fs.readdirSync(dir).filter(f => f !== "events" && f !== "events.cursor");
  expect(files).toHaveLength(1);
  const copy = join(dir, files[0]);
  expect(fs.statSync(copy).mode & 0o777).toBe(0o600);
  return fs.readFileSync(copy);
}
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), "event-tail-"));
  path = join(dir, "events");
  sent.length = logs.length = 0;
  const logger = spyOn(egress, "writeErr").mockImplementation(message => { logs.push(String(message)); });
  restoreLogger = () => logger.mockRestore();
});
afterEach(() => {
  restoreLogger();
  fs.rmSync(dir, { recursive: true });
});

test("a torn event does not block either later switch", async () => {
  event(row("first"), path);
  await ship();
  fs.appendFileSync(path, fragment);
  await ship();
  expect(sent).toEqual([["first"]]);
  event(row("second"), path);
  await ship();
  event(row("third"), path);
  await ship();
  expect(sent).toEqual([["first"], ["second"], ["third"]]);
  expect(savedTail().toString()).toBe(fragment);
  expect(logs).toHaveLength(1);
  expect(logs[0]).not.toContain(fragment);
});

test("a valid event missing only its newline keeps its original bytes", async () => {
  const line = JSON.stringify(row("é"));
  fs.writeFileSync(path, line);
  event(row("next"), path);
  expect(contents().startsWith(line + "\n")).toBe(true);
  expect(fs.readdirSync(dir)).toEqual(["events"]);
  await ship();
  expect(sent).toEqual([["é", "next"]]);
  expect(logs).toEqual([]);
});

test("one tail read EIO after a newline does not insert an empty event", async () => {
  const first = row("first"), next = row("next");
  event(first, path);
  const read = spyOn(fs, "readSync").mockImplementationOnce(() => {
    throw Object.assign(Error("read failed"), { code: "EIO" });
  });
  try {
    event(next, path);
    expect(read).toHaveBeenCalled();
  } finally { read.mockRestore(); }
  await ship();
  await ship();
  expect(sent).toEqual([["first", "next"]]);
  expect(contents()).toBe(JSON.stringify(first) + "\n" + JSON.stringify(next) + "\n");
  expect(logs).toEqual([]);
});

test("a pinned batch retries unchanged before the new event", async () => {
  event(row("old"), path);
  let token: string | undefined;
  await expect(shipEvents({ async insert(_, rows, id) {
    token = id; await sink.insert(_, rows); throw Error("offline");
  } }, path)).rejects.toThrow("offline");
  fs.appendFileSync(path, fragment);
  event(row("new"), path);
  await shipEvents({ async insert(_, rows, id) {
    expect(id).toBe(token); await sink.insert(_, rows);
  } }, path);
  await ship();
  expect(sent).toEqual([["old"], ["old"], ["new"]]);
});

test.each(["before", "after"])("retry after interruption %s the cut keeps one private copy", async when => {
  event(row("é"), path);
  const prefix = contents();
  const tail = Buffer.from([0x7b, 0x22, 0xc3]);
  fs.appendFileSync(path, tail);
  const { ftruncateSync } = { ...fs };
  let copyAtCut: Buffer | undefined;
  const cut = spyOn(fs, "ftruncateSync").mockImplementation((fd, size) => {
    copyAtCut = savedTail();
    if (when === "after") ftruncateSync(fd, size);
    throw Error("cut interrupted");
  });
  // A dead writer cannot fall back to appending after a failed cut.
  const append = spyOn(fs, "appendFileSync").mockImplementation(() => { throw Error("interrupted"); });
  try { expect(() => event(row("lost"), path)).toThrow("interrupted"); }
  finally { append.mockRestore(); cut.mockRestore(); }
  expect(copyAtCut).toEqual(tail);
  expect(contents()).toBe(prefix + (when === "before" ? tail.toString() : ""));
  event(row("retry"), path);
  expect(savedTail()).toEqual(tail);
  await ship();
  expect(sent).toEqual([["é", "retry"]]);
  expect(logs).toHaveLength(1);
});

async function checkFallback(old: string, next: ReturnType<typeof row>) {
  const later = row("later");
  event(later, path);
  expect(contents()).toBe([old, JSON.stringify(next), JSON.stringify(later), ""].join("\n"));
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain("repair");
  expect(logs[0]).not.toContain(old);
  await ship();
  expect(sent).toEqual([]);
  // A bad offset can stop the shipper before it even sees the malformed line.
  if (logs.at(-1)?.includes("cursor_mismatch")) {
    fs.writeFileSync(path + ".cursor", JSON.stringify({ offset: 0, lineHash: "" }));
    await ship();
  }
  expect(logs.at(-1)).toContain("malformed_event");
  expect(sent).toEqual([]);
}

test.each([{ offset: 2 }, { offset: 0, pendingEnd: 3 }, { offset: "bad" }])(
  "a protected or unverifiable tail stays on its own line (%j)", async cursor => {
    fs.writeFileSync(path, fragment);
    const prior = JSON.stringify({ lineHash: "", ...cursor });
    fs.writeFileSync(path + ".cursor", prior);
    const next = row("next");
    event(next, path);
    expect(fs.readFileSync(path + ".cursor", "utf8")).toBe(prior);
    await checkFallback(fragment, next);
  });

test.each(["file", "directory"])("a failed backup %s sync leaves the fragment in place", async kind => {
  fs.writeFileSync(path, "{}");
  const next = row("next");
  const { fsyncSync } = { ...fs };
  const log = fs.statSync(path);
  const sync = spyOn(fs, "fsyncSync").mockImplementation(fd => {
    const stat = fs.fstatSync(fd);
    if (stat.ino !== log.ino && stat.isDirectory() === (kind === "directory")) throw Error("disk failure");
    fsyncSync(fd);
  });
  try { event(next, path); }
  finally { sync.mockRestore(); }
  await checkFallback("{}", next);
});

test("OFF restores routing even when the event tail is protected", async () => {
  const hub = fakeHub();
  hub.rules.b = ["claude-fable-*"];
  hub.obs[0].priority = 50;
  fs.writeFileSync(path, fragment);
  fs.writeFileSync(path + ".cursor", JSON.stringify({ offset: 0, lineHash: "", pendingEnd: 3 }));
  const result = await applyRouting(state(), "off", hub, { path: join(dir, "state"), events: path });
  expect(result.applied).toBe("OFF");
  expect(hub.calls).toHaveLength(2);
  expect(hub.rules.b).toEqual([]);
  expect(hub.obs[0].priority).toBeUndefined();
  const [first, ...events] = contents().trimEnd().split("\n");
  expect(first).toBe(fragment);
  expect(events.map(line => JSON.parse(line).status)).toEqual(["intent", "intent", "readback"]);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain("repair");
  await ship();
  expect(logs.at(-1)).toContain("malformed_event");
  expect(sent).toEqual([]);
});

test("invalid UTF-8 in otherwise complete JSON is kept byte for byte", async () => {
  const line = Buffer.from(JSON.stringify(row("x")));
  line[line.indexOf('"x"') + 1] = 0xff;
  fs.writeFileSync(path, line);
  event(row("next"), path);
  await ship();
  expect(sent).toEqual([["next"]]);
  expect(savedTail()).toEqual(line);
});

test("a malformed terminated line still stops shipping", async () => {
  fs.writeFileSync(path, fragment + "\n");
  event(row("next"), path);
  await ship();
  expect(contents().startsWith(fragment + "\n")).toBe(true);
  expect(sent).toEqual([]);
  expect(logs[0]).toContain("malformed_event");
});
