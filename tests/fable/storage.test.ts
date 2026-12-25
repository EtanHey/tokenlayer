import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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

/** Runs `run` while the named steps do their work and then report an error. Returns how often each one was called. */
function withErrors(steps: { fsyncSync?: string; closeSync?: string; rmSync?: string }, run: () => void) {
  const calls = { closeSync: 0, rmSync: 0 }, { fsyncSync, closeSync, rmSync } = { ...fs };
  const spies = [
    spyOn(fs, "fsyncSync").mockImplementation(fd => { fsyncSync(fd); if (steps.fsyncSync) throw Error(steps.fsyncSync); }),
    spyOn(fs, "closeSync").mockImplementation(fd => { calls.closeSync++; closeSync(fd); if (steps.closeSync) throw Error(steps.closeSync); }),
    // The first removal is the one before the write.
    spyOn(fs, "rmSync").mockImplementation((file, options) => { rmSync(file, options); if (++calls.rmSync > 1 && steps.rmSync) throw Error(steps.rmSync); }),
  ];
  try { run(); } finally { for (const spy of spies) spy.mockRestore(); }
  return calls;
}
const later = { closeSync: "the close", rmSync: "the removal" };

test.each([
  ["write", () => whileSaving(() => { throw Error("the first error"); }), later],
  ["fsync", () => named("new"), { fsyncSync: "the first error", ...later }],
  ["close", () => named("new"), { closeSync: "the first error", rmSync: "the removal" }],
])("when the %s fails, that error is the one thrown, whatever fails after it", (_, next, errors) => {
  save(named("old"), path);
  const calls = withErrors(errors, () => expect(() => save(next(), path)).toThrow("the first error"));
  expect(calls).toEqual({ closeSync: 1, rmSync: 2 }); // Closed, once: a second close could hit somebody else's file.
  expect(saved().reason).toBe("old"); expect(files()).toEqual([NAME]);
  save(named("new"), path); expect(saved().reason).toBe("new");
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

test("a file that a killed save left does not block the next one and is gone after it", () => {
  writeFileSync(join(dir, `${NAME}.tmp`), "{", { mode: 0o644 });
  save(named("new"), path);
  expect(saved().reason).toBe("new"); expect(files()).toEqual([NAME]); expect(statSync(path).mode & 0o777).toBe(0o600);
});

test.each(["target", "nothing"])("a link at the temporary path is taken away and never followed (it points to: %s)", to => {
  writeFileSync(join(dir, "target"), "untouched"); symlinkSync(join(dir, to), join(dir, `${NAME}.tmp`));
  save(named("new"), path);
  expect(saved().reason).toBe("new"); expect(files()).toEqual([NAME, "target"].sort());
  expect(lstatSync(path).isFile()).toBe(true); expect(readFileSync(join(dir, "target"), "utf8")).toBe("untouched");
});

test("a folder at the temporary path fails the save and is left alone", () => {
  save(named("old"), path); mkdirSync(join(dir, `${NAME}.tmp`));
  expect(() => save(named("new"), path)).toThrow();
  expect(saved().reason).toBe("old"); expect(files()).toEqual([NAME, `${NAME}.tmp`]);
});

test("a second state file named like an old temporary file keeps its state, and so does the first", () => {
  const second = `${path}.${process.pid}.tmp`;
  save(named("second"), second); save(named("first"), path);
  expect(saved().reason).toBe("first"); expect(JSON.parse(readFileSync(second, "utf8")).reason).toBe("second");
});

