import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { plan } from "../../scripts/after-merge-install";
import { program } from "../support/held-store";
import { generationJournal, saveState } from "../../src/ship/state";
import { newFileState } from "../../src/ship/parse";
import { sha256Hex } from "../../src/lib/hash";
import { lockShipState } from "../../src/lib/state-lock";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const old = "a".repeat(40), next = "b".repeat(40), label = "com.tokenlayer.ship";

function fixture() {
  fs.mkdirSync(".local", { recursive: true });
  const home = fs.mkdtempSync(join(process.cwd(), ".local/rollback-"));
  dirs.push(home);
  const config = join(home, ".config/tokenlayer"), root = join(config, "app");
  for (const sha of [old, next]) {
    fs.mkdirSync(join(root, sha), { recursive: true });
    fs.writeFileSync(join(root, sha, ".tokenlayer-commit"), sha + "\n");
  }
  fs.symlinkSync(next, join(root, "current"));
  const plist = join(home, "Library/LaunchAgents", label + ".plist");
  fs.mkdirSync(join(home, "Library/LaunchAgents"), { recursive: true });
  fs.writeFileSync(plist, "new");
  fs.writeFileSync(join(home, "old.plist"), "old");
  fs.writeFileSync(join(home, "loaded"), "yes");
  fs.writeFileSync(join(config, "ship.env"), "TOKENLAYER_SHIP_STATE=" + join(home, "custom") + "\n");
  const journal = join(home, "custom.generations"), log = journal + ".log";
  for (const name of [journal, join(config, "backfill-state.json.generations")]) {
    saveState(name, { version: 3, files: {}, legacyReplay: ["x".repeat(2048)] });
    const j = generationJournal(name);
    j.state.files.session = { inode: 1, identity: "id", ctimeMs: 1, mtimeMs: 1, generation: "reserved",
      harnessDecided: true, parser: newFileState("codex", "codex", Date.now()), fingerprint: sha256Hex("abc"), offset: 3 };
    j.reserve("session");
  }
  fs.writeFileSync(join(home, "plutil"), "#!/bin/sh\necho '{}'\n", { mode: 0o700 });
  fs.writeFileSync(join(home, "launchctl"), `#!/bin/sh
cd "$HOME"
link=$(readlink .config/tokenlayer/app/current)
case "$1" in
  print) test ! -f uncertain || exit 1
    if test ! -f loaded && test -f missing; then echo 'Could not find service' >&2; exit 1; fi
    test -f loaded || exit 113 ;;
  bootout)
    test -s custom.generations.log || exit 9
    echo "stop $link" >> events
    test ! -f fail || exit 1
    rm loaded
    if test -f loseSight; then touch uncertain; fi ;;
  bootstrap)
    if test -f loseBootstrap; then touch uncertain; exit 36; fi
    if test -f busy; then mv busy retried; echo 'Bootstrap failed: 5: Input/output error' >&2; exit 5; fi
    test ! -f loaded && test ! -s custom.generations.log && test ! -s .config/tokenlayer/backfill-state.json.generations.log || exit 8
    grep -q reserved custom.generations || exit 7
    echo "start $link $(cat "$3")" >> events ;;
  *) exit 6 ;;
esac
`, { mode: 0o700 });
  const pin = (...args: string[]) => program("scripts/deploy/pin.ts", { HOME: home, PATH: home + ":/usr/bin:/bin" }, args).ended;
  return { home, pin, log, current: () => fs.readlinkSync(join(root, "current")), events: () => fs.readFileSync(join(home, "events"), "utf8").trim().split("\n") };
}

for (const restart of [false, true]) test("use stops and folds before switching releases, restart=" + restart, async () => {
  const f = fixture();
  expect(await f.pin("use", old, ...(restart ? ["--restart", label] : []))).toMatchObject({ code: 0 });
  expect(f.events()).toEqual(["stop " + next, "start " + old + " new"]);
});

for (const loaded of [true, false]) test("rollback accepts missing service exit 1, loaded=" + loaded, async () => {
  const f = fixture();
  fs.writeFileSync(join(f.home, "missing"), "");
  if (!loaded) fs.unlinkSync(join(f.home, "loaded"));
  expect((await f.pin("use", old, "--restart", label)).code).toBe(0);
  expect(f.events()).toEqual([...(loaded ? ["stop " + next] : []), "start " + old + " new"]);
});

