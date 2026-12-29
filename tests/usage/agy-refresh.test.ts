// Refresh usage for Antigravity: one requested read through the scheduled collector (src/usage/agy-quota.ts).
import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flockLock } from "../../src/lib/flock";
import { readAgyFile, refreshAgy, runOnce, withLock } from "../../src/usage/agy-quota";

const FAKE = join(import.meta.dir, "../fixtures/agy/fake-agy-refresh.ts");
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "tl-agy-refresh-"));
  dirs.push(dir);
  const count = join(dir, "spawns");
  const agy = (mode: "full" | "exit", release = "") => ({ dir, bin: process.execPath, args: [FAKE, mode, count, release] });
  const spawns = () => existsSync(count) ? readFileSync(count, "utf8").trim().split("\n").length : 0;
  return { dir, agy, spawns };
}

test("a refresh reads agy once and saves both pools with all four windows", async () => {
  const { dir, agy, spawns } = setup();
  const before = Date.now();
  const r = await refreshAgy(agy("full"));
  expect(r).toMatchObject({ provider: "antigravity", outcome: "read", joined: null, error: null });
  expect(Date.parse(r.read_at!)).toBeGreaterThanOrEqual(before - 1000);
  expect(spawns()).toBe(1);
  const file = (await readAgyFile(join(dir, "agy-quota.json")))!;
  expect(file.pools.map(p => [p.id, p.weekly.left_pct, p.five_hour.left_pct])).toEqual([["gemini", 72.6, 41], ["other", 88, 95]]);
  expect(file.pools.every(p => p.weekly.refreshes_at && p.five_hour.refreshes_at)).toBe(true);
});

test("a failed refresh dates the attempt and keeps the earlier reading", async () => {
  const { dir, agy } = setup();
  const READ = Date.now();
  await runOnce({ ...agy("full"), now: () => READ });
  const r = await refreshAgy({ ...agy("exit"), now: () => READ + 60_000 });
  expect(r).toEqual({ provider: "antigravity", outcome: "failed", joined: null, requested_at: new Date(READ + 60_000).toISOString(),
    attempted_at: new Date(READ + 60_000).toISOString(), read_at: new Date(READ).toISOString(), error: "garbled" });
  const file = (await readAgyFile(join(dir, "agy-quota.json")))!;
  expect(file.read_at).toBe(new Date(READ).toISOString());
  expect(file.pools).toHaveLength(2);
});

test("a refresh during the scheduled read waits for it and reports that read, without a second agy run", async () => {
  const { dir, agy, spawns } = setup();
  const release = join(dir, "release");
  const scheduled = runOnce(agy("full", release));
  while (!existsSync(join(dir, "agy-quota.lock")) || spawns() === 0) await Bun.sleep(20);
  let observedBusy = false;
  const r = await refreshAgy({
    ...agy("full"),
    // The polling interval is read only after runOnce reports busy and the lock still exists.
    get pollMs() {
      observedBusy = true;
      writeFileSync(release, "");
      return 25;
    },
  });
  expect(observedBusy).toBe(true);
  expect((await scheduled).error).toBeNull();
  expect(r).toMatchObject({ outcome: "read", joined: "scheduled", error: null });
  expect(spawns()).toBe(1);
});

test("a refresh joins a scheduled reader between flock and PID marker creation", async () => {
  const { dir, agy, spawns } = setup();
  const marker = join(dir, "agy-quota.lock");
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const open = fs.open;
  const gate = spyOn(fs, "open").mockImplementationOnce(async (path, flags, mode) => {
    if (path !== marker || flags !== "wx") throw Error("missed marker creation");
    started.resolve();
    await resume.promise;
    return open(path, flags, mode);
  });
  const scheduled = runOnce(agy("full"));
  try {
    await Promise.race([started.promise, scheduled.then(() => { throw Error("missed scheduled reader"); })]);
    expect(existsSync(marker)).toBe(false);
    expect(spawns()).toBe(0);
    const r = await refreshAgy({
      ...agy("exit"), waitMs: 2_000,
      get pollMs() { resume.resolve(); return 10; },
    });
    expect(r).toMatchObject({ outcome: "read", joined: "scheduled", error: null });
    expect(r.attempted_at).toBe((await scheduled).file!.attempted_at);
    expect(spawns()).toBe(1);
  } finally {
    resume.resolve();
    gate.mockRestore();
    await scheduled;
  }
});

test("a startup lock at the deadline keeps a same-millisecond previous attempt from counting as a join", async () => {
  const { dir, agy, spawns } = setup();
  const stamp = Date.now(), now = () => stamp;
  await runOnce({ ...agy("full"), now });
  const release = flockLock(join(dir, "agy-quota.lock.flock"))!;
  try {
    const r = await refreshAgy({ ...agy("exit"), now, waitMs: 0 });
    expect(r).toMatchObject({ outcome: "busy", joined: null, error: "busy", read_at: new Date(stamp).toISOString() });
    expect(spawns()).toBe(1);
  } finally { release(); }
});

test.each([false, true])("a lost startup lock leaves refresh busy with no new attempt (prior file: %s)", async prior => {
  const { dir, agy, spawns } = setup();
  const stamp = Date.now();
  if (prior) await runOnce({ ...agy("full"), now: () => stamp - 60_000 });
  let release = flockLock(join(dir, "agy-quota.lock.flock"));
  try {
    const r = await refreshAgy({
      ...agy("exit"), now: () => stamp,
      get waitMs() { release!(); release = undefined; return 2_000; },
      get pollMs(): number { throw Error("waited after the owner dropped its lock"); },
    });
    expect(r).toMatchObject({ outcome: "busy", joined: null, error: "busy",
      read_at: prior ? new Date(stamp - 60_000).toISOString() : null });
    expect(spawns()).toBe(prior ? 1 : 0);
  } finally { release?.(); }
});

test("a refresh that cannot get the lock in time says so and changes nothing", async () => {
  const { dir, agy, spawns } = setup();
  const READ = Date.now();
  await runOnce({ ...agy("full"), now: () => READ });
  let release!: () => void;
  const held = withLock(dir, () => new Promise<void>(resolve => { release = resolve; }));
  while (!release) await Bun.sleep(5);
  const r = await refreshAgy({ ...agy("full"), waitMs: 150, pollMs: 25 });
  release();
  await held;
  expect(r).toMatchObject({ outcome: "busy", joined: null, error: "busy", read_at: new Date(READ).toISOString() });
  expect(spawns()).toBe(1);
});
