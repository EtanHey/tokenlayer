import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runner, type Runner } from "../../src/hubupdate/probe";
import { flockLock, run } from "../../src/hubupdate/run";
import { flat, seed, setup as setupWorld, state, type World } from "./world";

const dirs: string[] = [];
const setup = (enabled = true) => setupWorld(enabled, w => dirs.push(w.dir));
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const scans = (w: World) => w.calls.filter(a => a.includes("+d"));

function formulaLock(w: World, dir: string) {
  const base = w.dispatch.bind(w);
  w.dispatch = args => args[1] === "--cellar" ? join(dir, "Cellar/cliproxyapi") : base(args);
  const locks = join(dir, "var/homebrew/locks");
  mkdirSync(locks, { recursive: true });
  return join(locks, "cliproxyapi.formula.lock");
}

test("recovery can discard a partial save when the formula lock is missing", async () => {
  const { w, target, dir } = await setup();
  const path = formulaLock(w, dir);
  seed(dir, { journal: { id: "partial", step: "saving", startedAt: new Date(w.clock).toISOString(), from: w.linked, to: "8.0.70" } });
  const env = Bun.which("lsof") ? undefined : { PATH: dir };
  if (env) writeFileSync(join(dir, "lsof"), '#!/bin/sh\necho "lsof: status error on $3: No such file or directory" >&2\nexit 1\n', { mode: 0o700 });
  const scan: Runner = (args, timeout, extra, spawn, output) => {
    if (args[0] !== "lsof") return w.run(args, timeout, extra, spawn);
    expect(args.at(-1)).toBe(path);
    return runner(args, timeout, env, spawn, output);
  };
  expect(await run(w.deps({ run: scan }), target)).toMatchObject({ decision: "recovered", reason: "discarded_partial_save" });
  expect(state(dir).journal).toBeUndefined();
});

for (const [scenario, script] of [
  ["exit 2", "exit 2"],
  ["warning and exit 2", "echo warning >&2\nexit 2"],
  ["existing lock", "echo warning >&2\nexit 1"],
  ["lock appears during scan", ': > "$3"\necho warning >&2\nexit 1'],
  ["invalid parent", "echo warning >&2\nexit 1"],
]) {
  test(`recovery preserves the partial save after the child exits: ${scenario}`, async () => {
    const { w, target, dir } = await setup();
    const path = formulaLock(w, dir);
    if (scenario === "existing lock") writeFileSync(path, "");
    if (scenario === "invalid parent") {
      const locks = join(dir, "var/homebrew/locks");
      rmSync(locks, { recursive: true });
      writeFileSync(locks, "");
    }
    const startedAt = new Date(w.clock).toISOString();
    seed(dir, { journal: { id: "partial", step: "saving", startedAt, from: w.linked, to: "8.0.70",
      child: { pid: 700, cmd: "ditto", since: startedAt } } });
    const saved = join(target.stateDir, "state.json");
    const before = readFileSync(saved, "utf8");
    const backup = join(target.stateDir, "backups", "partial");
    mkdirSync(backup, { recursive: true });
    writeFileSync(join(backup, "config"), "original");
    writeFileSync(join(dir, "lsof"), "#!/bin/sh\n" + script, { mode: 0o700 });
    const scan: Runner = (args, timeout, env, spawn, output) => args[0] === "lsof"
      ? runner(args, timeout, { PATH: dir }, spawn, output) : w.run(args, timeout, env, spawn);
    expect(await run(w.deps({ run: scan }), target)).toMatchObject({ decision: "command_still_running", reason: "brew_lock_unknown" });
    expect(readFileSync(saved, "utf8")).toBe(before);
    expect(readFileSync(join(backup, "config"), "utf8")).toBe("original");
    expect(w.mutations()).toEqual([]);
  });
}

test("a quiet dry run still recommends upgrading without starting a journal", async () => {
  const { w, target, dir } = await setup(false);
  expect(await run(w.deps(), target)).toMatchObject({ decision: "would_upgrade_now", reason: "in_flight_zero_window" });
  expect(state(dir).journal).toBeUndefined();
  expect(w.mutations()).toEqual([]);
});

test("dry run notices a holder that arrived during the idle wait", async () => {
  const { w, target } = await setup(false);
  const base = w.dispatch.bind(w);
  w.dispatch = args => args.includes("+d") && w.polls > 0 ? "456\n" : base(args);
  expect(await run(w.deps(), target)).toMatchObject({ decision: "brew_busy", reason: "brew_locks_held" });
  expect(scans(w)).toHaveLength(2);
  expect(w.mutations()).toEqual([]);
});

test("scan fails closed when a helper inherits stderr after lsof exits", async () => {
  const { w, target, dir } = await setup();
  const pidFile = join(dir, "helper.pid");
  writeFileSync(join(dir, "lsof"), '#!/bin/sh\n/bin/sleep 30 >/dev/null &\necho $! > "$PATH/helper.pid"\nexit 1\n', { mode: 0o700 });
  const scan: Runner = args => runner(args, 15_000, { PATH: dir });
  const pending = run(w.deps({ run: scan }), target);
  try {
    const result = await Promise.race([pending, Bun.sleep(4000).then(() => null)]);
    expect(result?.reason).toBe("brew_lock_unknown");
  } finally {
    try {
      const pid = Number(readFileSync(pidFile, "utf8"));
      if (pid > 1) process.kill(pid, "SIGKILL");
    } finally {
      await pending;
    }
  }
});

test("hubupdate run exits 1 for unknown locks and 0 for a known holder", async () => {
  const { dir, target } = await setup(false);
  const config = join(dir, "target.json");
  writeFileSync(config, JSON.stringify({ ...target, envFile: join(dir, "empty.env") }));
  function check(script: string) {
    writeFileSync(join(dir, "lsof"), "#!/bin/sh\n" + script, { mode: 0o700 });
    const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/hubupdate/main.ts"), "run", "--target", config],
      { env: { HOME: dir, PATH: dir } });
    const result = JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!);
    return [child.exitCode, result.decision, result.reason];
  }
  expect(check("echo 321")).toEqual([0, "brew_busy", "brew_locks_held"]);
  expect(check("echo warning >&2\nexit 1")).toEqual([1, "brew_busy", "brew_lock_unknown"]);
}, 20_000);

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