test("use bounds a stuck bootout and keeps the current pin", () => {
  const f = fixture(), preload = join(f.home, "timeout.ts");
  fs.writeFileSync(preload, `
    import { spyOn } from "bun:test";
    import * as child from "node:child_process";
    spyOn(child, "spawnSync").mockImplementation((command, args, options) => {
      if (command === "plutil") return { status: 0, stdout: "{}" };
      if (command === "launchctl" && args[0] === "print") return { status: 0 };
      if (command !== "launchctl" || args[0] !== "bootout") throw Error("unexpected command");
      console.log("bootout timeout", options.timeout);
      // Advance to the timeout immediately. Without one the outer deadline kills this process.
      if (!options.timeout) Bun.sleepSync(3000);
      return { status: null, error: Object.assign(Error("timeout"), { code: "ETIMEDOUT" }) };
    });
  `);
  const result = Bun.spawnSync([process.execPath, "--preload", preload, "scripts/deploy/pin.ts", "use", old], {
    env: { HOME: f.home, PATH: f.home }, timeout: 20_000, killSignal: "SIGKILL",
  });
  expect(result.stdout.toString().trim()).toBe("bootout timeout 40000");
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("cannot boot out " + label);
  expect(f.current()).toBe(next);
  expect(fs.statSync(f.log).size).toBeGreaterThan(0);
}, 30_000);

test("rollback retries launchd error 5 after bootout", async () => {
  const f = fixture();
  fs.writeFileSync(join(f.home, "busy"), "");
  expect((await f.pin("use", old)).code).toBe(0);
  expect(f.events()).toEqual(["stop " + next, "start " + old + " new"]);
});

for (const action of ["use", "install"]) test(action + " leaves an unloaded shipper stopped and prints the restart command last", async () => {
  const f = fixture();
  fs.unlinkSync(join(f.home, "loaded"));
  // Resolve a short install revision to the already staged, pre-journal release.
  fs.writeFileSync(join(f.home, "git"), `#!/bin/sh
case "$3" in
  rev-parse) echo ${old} ;;
  merge-base) exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const result = await f.pin(action, action === "install" ? old.slice(0, 9) : old);
  expect(result.code).toBe(0);
  expect(f.current()).toBe(old);
  expect(result.out.trim().split("\n").at(-1)).toContain("ship remains stopped. Run scripts/deploy/setup.sh use " + old + " --restart " + label);
  expect((await f.pin("use", old, "--restart", label)).code).toBe(0);
  expect(f.events()).toEqual(["start " + old + " new"]);
});

for (const fault of ["bootout", "fold"]) test("no pin change or bootstrap after failed " + fault, async () => {
  const f = fixture();
  if (fault === "bootout") fs.writeFileSync(join(f.home, "fail"), "");
  else fs.appendFileSync(f.log, "{\n");
  expect((await f.pin("use", old, "--restart", label)).code).not.toBe(0);
  expect(f.current()).toBe(next);
  expect(f.events()).toEqual(["stop " + next]);
  expect(fs.statSync(f.log).size).toBeGreaterThan(0);
});

test("printed ship and pin rollback use the guarded commands on each Mac", async () => {
  const f = fixture();
  const steps = plan({ sha: next, stamp: new Date().toISOString().replace(/[-:]|\.\d+/g, ""), clickhouse: "unused" });
  for (const mac of ["m1", "m4"]) {
    expect(steps.find(s => s.id === mac + "-ship")!.rollback).toContain('pin.ts" restore-ship "$B/com.tokenlayer.ship.plist"');
    const pin = steps.find(s => s.id === mac + "-pin")!.rollback;
    expect(pin).toContain(next + '/scripts/deploy/pin.ts" use $BEFORE --restart com.tokenlayer.ship');
    expect(pin).toContain("setup.sh use $BEFORE");
  }
  expect(await f.pin("restore-ship", join(f.home, "old.plist"))).toMatchObject({ code: 0 });
  expect(f.events()).toEqual(["stop " + next, "start " + next + " old"]);
});

for (const fault of ["uncertain", "loseSight", "loseBootstrap"]) test("unreadable rollback status: " + fault, async () => {
  const f = fixture();
  fs.writeFileSync(join(f.home, fault), "");
  const result = await f.pin("use", old);
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("Rerun the same rollback command");
  expect(result.err).not.toContain("retry the install");
  if (fault !== "uncertain") {
    expect(result.err).toContain(label + " may be stopped");
    expect(f.events()).toEqual(["stop " + next]);
  }
  if (fault === "loseBootstrap") {
    expect(f.current()).toBe(old);
    expect(result.err).toContain("rollback applied");
  } else {
    expect(f.current()).toBe(next);
    expect(fs.statSync(f.log).size).toBeGreaterThan(0);
  }
});

test("a writer still holding its lock before its first reservation prevents a pin change", async () => {
  const f = fixture();
  const unlock = lockShipState("fixture", join(f.home, ".config/tokenlayer/ship-state.json"), "fixture");
  try {
    expect((await f.pin("use", old)).code).not.toBe(0);
    expect(f.current()).toBe(next);
    expect(f.events()).toEqual(["stop " + next]);
  } finally { unlock(); }
});
