// The real cut writes are tested where replaceFileSync is used: spool, ship state, Jev state, hubupdate.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceFileSync } from "../../src/lib/atomic-write";

let dir: string, path: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "replace-file-")); path = join(dir, "state.json"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

for (const step of ["writeFileSync", "fsyncSync", "chmodSync", "renameSync"] as const) {
  test(`when ${step} fails, the old file stays, the temporary one goes and that error is thrown`, () => {
    writeFileSync(path, "old");
    const spy = spyOn(fs, step).mockImplementation(() => { throw Error(`${step} failed`); });
    try { expect(() => replaceFileSync(path, "new", 0o600, `${path}.mine`)).toThrow(`${step} failed`); } finally { spy.mockRestore(); }
    expect(readFileSync(path, "utf8")).toBe("old"); expect(readdirSync(dir)).toEqual(["state.json"]);
  });
}

test("the first error is the one thrown, also when the temporary file cannot be removed", () => {
  const { rmSync: remove } = { ...fs }; let calls = 0;
  const spies = [
    spyOn(fs, "renameSync").mockImplementation(() => { throw Error("the first error"); }),
    spyOn(fs, "rmSync").mockImplementation((...args) => { if (++calls > 1) throw Error("the second error"); remove(...args); }),
  ];
  try { expect(() => replaceFileSync(path, "new", 0o600)).toThrow("the first error"); } finally { for (const spy of spies) spy.mockRestore(); }
  expect(calls).toBe(2);
});

test("the new file is whole, on the disk and has its exact mode before it replaces the old one", () => {
  writeFileSync(path, "old"); const steps: string[] = [], { fsyncSync, renameSync } = { ...fs };
  const spies = [
    spyOn(fs, "fsyncSync").mockImplementation(fd => { steps.push(`fsync ${fs.fstatSync(fd).size}`); fsyncSync(fd); }),
    spyOn(fs, "renameSync").mockImplementation((from, to) => { steps.push(`rename ${(statSync(from).mode & 0o7777).toString(8)}`); renameSync(from, to); }),
  ];
  const umask = process.umask(0o077);
  try { replaceFileSync(path, "newer", 0o644); } finally { process.umask(umask); for (const spy of spies) spy.mockRestore(); }
  expect(steps).toEqual(["fsync 5", "rename 644"]); expect(readFileSync(path, "utf8")).toBe("newer");
});

test("what a killed run left at the temporary name is replaced, and a link there is not followed", () => {
  const target = join(dir, "target"); writeFileSync(target, "untouched"); symlinkSync(target, `${path}.tmp`);
  replaceFileSync(path, "new", 0o600);
  expect(readFileSync(path, "utf8")).toBe("new"); expect(readFileSync(target, "utf8")).toBe("untouched");
  expect(readdirSync(dir).sort()).toEqual(["state.json", "target"]);
});
