import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyError, LOCK_MAX_AGE_MS, parseAgyUsage, readAgyFile, readAgyPanel, runOnce, screenText, validAgyFile, withLock } from "../../src/usage/agy-quota";

const RAW = readFileSync(join(import.meta.dir, "../fixtures/agy/usage-panel.raw"), "utf8");
const FAKE = join(import.meta.dir, "../fixtures/agy/fake-agy.ts");
const MIN = 60_000, H = 60 * MIN, D = 24 * H;
const READ = Math.floor(Date.now() / MIN) * MIN - 5 * MIN; // relative: the date audit allows no fixed dates here
const at = (t: number) => new Date(t).toISOString();
const dirs: string[] = [];
const scratch = () => { const d = mkdtempSync(join(tmpdir(), "agy-quota-")); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const code = async (p: Promise<unknown>) => { try { await p; return "resolved"; } catch (e) { return e instanceof AgyError ? e.code : String(e); } };

test("the recorded agy /usage panel gives both pools, each with its weekly and five-hour limit, refresh times and models", () => {
  expect(RAW).not.toMatch(/@/); // the fixture's Account line was removed before it was committed
  expect(parseAgyUsage(RAW, READ)).toEqual({
    read_at: at(READ),
    pools: [
      { id: "gemini", label: "Gemini models",
        models: ["Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen", "Orchestrator (Neon)", "Orchestrator (Carbon)", "Orchestrator (Argon)"],
        weekly: { left_pct: 72.62, refreshes_at: at(READ + 6 * D + 6 * H + 20 * MIN) }, // "Refreshes in 6d 6h 20m"
        five_hour: { left_pct: 96.1, refreshes_at: at(READ + 4 * H + 51 * MIN) } }, // "4h 51m"
      { id: "other", label: "Claude and GPT models", models: ["Claude Opus 5.5", "Claude Sonnet 5.5"],
        weekly: { left_pct: 50, refreshes_at: at(READ + 2 * D + 19 * H + 50 * MIN) },
        five_hour: { left_pct: 100, refreshes_at: null } }, // "Quota available": full, no refresh time
    ],
  });
});

test("a panel drawn as \"Loading quota summary...\" first, then filled in place, still reads (recorded on the M1)", () => {
  const loading = readFileSync(join(import.meta.dir, "../fixtures/agy/usage-panel-loading.txt"), "utf8");
  expect(loading).not.toMatch(/@/);
  const q = parseAgyUsage(loading, READ);
  expect(q.pools.map(p => [p.id, p.models.length, p.weekly.left_pct, p.five_hour.left_pct, p.five_hour.refreshes_at])).toEqual([
    ["gemini", 6, 69.18, 82.36, at(READ + 4 * H + 38 * MIN)], ["other", 2, 50, 100, null]]);
  // Before the pools arrive the panel is not a reading yet.
  expect(() => parseAgyUsage(loading.slice(0, loading.indexOf("GEMINI MODELS")), READ)).toThrow("garbled");
});

// Dashboard v3 A2: a pool whose WEEKLY limit is used up prints "Disabled: ..." where its five-hour bar would be.
const EXHAUSTED = readFileSync(join(import.meta.dir, "../fixtures/agy/usage-panel-weekly-exhausted.raw"), "utf8");
test("a pool whose weekly limit is used up keeps its 0% weekly meter; its five-hour meter is off, never guessed or dropped", () => {
  expect(EXHAUSTED).not.toMatch(/@/);
  expect(parseAgyUsage(EXHAUSTED, READ)).toEqual({
    read_at: at(READ),
    pools: [
      { id: "gemini", label: "Gemini models",
        models: ["Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen", "Orchestrator (Neon)", "Orchestrator (Carbon)", "Orchestrator (Argon)"],
        weekly: { left_pct: 48.43, refreshes_at: at(READ + 6 * D + 3 * H + 12 * MIN) },
        five_hour: { left_pct: 0, refreshes_at: at(READ + H + 44 * MIN) } }, // a five-hour bar at 0.00% still reads
      { id: "other", label: "Claude and GPT models", models: ["Claude Opus 5.5", "Claude Sonnet 5.5"],
        weekly: { left_pct: 0, refreshes_at: at(READ + 2 * D + 16 * H + 43 * MIN) },
        five_hour: { left_pct: null, refreshes_at: null, off: "weekly" } },
    ],
  });
});

test("an unknown \"Disabled:\" wording keeps the pool, with its five-hour meter off for an unknown reason", () => {
  const raw = screenText(EXHAUSTED).replace(/Disabled: [^\n]+/, "Disabled: Something new happened.");
  expect(parseAgyUsage(raw, READ).pools[1].five_hour).toEqual({ left_pct: null, refreshes_at: null, off: "unknown" });
  // "Disabled:" on its own, with no five-hour heading before it, is not a meter.
  const noHeading = screenText(EXHAUSTED).replace(/(CLAUDE AND GPT MODELS[\s\S]*?)Five Hour Limit Remaining/, "$1");
  expect(parseAgyUsage(noHeading, READ).pools.map(p => p.id)).toEqual(["gemini"]);
});

test("a \"Disabled:\" line cut mid-way by a terminal read is not judged until its line ends (R-267 N1)", () => {
  const text = screenText(EXHAUSTED);
  const cut = text.slice(0, text.indexOf("hit your weekly limit"));
  expect(parseAgyUsage(cut, READ).pools.map(p => p.id)).toEqual(["gemini"]); // the cut pool is not yet complete
  expect(parseAgyUsage(cut + "hit your weekly limit, the rest.\n", READ).pools[1].five_hour).toEqual({ left_pct: null, refreshes_at: null, off: "weekly" });
});

test("the reader counts an off five-hour meter as a complete pool (both pools, no wait for a bar that never comes)", async () => {
  const dir = scratch();
  const q = await readAgyPanel({ bin: process.execPath, args: [FAKE, "weekly-out"], cwd: dir, now: () => READ });
  expect(q.pools.map(p => [p.id, p.weekly.left_pct, p.five_hour.left_pct, "off" in p.five_hour ? p.five_hour.off : null]))
    .toEqual([["gemini", 48.43, 0, null], ["other", 0, null, "weekly"]]);
}, 20_000);

test("the private file keeps an off five-hour meter; a bad off value or a number beside it is refused", () => {
  const off = { left_pct: null, refreshes_at: null, off: "weekly" as const };
  const pool = { id: "other", models: [], weekly: { left_pct: 0, refreshes_at: at(READ + 2 * D) }, five_hour: off };
  const raw = { read_at: at(READ), attempted_at: at(READ), last_error: null, pools: [pool] };
  expect(validAgyFile(raw)!.pools).toEqual([{ id: "other", label: "Claude and GPT models", models: [], weekly: pool.weekly, five_hour: off }]);
  for (const bad of [{ ...off, off: "rm -rf" }, { ...off, left_pct: 40 }, { ...off, refreshes_at: at(READ + H) }])
    expect(validAgyFile({ ...raw, pools: [{ ...pool, five_hour: bad }] })!.pools).toEqual([]);
  // The weekly meter is never off: a pool whose weekly meter is not a number is not offered.
  expect(validAgyFile({ ...raw, pools: [{ ...pool, weekly: off }] })!.pools).toEqual([]);
});

test("the parsed reading carries no account line, whatever the panel printed there", () => {
  const withAccount = RAW.replace("(account removed)", "someone" + "@" + "example.com");
  const out = JSON.stringify(parseAgyUsage(withAccount, READ));
  expect(out).not.toContain("example.com");
  expect(out).not.toContain("Account");
});

test("\"Quota available\" on a weekly limit is also 100% left with no refresh time", () => {
  const raw = screenText(RAW).replace(/\[█+░*\] 72\.62%\n\s*Refreshes in 6d 6h 20m/, "[███] 100.00%\n    Quota available");
  expect(parseAgyUsage(raw, READ).pools[0].weekly).toEqual({ left_pct: 100, refreshes_at: null });
});

test("a pool missing from the panel is left out; the other pool still reads", () => {
  const text = screenText(RAW);
  const onlyOther = text.slice(0, text.indexOf("GEMINI MODELS")) + text.slice(text.indexOf("CLAUDE AND GPT MODELS"));
  expect(parseAgyUsage(onlyOther, READ).pools.map(p => p.id)).toEqual(["other"]);
  // A pool cut off before its five-hour refresh line is incomplete, so it is not offered.
  const cut = text.slice(0, text.indexOf("Refreshes in 2d 19h 50m"));
  expect(parseAgyUsage(cut, READ).pools.map(p => p.id)).toEqual(["gemini"]);
});

test("a garbled or absent panel is an error, never an empty or invented reading", () => {
  expect(() => parseAgyUsage("agy started\r\n? for shortcuts", READ)).toThrow("no-panel");
  const text = screenText(RAW);
  for (const bad of [text.replaceAll("%", ""), text.replace(/\d+\.\d+%/g, "140.00%"), text.replace(/Refreshes in [^\n]+/g, "Refreshes in soon")])
    expect(() => parseAgyUsage(bad, READ)).toThrow("garbled");
});

test("the reader types /usage, presses Enter only after the slash menu offers it, reads the panel and stops agy", async () => {
  const dir = scratch(), log = join(dir, "sent.log");
  const sent: string[] = [];
  const q = await readAgyPanel({ bin: process.execPath, args: [FAKE, "ok", log], cwd: dir, now: () => READ, sent: s => sent.push(s) });
  expect(q.pools.map(p => [p.id, p.weekly.left_pct, p.five_hour.left_pct])).toEqual([["gemini", 72.62, 96.1], ["other", 50, 100]]);
  expect(sent.join("")).toBe("/usage\r\x1b\x03\x03"); // nothing else: no prompt text, ever
  expect(readFileSync(log, "utf8")).toBe("/usage\r\x1b\x03");  // the second Ctrl-C finds agy already gone
}, 20_000);

test("without agy's slash menu the reader never presses Enter (no prompt can reach a model)", async () => {
  const dir = scratch(), log = join(dir, "sent.log");
  expect(await code(readAgyPanel({ bin: process.execPath, args: [FAKE, "no-menu", log], cwd: dir }))).toBe("no-menu");
  expect(readFileSync(log, "utf8")).not.toContain("\r");
}, 20_000);

test("a hung agy times out and is killed within the hard deadline", async () => {
  const dir = scratch(), started = Date.now();
  expect(await code(readAgyPanel({ bin: process.execPath, args: [FAKE, "hang"], cwd: dir, timeoutMs: 2000 }))).toBe("timeout");
  expect(Date.now() - started).toBeLessThan(2000 + 7000); // deadline + Esc/Ctrl-C/SIGTERM/SIGKILL grace
}, 20_000);

test("an agy that ignores Esc, Ctrl-C and SIGTERM is still stopped", async () => {
  const dir = scratch(), pidFile = join(dir, "sent.log");
  const q = await readAgyPanel({ bin: process.execPath, args: [FAKE, "stubborn", pidFile], cwd: dir, now: () => READ });
  expect(q.pools).toHaveLength(2);
}, 20_000);

test("a process agy started that ignores HUP and TERM is stopped with agy (the whole process group)", async () => {
  const dir = scratch(), pidFile = join(dir, "child.pid");
  const q = await readAgyPanel({ bin: process.execPath, args: [FAKE, "child", join(dir, "sent.log"), pidFile], cwd: dir, now: () => READ });
  expect(q.pools).toHaveLength(2);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  expect(pid).toBeGreaterThan(0);
  let alive = true;
  for (let i = 0; i < 20 && alive; i++) { try { process.kill(pid, 0); await Bun.sleep(100); } catch { alive = false; } }
  if (alive) process.kill(pid, "SIGKILL");
  expect(alive).toBe(false);
}, 20_000);

test("a missing agy binary is named as such", async () => {
  expect(await code(readAgyPanel({ bin: join(scratch(), "no-such-agy"), timeoutMs: 3000 }))).toBe("no-agy");
}, 20_000);

const receiptPath = (dir: string) => join(dir, "agy-runs.jsonl");
const receipts = (dir: string) => readFileSync(receiptPath(dir), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
const startup = { spawn: "ok", pid: expect.any(Number), first_byte_ms: null, raw_bytes: 0, ready_ms: null,
  exit_code: null, signal: null, alive_at_ready_cutoff: false, error: "no-agy" } as const;
const fakeRun = (dir: string, mode: string, timeoutMs = 30_000) =>
  runOnce({ dir, bin: process.execPath, args: [FAKE, mode], timeoutMs });

test("the default reader accepts a ready footer after the old 15 s cutoff", async () => {
  const dir = scratch(), log = join(dir, "sent.log");
  const result = await runOnce({ dir, bin: process.execPath, args: [FAKE, "late-ready", log] });
  expect(result.error).toBeNull();
  expect(result.file?.pools.map(pool => pool.id)).toEqual(["gemini", "other"]);
  expect(readFileSync(log, "utf8")).toBe("/usage\r\x1b\x03");
  const [receipt] = receipts(dir);
  expect(receipt).toMatchObject({ spawn: "ok", alive_at_ready_cutoff: null, error: null });
  expect(receipt.ready_ms).toBeGreaterThan(15_000);
  expect(existsSync(join(dir, "agy-quota.lock"))).toBe(false);
}, 50_000);

test.each([
  ["silent-exit", { ...startup, exit_code: 7 }],
  ["escape-exit", { ...startup, first_byte_ms: expect.any(Number), raw_bytes: 7, exit_code: 8, error: "not-ready" }],
  ["hang", { ...startup, alive_at_ready_cutoff: true, error: "timeout" }],
] as const)("startup receipt for %s records the exact fields and pre-cleanup child state", async (mode, expected) => {
  const dir = scratch();
  expect((await fakeRun(dir, mode, mode === "hang" ? 1000 : 30_000)).error).toBe(expected.error);
  expect(receipts(dir)).toEqual([expected]);
}, 20_000);

test("a spawn failure records its code without process or PTY measurements", async () => {
  const dir = scratch();
  expect((await runOnce({ dir, bin: join(dir, "no-such-agy") })).error).toBe("no-agy");
  expect(receipts(dir)).toEqual([{ ...startup, spawn: "ENOENT", pid: null, alive_at_ready_cutoff: null }]);
});

test("the receipt keeps the newest 500 lines in order", async () => {
  const dir = scratch();
  const older = Array.from({ length: 501 }, (_, pid) => ({ ...startup, pid: pid + 1, exit_code: 7 }));
  writeFileSync(receiptPath(dir), older.map(row => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 });
  await fakeRun(dir, "silent-exit");
  expect(receipts(dir)).toEqual([...older.slice(2), { ...startup, exit_code: 7 }]);
});

test("one reader at a time: a live lock refuses, a dead owner's lock is taken over", async () => {
  const dir = scratch();
  writeFileSync(join(dir, "agy-quota.lock"), String(process.pid));
  expect(await code(withLock(dir, async () => 1))).toBe("busy");
  writeFileSync(join(dir, "agy-quota.lock"), "999999");
  expect(await withLock(dir, async () => 7)).toBe(7);
  expect(existsSync(join(dir, "agy-quota.lock"))).toBe(false);
});

test("an old lock is stale even when its pid is alive again (reboot, pid reuse); a just-created empty lock is busy", async () => {
  const dir = scratch(), lock = join(dir, "agy-quota.lock");
  writeFileSync(lock, String(process.pid)); // a live pid
  const later = () => Date.now() + LOCK_MAX_AGE_MS + 1000;
  expect(await withLock(dir, async () => 8, later)).toBe(8);
  writeFileSync(lock, ""); // a reader between creating the lock and writing its pid
  expect(await code(withLock(dir, async () => 1))).toBe("busy");
  expect(await withLock(dir, async () => 9, later)).toBe(9);
});

test("a run writes a private file and receipt; a failed run keeps the last good reading", async () => {
  const dir = scratch(), file = join(dir, "agy-quota.json");
  const ok = await runOnce({ dir, bin: process.execPath, args: [FAKE, "ok"], now: () => READ });
  expect(ok.error).toBeNull();
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(receiptPath(dir)).mode & 0o777).toBe(0o600);
  expect(receipts(dir)).toEqual([{ ...startup, first_byte_ms: expect.any(Number), raw_bytes: expect.any(Number),
    ready_ms: expect.any(Number), alive_at_ready_cutoff: null, error: null }]);
  const [row] = receipts(dir);
  expect(row.pid).toBeGreaterThan(0);
  expect(row.first_byte_ms).toBeGreaterThanOrEqual(0);
  expect(row.ready_ms).toBeGreaterThanOrEqual(row.first_byte_ms);
  expect(row.raw_bytes).toBeGreaterThanOrEqual(Buffer.byteLength(RAW));
  const good = await readAgyFile(file);
  expect(good).toMatchObject({ read_at: at(READ), last_error: null });
  expect(good!.pools).toHaveLength(2);
  const failed = await runOnce({ dir, bin: process.execPath, args: [FAKE, "hang"], timeoutMs: 1500, now: () => READ + 600_000 });
  expect(failed.error).toBe("timeout");
  expect(await readAgyFile(file)).toEqual({ ...good!, attempted_at: new Date(READ + 600_000).toISOString(), last_error: "timeout" });
  chmodSync(file, 0o644);
  expect(await readAgyFile(file)).toBeNull(); // not private: not read
}, 30_000);

test("the file is rebuilt from untrusted JSON: unknown keys, pools and strings are dropped", () => {
  const raw = { read_at: at(READ), attempted_at: at(READ + 5000), last_error: "rm -rf", secret: "x",
    pools: [{ id: "gemini", label: "<b>", models: ["Gemini 4 Neon", "a@b.c", "<script>"], extra: 1,
      weekly: { left_pct: 72.62, refreshes_at: at(READ + 6 * D) }, five_hour: { left_pct: 96.1, refreshes_at: null } },
    { id: "bogus", weekly: { left_pct: 1, refreshes_at: null }, five_hour: { left_pct: 1, refreshes_at: null } }] };
  expect(validAgyFile(raw)).toEqual({ read_at: at(READ), attempted_at: at(READ + 5000), last_error: null,
    pools: [{ id: "gemini", label: "Gemini models", models: ["Gemini 4 Neon"],
      weekly: { left_pct: 72.62, refreshes_at: at(READ + 6 * D) }, five_hour: { left_pct: 96.1, refreshes_at: null } }] });
  expect(validAgyFile({ ...raw, attempted_at: "yesterday" })).toBeNull();
  expect(validAgyFile({ ...raw, pools: [{ ...raw.pools[0], weekly: { left_pct: 101, refreshes_at: null } }] })?.read_at).toBeNull();
});
