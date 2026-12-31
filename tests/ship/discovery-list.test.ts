import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  return { entries, stamp: "" };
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
