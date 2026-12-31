import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { folderReader, type DiscoveryCache } from "../../src/ship/discovery";
import { listJsonl } from "../../src/ship/ship";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tree() {
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/discovery-"));
  dirs.push(dir);
  return dir;
}

function read(dir: string) {
  const entries = readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return { entries };
}

test("an unchanged listing needs no name reads to rebuild paths on the second pass", () => {
  const root = tree();
  const child = join(root, "child");
  mkdirSync(child);
  const file = join(child, "event.jsonl");
  writeFileSync(file, "");
  const listings = new Map([root, child].map(dir => [dir, read(dir)]));
  let names = 0;
  for (const { entries } of listings.values()) {
    for (const entry of entries) {
      const name = entry.name;
      Object.defineProperty(entry, "name", { get() { names++; return name; } });
    }
  }
  const pass = () => listJsonl(root, false, dir => listings.get(dir)!);
  expect(pass()).toEqual([file]);
  expect(names).toBe(2);
  names = 0;
  expect(pass()).toEqual([file]);
  expect(names).toBe(0);
});

const later = () => Date.now() + 10_000;

for (const field of ["dev", "ino", "size", "mtimeMs", "ctimeMs"] as const) {
  test(`a change in ${field} alone refreshes the folder`, () => {
    const root = tree();
    const cache: DiscoveryCache = {};
    const pass = () => folderReader(cache, later)(root);
    const first = pass();
    expect(pass()).toBe(first);
    first.stamp![field]++;
    expect(pass()).not.toBe(first);
  });
}

test("a folder aged 1999 ms cannot reuse or seed a cached listing", () => {
  const root = tree();
  const cache: DiscoveryCache = {};
  const { mtimeMs, ctimeMs } = statSync(root);
  const pass = (age: number) => folderReader(cache, () => Math.max(mtimeMs, ctimeMs) + age)(root);
  const first = pass(2000);
  expect(pass(2000)).toBe(first);
  const recent = pass(1999);
  expect(recent).not.toBe(first);
  expect(pass(2000)).not.toBe(recent);
});

test("joined paths follow additions, renames, removals and a replacement folder", () => {
  const root = tree();
  const dir = join(root, "child");
  mkdirSync(dir);
  const cache: DiscoveryCache = {};
  const pass = () => listJsonl(dir, false, folderReader(cache, later));
  const a = join(dir, "a.jsonl"), b = join(dir, "b.jsonl");
  expect(pass()).toEqual([]);
  writeFileSync(a, "");
  expect(pass()).toEqual([a]);
  renameSync(a, b);
  // A same-size rename can share the previous timestamp on coarse clocks.
  utimesSync(dir, 1, 1);
  expect(pass()).toEqual([b]);
  renameSync(b, join(root, "outside"));
  expect(pass()).toEqual([]);
  renameSync(dir, join(root, "old"));
  mkdirSync(dir);
  writeFileSync(b, "");
  expect(pass()).toEqual([b]);
});

test("a failed read reports the error instead of returning cached paths", () => {
  const root = tree();
  const cache: DiscoveryCache = {};
  const dir = join(root, "child");
  mkdirSync(dir);
  const file = join(dir, "event.jsonl");
  writeFileSync(file, "");
  const errors: string[] = [];
  const pass = () => listJsonl(dir, false, folderReader(cache, later), code => errors.push(code));
  expect(pass()).toEqual([file]);
  renameSync(dir, join(root, "old"));
  symlinkSync(dir, dir);
  expect(pass()).toEqual([]);
  expect(errors).toEqual(["ELOOP"]);
  expect(cache.folders?.has(dir)).toBe(false);
});

test("cached packed paths recheck plain ownership after the plain twin moves away", () => {
  const root = tree();
  const plain = join(root, "a.jsonl"), packed = plain + ".zst";
  writeFileSync(packed, "");
  const listing = read(root);
  const pass = () => listJsonl(root, true, () => listing);
  expect(pass()).toEqual([packed]);
  writeFileSync(plain, "");
  expect(pass()).toEqual([]);
  renameSync(plain, join(root, "outside"));
  expect(pass()).toEqual([packed]);
});

for (const [depth, width] of [[12, 1], [1, 16]] as const) {
  test(`discovery appends each path once at depth ${depth}, width ${width}`, () => {
    const root = tree();
    const expected = Array.from({ length: width }, (_, i) => {
      const dir = join(root, String(i).padStart(2, "0"), "child/".repeat(depth - 1));
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "event.jsonl");
      writeFileSync(path, "");
      return path;
    });
    const paths = new Set(expected);
    let appended = 0;
    const push = Array.prototype.push;
    let result: string[];
    try {
      Array.prototype.push = function (this: unknown[], ...items: unknown[]) {
        for (const item of items) if (typeof item === "string" && paths.has(item)) appended++;
        return push.apply(this, items);
      };
      result = listJsonl(root, false, read);
    } finally {
      Array.prototype.push = push;
    }
    expect(result).toEqual(expected);
    expect(appended).toBe(expected.length);
  });
}

test("discovery keeps ordered snapshots across unreadable folders and plain ownership changes", () => {
  const root = tree();
  const branch = join(root, "branch");
  const denied = join(root, "denied");
  mkdirSync(branch);
  mkdirSync(denied);
  const first = join(root, "a.jsonl");
  const nested = join(branch, "z.jsonl");
  const last = join(root, "e.jsonl");
  const archive = nested + ".zst";
  for (const file of [first, archive, last, join(denied, "hidden.jsonl"), join(root, "notes.txt")]) {
    writeFileSync(file, "");
  }
  const reader = (dir: string) => {
    if (dir === denied) throw new Error("unreadable");
    return read(dir);
  };
  expect(listJsonl(root, false, reader)).toEqual([first, last]);
  const before = listJsonl(root, true, reader);
  writeFileSync(nested, "");
  expect(listJsonl(root, true, reader)).toEqual([first, nested, last]);
  expect(before).toEqual([first, archive, last]);
});
