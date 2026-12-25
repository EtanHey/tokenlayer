import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { printedPid } from "../support/printed-pid";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "state-lock-")); mkdirSync(join(dir, "real")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A process that takes the lock of `path`, says so, and then runs `then`. */
const holder = (path: string, then = "") => Bun.spawn([process.execPath, "-e",
  `import { lockState } from "./src/lib/state-lock"; lockState("test", ${JSON.stringify(path)}, "Wait."); ${then}`],
  { cwd: join(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe", timeout: 8_000, killSignal: "SIGKILL" });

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

test("a killed holder's lock is free at once, also while a program it started still runs", async () => {
  const first = holder(join(dir, "real/state.json"), `console.log(Bun.spawn(["sleep", "8"], { stdout: "ignore" }).pid); setInterval(() => {}, 1000);`);
  let printed: Uint8Array | undefined;
  try { printed = (await first.stdout.getReader().read()).value; }
  finally { first.kill("SIGKILL"); await first.exited; }
  const orphan = printedPid(new TextDecoder().decode(printed)); // Throws before anything is signalled.
  try {
    process.kill(orphan, 0); // Still there, as the shipper's zstd can be.
    expect(await holder(join(dir, "real/state.json")).exited).toBe(0);
  } finally { process.kill(orphan, "SIGKILL"); }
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
