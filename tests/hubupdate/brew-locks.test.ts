import { expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { runner, type Runner } from "../../src/hubupdate/probe";
import { flockLock, run } from "../../src/hubupdate/run";
import { flat, setup, state, type World } from "./world";

const scans = (w: World) => w.calls.filter(a => a.includes("+d"));

test("another formula already installing prevents even the refresh", async () => {
  const { w, target } = await setup();
  const base = w.dispatch.bind(w);
  w.dispatch = args => args.includes("+d") ? "123\n" : base(args);
  expect(await run(w.deps(), target)).toMatchObject({ decision: "brew_busy", reason: "brew_locks_held", failedVersions: [] });
  expect(flat(w)).not.toContain("brew update");
  expect(w.mutations()).toEqual([]);
});

test("a lock taken during the idle wait stops saving and leaves the version eligible", async () => {
  const { w, target, dir } = await setup();
  const base = w.dispatch.bind(w);
  w.dispatch = args => args.includes("+d") && w.polls > 0 ? "456\n" : base(args);
  expect(await run(w.deps(), target)).toMatchObject({ decision: "brew_busy", failedVersions: [] });
  expect(scans(w)).toHaveLength(2);
  expect(state(dir).journal).toBeUndefined();
  expect(existsSync(join(target.stateDir, "backups"))).toBe(false);
  expect(w.mutations()).toEqual([]);
});

test("quiet Homebrew allows an upgrade and then an up-to-date run", async () => {
  const { w, target } = await setup();
  expect((await run(w.deps(), target)).decision).toBe("upgraded");
  expect(scans(w)).toHaveLength(2);
  expect((await run(w.deps(), target)).decision).toBe("up_to_date");
  expect(scans(w)).toHaveLength(3);
});

test("an unsuccessful directory scan cannot authorize a refresh", async () => {
  const { w, target } = await setup();
  w.slow = args => args.includes("+d");
  expect(await run(w.deps(), target)).toMatchObject({ decision: "brew_busy", reason: "brew_lock_unknown" });
  expect(flat(w)).not.toContain("brew update");
});

test.skipIf(process.platform !== "darwin")("real lsof distinguishes an error, an open file and a leftover file", async () => {
  const { w, target, dir } = await setup();
  const locks = join(dir, "locks");
  const standIn: Runner = w.run;
  const scan: Runner = (args, ...rest) => args.includes("+d")
    ? runner([...args.slice(0, -1), locks], ...rest) : standIn(args, ...rest);
  const deps = w.deps({ run: scan });
  expect((await run(deps, target)).reason).toBe("brew_lock_unknown");
  mkdirSync(locks);
  const release = flockLock(join(locks, "other.formula.lock"));
  if (!release) throw Error("could not take fixture lock");
  try {
    expect((await run(deps, target)).reason).toBe("brew_locks_held");
  } finally { release(); }
  expect((await run(deps, target)).decision).toBe("upgraded");
});
