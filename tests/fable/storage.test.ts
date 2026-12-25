import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { State } from "../../src/fable/core";
import { save } from "../../src/fable/storage";
import { state } from "./fixtures";

const NAME = "fable-switch.json";
let dir: string, path: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "fable-save-")); path = join(dir, NAME); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const files = () => readdirSync(dir).sort();
const saved = () => JSON.parse(readFileSync(path, "utf8"));
const named = (reason: string) => ({ ...state(), reason });
/** A state whose turning into JSON runs `during`, which is while save() has its temporary file open. */
const whileSaving = (during: () => void) => Object.assign(named("during"), { toJSON() { during(); return { reason: "during" }; } }) as State;
/** The number of a process that has ended. */
async function ended() { const child = Bun.spawn(["true"]); await child.exited; return child.pid; }

test("after a rename that failed, the next save of the same process works and nothing is left behind", () => {
  mkdirSync(path); // A folder where the state file belongs: the rename cannot replace it.
  expect(() => save(named("first"), path)).toThrow(/EISDIR|ENOTEMPTY|EEXIST/);
  expect(files()).toEqual([NAME]);
  rmdirSync(path);
  save(named("second"), path);
  expect(saved().reason).toBe("second"); expect(files()).toEqual([NAME]);
});

test("after a write that failed half way, the old state is whole and the next save of the same process works", async () => {
  // A limit on the file size stands in for a full disk: the kernel takes a part of the bytes and refuses the rest.
  const script = join(dir, "run.ts");
  writeFileSync(script, `
    import { readFileSync, readdirSync } from "node:fs";
    import { save } from ${JSON.stringify(join(import.meta.dir, "../../src/fable/storage.ts"))};
    const path = process.argv[2]!, dir = process.argv[3]!, out: Record<string, unknown> = {};
    save({ reason: "old" } as never, path);
    try { save({ reason: "x".repeat(4_000_000) } as never, path); } catch (error) { out.error = (error as { code?: string }).code; }
    out.kept = JSON.parse(readFileSync(path, "utf8")).reason; out.files = readdirSync(dir);
    try { save({ reason: "new" } as never, path); } catch (error) { out.next = (error as { code?: string }).code; }
    out.now = JSON.parse(readFileSync(path, "utf8")).reason;
    console.log(JSON.stringify(out));
  `);
  const own = join(dir, "state"); mkdirSync(own);
  const child = Bun.spawn(["sh", "-c", `trap '' XFSZ; ulimit -f 2048; exec "$@"`, "sh", process.execPath, script, join(own, NAME), own], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(err).toBe(""); expect(await child.exited).toBe(0);
  expect(JSON.parse(out)).toEqual({ error: "EFBIG", kept: "old", files: [NAME], now: "new" });
});

test("the failed save's own error is the one thrown, also when its file cannot be removed", () => {
  const temporary = () => files().filter(name => name !== NAME);
  save(named("old"), path);
  expect(() => save(whileSaving(() => {
    for (const name of temporary()) unlinkSync(join(dir, name));
    throw Error("the first error");
  }), path)).toThrow("the first error");
  expect(saved().reason).toBe("old");
});

test("the old state stays in place until the new one is complete, and both files are private", () => {
  save(named("old"), path);
  let looked = 0;
  save(whileSaving(() => {
    looked++;
    expect(saved().reason).toBe("old");
    const [temporary, ...more] = files().filter(name => name !== NAME);
    expect(more).toEqual([]); expect(statSync(join(dir, temporary!)).mode & 0o777).toBe(0o600);
  }), path);
  expect(looked).toBe(1); expect(saved()).toEqual({ reason: "during" }); expect(statSync(path).mode & 0o777).toBe(0o600);
});

test("the new file is on the disk before it replaces the old one, and the folder after it", () => {
  const steps: string[] = [], { fsyncSync, renameSync } = { ...fs };
  const spies = [
    spyOn(fs, "fsyncSync").mockImplementation(fd => { steps.push(fs.fstatSync(fd).isDirectory() ? "folder" : "file"); fsyncSync(fd); }),
    spyOn(fs, "renameSync").mockImplementation((from, to) => { steps.push("replace"); renameSync(from, to); }),
  ];
  try { save(named("new"), path); } finally { for (const spy of spies) spy.mockRestore(); }
  expect(steps).toEqual(["file", "replace", "folder"]); expect(saved().reason).toBe("new");
});

test("files left by ended processes, or by an earlier one with this number, do not block a save and are cleared", async () => {
  const gone = await ended(), id = crypto.randomUUID();
  for (const pid of [process.pid, gone]) for (const name of [`${NAME}.${pid}.tmp`, `${NAME}.${pid}.${id}.tmp`]) writeFileSync(join(dir, name), "{");
  save(named("new"), path);
  expect(saved().reason).toBe("new"); expect(files()).toEqual([NAME]);
});

test("the file of a process that still runs is left alone", () => {
  // Number 1 belongs to somebody else: asking about it is refused, which also means that it runs.
  const theirs = [`${NAME}.${process.ppid}.tmp`, `${NAME}.1.${crypto.randomUUID()}.tmp`];
  for (const name of theirs) writeFileSync(join(dir, name), "theirs");
  save(named("new"), path);
  expect(saved().reason).toBe("new"); expect(files()).toEqual([NAME, ...theirs].sort());
});

test("a link or a folder with the name of a leftover is not followed, not removed and does not block", () => {
  const target = join(dir, "target"), link = `${NAME}.${process.pid}.tmp`, folder = `${NAME}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(target, "untouched"); symlinkSync(target, join(dir, link)); mkdirSync(join(dir, folder));
  save(named("new"), path);
  expect(saved().reason).toBe("new"); expect(files()).toEqual([NAME, "target", link, folder].sort());
  expect(lstatSync(join(dir, link)).isSymbolicLink()).toBe(true); expect(readlinkSync(join(dir, link))).toBe(target);
  expect(readFileSync(target, "utf8")).toBe("untouched");
});

test("files with any other name are left alone", async () => {
  const gone = await ended(), id = crypto.randomUUID();
  const others = [`${NAME}.lock`, `${NAME}.tmp`, `${NAME}.${gone}.tmp.keep`, `${NAME}.${gone}.notes.tmp`, `${NAME}.old.${gone}.tmp`,
    `other.json.${gone}.tmp`, `my-${NAME}.${gone}.${id}.tmp`, `fable-switchXjson.${gone}.tmp`];
  for (const name of others) writeFileSync(join(dir, name), "theirs");
  save(named("new"), path);
  expect(files()).toEqual([NAME, ...others].sort());
});
