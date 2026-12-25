import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { printedPid } from "../support/printed-pid";
import { processGone } from "../support/process-gone";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "state-lock-")); mkdirSync(join(dir, "real")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A process that takes the lock of `path`, says so, and then runs `then`. */
const holder = (path: string, then = "", env: Record<string, string | undefined> = process.env) => Bun.spawn([process.execPath, "-e",
  `import { lockState } from "./src/lib/state-lock"; lockState("test", ${JSON.stringify(path)}, "Wait."); ${then}`],
  { env, cwd: join(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe", timeout: 8_000, killSignal: "SIGKILL" });

test("two names for one state file meet the same lock", async () => {
  symlinkSync(join(dir, "real"), join(dir, "alias"));
  const first = holder(join(dir, "real/state.json"), `console.log("held"); setInterval(() => {}, 1000);`);
  try {
    await first.stdout.getReader().read();
    const second = holder(join(dir, "alias/state.json"));
    expect(await second.exited).toBe(1);
    expect(await new Response(second.stderr).text()).toContain("is in use by another process");
  } finally { first.kill("SIGKILL"); await first.exited; }
}, 10_000);

for (const target of ["real.json", "missing.json"]) test(`a state file that is a link (to ${target}) is refused, and nothing is made`, async () => {
  writeFileSync(join(dir, "real/real.json"), "{}");
  symlinkSync(target, join(dir, "real/alias.json"));
  const child = holder(join(dir, "real/alias.json"));
  const [code, err] = [await child.exited, await new Response(child.stderr).text()];
  expect({ code, err }).toEqual({ code: 1, err: `test: ${join(dir, "real/alias.json")} is a link, and a save would put a file in its place. Nothing was changed. Name the file itself.\n` });
  expect(readdirSync(join(dir, "real")).sort()).toEqual(["alias.json", "real.json"]);
}, 10_000);

// Root reads every file, whatever its mode.
test.skipIf(process.getuid!() === 0)("a lock file that cannot be read gives its own cause, not another process", async () => {
  const lock = join(dir, "real/state.json.lock");
  writeFileSync(lock, "");
  chmodSync(lock, 0o200);
  const child = holder(join(dir, "real/state.json"));
  expect(await child.exited).toBe(1);
  const err = await new Response(child.stderr).text();
  expect(err).toContain("EACCES");
  expect(err).not.toContain("in use");
}, 10_000);

test("a killed holder's lock is free at once, also while a program it started still runs", async () => {
  const first = holder(join(dir, "real/state.json"), `console.log(Bun.spawn(["sleep", "8"], { stdout: "ignore" }).pid); setInterval(() => {}, 1000);`,
    // CI's `bun test --no-orphans` passes this on, and on Linux the sleep then dies with its parent. launchd sets no such flag.
    { ...process.env, BUN_FEATURE_FLAG_NO_ORPHANS: undefined });
  let printed: Uint8Array | undefined;
  try { printed = (await first.stdout.getReader().read()).value; }
  finally { first.kill("SIGKILL"); await first.exited; }
  const orphan = printedPid(new TextDecoder().decode(printed)); // Throws before anything is signalled.
  try {
    const next = await holder(join(dir, "real/state.json")).exited;
    expect(processGone(orphan)).toBe(false); // Still running after the lock was taken, as the shipper's zstd can be.
    expect(next).toBe(0);
  } finally { try { process.kill(orphan, "SIGKILL"); } catch { /* already gone: the check above says so */ } }
}, 10_000);

test("a child that printed no process number is an error, never a number to signal", () => {
  for (const text of ["", "\n", "0", "1", "-5", "12.5", "1e3", "12 13", "error"]) expect(() => printedPid(text), text).toThrow("no process number");
  expect(printedPid("4321\n")).toBe(4321);
});

test("a lock file that cannot be made gives its own cause, not another process", async () => {
  writeFileSync(join(dir, "file"), "");
  const child = holder(join(dir, "file/state.json"));
  expect(await child.exited).toBe(1);
  const err = await new Response(child.stderr).text();
  expect(err).toMatch(/ENOTDIR|EEXIST/);
  expect(err).not.toContain("in use");
}, 10_000);
