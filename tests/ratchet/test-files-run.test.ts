import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";

// `bun test` (the unit suite) sees only bunfig's root, minus its ignored patterns. Any other test file runs only if a
// workflow names it, directly or through a package script.
const bunfig = Bun.TOML.parse(readFileSync("bunfig.toml", "utf8")) as { test: { root: string; pathIgnorePatterns: string[] } };
const root = `${bunfig.test.root.replace(/^\.\//, "")}/`;
const ignored = bunfig.test.pathIgnorePatterns.map((pattern) => new Bun.Glob(pattern));
const uncommented = (yaml: string) => yaml.replace(/^\s*#.*$/gm, "");
const workflows = readdirSync(".github/workflows").map((name) => uncommented(readFileSync(`.github/workflows/${name}`, "utf8"))).join("\n");
const scripts: Record<string, string> = JSON.parse(readFileSync("package.json", "utf8")).scripts;

function notRun(files: string[], ci = workflows) {
  const called = [...ci.matchAll(/\bbun run ([\w:-]+)/g)].map(([, name]) => scripts[name!] ?? "");
  const named = new Set([ci, ...called].flatMap((text) => text.split("\n"))
    .flatMap((line) => line.match(/\bbun test\b.*/)?.[0].split(/\s+/) ?? []).map((word) => word.replace(/^\.\//, "")));
  return files.filter((file) => !named.has(file) && (!file.startsWith(root) || ignored.some((glob) => glob.match(file))));
}

test("CI runs every tracked test file", () => {
  const listed = Bun.spawnSync(["git", "ls-files"]);
  expect(listed.exitCode).toBe(0);
  const files = listed.stdout.toString().split("\n").filter((file) => /[._](test|spec)\.[cm]?[jt]sx?$/.test(file));
  expect(files).toContain("tests/ratchet/test-files-run.test.ts");
  expect(notRun(files), "move these under tests/, or name them in a workflow's `bun test`").toEqual([]);
});

test("a file outside the root, an ignored one and one named only in a comment count as not run", () => {
  const property = "tests/property/ship.property.test.ts", outside = "ratchet/new.test.ts";
  expect(notRun(["tests/new.test.ts", property])).toEqual([]);
  expect(notRun([outside, "tests/new.property.test.ts"])).toEqual([outside, "tests/new.property.test.ts"]);
  expect(notRun([property, outside], uncommented(`  # bun test ./${outside}`))).toEqual([property, outside]);
  expect(notRun([property, outside], `run: bun run test:property\nrun: bun test ./${outside}`)).toEqual([]);
});
