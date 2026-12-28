import { afterAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processGone } from "../support/process-gone";
import { AgyError, LOCK_MAX_AGE_MS, parseAgyUsage, readAgyFile, readAgyUsage, runOnce, validAgyFile, withLock } from "../../src/usage/agy-quota";

const FAKE = join(import.meta.dir, "../fixtures/agy/fake-agy.ts");
const MIN = 60_000, D = 24 * 60 * MIN;
const READ = Math.floor(Date.now() / MIN) * MIN - 5 * MIN;
const at = (t: number) => new Date(t).toISOString();
const dirs: string[] = [];
const scratch = () => { const d = mkdtempSync(join(tmpdir(), "agy-quota-")); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const code = async (p: Promise<unknown>) => {
  try { await p; return "resolved"; } catch (e) { return e instanceof AgyError ? e.code : "unexpected"; }
};
const receiptPath = (dir: string) => join(dir, "agy-runs.jsonl");
const receipts = (dir: string) => readFileSync(receiptPath(dir), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
const options = (mode: string, args: string[] = []) => ({ bin: process.execPath, args: [FAKE, mode, ...args] });
const parse = (groups: unknown[], status = "SUCCESS", name = "usage") =>
  parseAgyUsage(JSON.stringify({ status, command: { name, data: { groups } } }), READ);

const weekly = { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.7262, reset_time: at(READ + D) };
const fiveHour = { id: "gemini-5h", window: "5h", remaining_fraction: 1 };
const gemini = (buckets: unknown[]) => ({
  name: "Gemini Models",
  description: "Models within this group: Gemini 4 Neon, Orchestrator (Argon)",
  buckets,
});

test("keeps reported models, exact zeros and no-reset sentinels", () => {
  const result = parse([
    gemini([weekly, { ...fiveHour, remaining_fraction: 0, reset_time: at(READ + MIN) }]),
    { name: "Claude and GPT models", buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: new Date(0).toISOString() }] },
  ]);
  expect(result).toEqual({ read_at: at(READ), pools: [
    { id: "gemini", label: "Gemini models", models: ["Gemini 4 Neon", "Orchestrator (Argon)"],
      weekly: { left_pct: weekly.remaining_fraction * 100, refreshes_at: at(READ + D) },
      five_hour: { left_pct: 0, refreshes_at: at(READ + MIN) } },
    { id: "other", label: "Claude and GPT models", models: [],
      weekly: { left_pct: null, refreshes_at: null }, five_hour: { left_pct: 100, refreshes_at: null } },
  ] });
  expect(validAgyFile({ ...result, attempted_at: at(READ), last_error: null })?.pools).toEqual(result.pools);
});

test("an explicit disabled flag wins over a numeric fraction and only a reported reason identifies weekly exhaustion", () => {
  const disabled = { ...fiveHour, disabled: true };
  for (const [description, off] of [["You have hit your weekly limit.", "weekly"], [undefined, "unknown"]] as const) {
    const result = parse([gemini([{ ...weekly, remaining_fraction: 0 }, { ...disabled, description }])]);
    expect(result.pools[0].weekly.left_pct).toBe(0);
    expect(result.pools[0].five_hour).toEqual({ left_pct: null, refreshes_at: null, off });
  }
  expect(parse([gemini([weekly])]).pools[0].five_hour).toEqual({ left_pct: null, refreshes_at: null });
  const onlyDisabled = gemini([disabled]);
  expect(() => parse([onlyDisabled])).toThrow("garbled");
  const result = parse([onlyDisabled, {
    name: "Claude and GPT models", buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: 1 }],
  }]);
  expect(result.pools[0].five_hour).toMatchObject({ left_pct: null, off: "unknown" });
  expect(validAgyFile({ ...result, attempted_at: at(READ), last_error: null })?.pools).toEqual(result.pools);
});

test("rejects failed envelopes, unknown-only readings, duplicate known buckets and contradictory window IDs", () => {
  expect(() => parse([gemini([weekly])], "FAILED")).toThrow("garbled");
  expect(() => parse([gemini([weekly])], "SUCCESS", "version")).toThrow("garbled");
  expect(() => parse([{ name: "Unrecognized", buckets: [weekly] }])).toThrow("garbled");
  for (const buckets of [[weekly, weekly], [{ ...weekly, window: "5h" }], [{ ...weekly, remaining_fraction: 5 }]]) {
    expect(() => parse([gemini(buckets)])).toThrow("garbled");
  }
  expect(parse([gemini([weekly, { id: "future", window: "future" }])]).pools).toHaveLength(1);
});

function expectStopped(pidFile: string) {
  const pid = Number(readFileSync(pidFile, "utf8"));
  expect(pid).toBeGreaterThan(0);
  // Give init time to reap the orphan before checking for a zombie.
  const gone = () => {
    try { process.kill(pid, 0); return false; }
    catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  const until = performance.now() + 250;
  while (!gone() && performance.now() < until) Bun.sleepSync(5);
  expect(processGone(pid)).toBe(true);
}

test("a hanging CLI and inherited stdout are stopped at a bounded deadline", async () => {
  const dir = scratch(), pidFile = join(dir, "child.pid");
  const started = performance.now();
  expect(await code(readAgyUsage({ ...options("hang", [pidFile]), timeoutMs: 1000 }))).toBe("timeout");
  expect(performance.now() - started).toBeLessThan(3000);
  expectStopped(pidFile);
});

test("a successful CLI exit also stops a descendant holding stdout open", async () => {
  const dir = scratch(), pidFile = join(dir, "child.pid");
  const result = await readAgyUsage({ ...options("orphan", [pidFile]), timeoutMs: 2000 });
  expect(result.pools).toHaveLength(1);
  expectStopped(pidFile);
});

test("stdout is bounded and stderr never becomes diagnostic content", async () => {
  const dir = scratch();
  for (const mode of ["oversize", "exit"]) {
    const result = await runOnce({ ...options(mode), dir, timeoutMs: 1000 });
    expect(result.error).toBe("garbled");
  }
  const rows = receipts(dir);
  expect(rows[0].stdout_bytes).toBeGreaterThan(256 * 1024);
  expect(rows[1]).toMatchObject({ exit_code: 7, stdout_bytes: 0, error: "garbled" });
  expect(readFileSync(receiptPath(dir), "utf8")).not.toContain("discard this diagnostic");
});

test("a spawn failure adds a receipt with a fixed code and no process output", async () => {
  const dir = scratch();
  expect((await runOnce({ dir, bin: join(dir, "no-such-agy") })).error).toBe("no-agy");
  expect(receipts(dir)).toEqual([{ spawn: "ENOENT", pid: null, first_byte_ms: null, stdout_bytes: 0,
    elapsed_ms: expect.any(Number), exit_code: null, signal: null, error: "no-agy" }]);
});

test("the receipt retains the newest 500 lines, including earlier PTY receipts", async () => {
  const dir = scratch();
  const older = Array.from({ length: 501 }, (_, pid) => ({ pid, ready_ms: 5, raw_bytes: 10, error: null }));
  writeFileSync(receiptPath(dir), older.map(row => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 });
  await runOnce({ ...options("exit"), dir });
  expect(receipts(dir)).toEqual([...older.slice(2), expect.objectContaining({ exit_code: 7, error: "garbled" })]);
});

test("a failed run keeps the dated last good reading and both files stay private", async () => {
  const dir = scratch(), file = join(dir, "agy-quota.json");
  const ok = await runOnce({ ...options("ok"), dir, now: () => READ }, () => {
    expect(existsSync(join(dir, "agy-quota.lock"))).toBe(true);
  });
  expect(ok.error).toBeNull();
  expect(existsSync(join(dir, "agy-quota.lock"))).toBe(false);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(receiptPath(dir)).mode & 0o777).toBe(0o600);
  const good = await readAgyFile(file);
  if (!good) throw new Error("expected last good reading");
  expect(good).toMatchObject({ read_at: at(READ), last_error: null });
  expect(good.pools).toHaveLength(1);
  const failed = await runOnce({ ...options("exit"), dir, now: () => READ + MIN });
  expect(failed.error).toBe("garbled");
  expect(await readAgyFile(file)).toEqual({ ...good, attempted_at: at(READ + MIN), last_error: "garbled" });
  chmodSync(file, 0o644);
  expect(await readAgyFile(file)).toBeNull();
});

test("one reader at a time: a live lock refuses, a dead owner's lock is taken over", async () => {
  const dir = scratch();
  writeFileSync(join(dir, "agy-quota.lock"), String(process.pid));
  expect(await code(withLock(dir, async () => 1))).toBe("busy");
  writeFileSync(join(dir, "agy-quota.lock"), "999999");
  expect(await withLock(dir, async () => 7)).toBe(7);
  expect(existsSync(join(dir, "agy-quota.lock"))).toBe(false);
});

test("a delayed reader cannot reclaim a dead owner's lock twice", async () => {
  const dir = scratch(), lock = join(dir, "agy-quota.lock");
  writeFileSync(lock, "999999");
  const observed = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const files: { readFile(path: string, encoding: "utf8"): Promise<string> } = fs;
  const read = files.readFile;
  const gate = spyOn(files, "readFile").mockImplementationOnce(async (path, encoding) => {
    const text = await read(path, encoding);
    observed.resolve();
    await resume.promise;
    return text;
  });
  const entered: string[] = [];
  const delayed = code(withLock(dir, async () => entered.push("B")));
  try {
    await Promise.race([observed.promise, delayed.then(() => { throw Error("missed stale read"); })]);
    await withLock(dir, async () => {
      entered.push("A");
      resume.resolve();
      expect(await delayed).toBe("busy");
      expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
    });
    expect(entered).toEqual(["A"]);
  } finally {
    resume.resolve();
    await delayed;
    gate.mockRestore();
  }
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

test("the scheduled reader calls usage --json and keeps a dated zero meter", async () => {
  const dir = scratch();
  const output = { status: "SUCCESS", command: { name: "usage", data: { groups: [{
    name: "Gemini Models", buckets: [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 0, reset_time: at(READ + D) },
      { id: "gemini-5h", window: "5h", remaining_fraction: 1 },
    ],
  }] } } };
  const fixture = join(dir, "agy.ts");
  writeFileSync(fixture, `if (process.argv.slice(2).join(" ") !== "usage --json") process.exit(9);
    console.log(${JSON.stringify(JSON.stringify(output))});`);
  const result = await runOnce({ dir, bin: process.execPath, args: [fixture], now: () => READ });
  expect(result).toMatchObject({ error: null, file: { read_at: at(READ), pools: [{
    id: "gemini", weekly: { left_pct: 0, refreshes_at: at(READ + D) },
    five_hour: { left_pct: 100, refreshes_at: null },
  }] } });
});

test("copies quota and allowlisted model names without copying unrelated JSON fields", () => {
  const raw = { status: "SUCCESS", extra: "outside-envelope", command: { name: "usage", data: {
    extra: "outside-group", groups: [{ ...gemini([{ ...weekly, extra: "outside-meter" }]),
      models: ["Gemini 4 Neon", "<private-marker>"], extra: "outside-models" }],
  } } };
  const quota = parseAgyUsage(JSON.stringify(raw), READ);
  expect(quota.pools[0].models).toEqual(["Gemini 4 Neon"]);
  expect(JSON.stringify(quota)).not.toMatch(/outside-|private-marker/);
});

test("a fully available weekly limit with no reset is a numeric meter", () => {
  const result = parse([gemini([{ ...weekly, remaining_fraction: 1, reset_time: undefined }])]);
  expect(result.pools[0].weekly).toEqual({ left_pct: 100, refreshes_at: null });
});

test("an absent Gemini pool leaves the third-party pool and its own reset intact", () => {
  const reset = at(READ + D);
  const result = parse([{ name: "Claude and GPT models", buckets: [
    { id: "3p-weekly", window: "weekly", remaining_fraction: 0.4, reset_time: reset },
    { id: "3p-5h", window: "5h", remaining_fraction: 0.75 },
  ] }]);
  expect(result.pools).toEqual([{ id: "other", label: "Claude and GPT models", models: [],
    weekly: { left_pct: 40, refreshes_at: reset }, five_hour: { left_pct: 75, refreshes_at: null } }]);
});

test("a legacy file accepts an off meter and refuses contradictory off data", () => {
  const off = { left_pct: null, refreshes_at: null, off: "weekly" as const };
  const pool = { id: "other", models: [], weekly: { left_pct: 0, refreshes_at: at(READ + D) }, five_hour: off };
  const raw = { read_at: at(READ), attempted_at: at(READ), last_error: "not-ready", pools: [pool] };
  expect(validAgyFile(raw)).toMatchObject({ last_error: "not-ready", pools: [pool] });
  for (const bad of [{ ...off, off: "unrecognized" }, { ...off, left_pct: 40 }, { ...off, refreshes_at: at(READ + MIN) }]) {
    expect(validAgyFile({ ...raw, pools: [{ ...pool, five_hour: bad }] })).toMatchObject({ read_at: null, pools: [] });
  }
});

test("a failed first run dates the attempt without creating a quota observation", async () => {
  const dir = scratch();
  const result = await runOnce({ ...options("exit"), dir, now: () => READ });
  expect(result).toEqual({ error: "garbled", file: {
    read_at: null, pools: [], attempted_at: at(READ), last_error: "garbled",
  } });
  expect(await readAgyFile(join(dir, "agy-quota.json"))).toEqual(result.file);
});

test("a timeout before the first byte records a bounded receipt and releases the lock", async () => {
  const dir = scratch(), pidFile = join(dir, "child.pid");
  expect((await runOnce({ ...options("hang", [pidFile]), dir, timeoutMs: 1000 })).error).toBe("timeout");
  expect(receipts(dir)).toEqual([expect.objectContaining({
    spawn: "ok", first_byte_ms: null, stdout_bytes: 0, error: "timeout",
  })]);
  expect(existsSync(join(dir, "agy-quota.lock"))).toBe(false);
  expectStopped(pidFile);
});

test("a successful JSON payload cannot make a nonzero CLI exit count as a reading", async () => {
  const dir = scratch();
  expect((await runOnce({ ...options("json-with-error"), dir })).file?.read_at).toBeNull();
  expect(receipts(dir)).toEqual([expect.objectContaining({
    exit_code: 7, stdout_bytes: expect.any(Number), first_byte_ms: expect.any(Number), error: "garbled",
  })]);
  expect(receipts(dir)[0].stdout_bytes).toBeGreaterThan(0);
});

test("a CLI that exits zero after printing incomplete JSON records a parse failure", async () => {
  const dir = scratch();
  expect((await runOnce({ ...options("bad-json"), dir })).error).toBe("garbled");
  expect(receipts(dir)).toEqual([expect.objectContaining({
    exit_code: 0, first_byte_ms: expect.any(Number), error: "garbled",
  })]);
});

test("a complete successful reply at the stdout byte cap is accepted", async () => {
  const dir = scratch();
  expect((await runOnce({ ...options("at-limit"), dir })).error).toBeNull();
  expect(receipts(dir)).toEqual([expect.objectContaining({ stdout_bytes: 256 * 1024, error: null })]);
});

test("a symlink at the receipt path cannot write through or prevent a valid quota update", async () => {
  const dir = scratch(), target = join(dir, "receipt-target");
  writeFileSync(target, "fixture", { mode: 0o600 });
  symlinkSync(target, receiptPath(dir));
  const summaries: string[] = [];
  expect((await runOnce({ ...options("ok"), dir }, summary => summaries.push(summary))).error).toBeNull();
  expect(readFileSync(target, "utf8")).toBe("fixture");
  expect(summaries[0]).toEndWith("receipt_write=failed");
});

test("the quota reader refuses a symlink even when its target is a valid private file", async () => {
  const dir = scratch(), target = join(dir, "private-reading"), file = join(dir, "agy-quota.json");
  const reading = { ...parse([gemini([weekly])]), attempted_at: at(READ), last_error: null };
  writeFileSync(target, JSON.stringify(reading), { mode: 0o600 });
  symlinkSync(target, file);
  expect(await readAgyFile(target)).toEqual(reading);
  expect(await readAgyFile(file)).toBeNull();
});

test("a busy run leaves both the quota and the receipt files byte-for-byte unchanged", async () => {
  const dir = scratch(), file = join(dir, "agy-quota.json");
  await runOnce({ ...options("ok"), dir, now: () => READ });
  const before = [file, receiptPath(dir)].map(path => readFileSync(path, "utf8"));
  const result = await withLock(dir, () => runOnce({ ...options("exit"), dir, now: () => READ + MIN }));
  expect(result).toEqual({ file: null, error: "busy" });
  expect([file, receiptPath(dir)].map(path => readFileSync(path, "utf8"))).toEqual(before);
});

// Installed M1 receipts: 14 of 20 timeouts had about 2 KB of stdout (a full answer's size; receipts keep byte counts
// only) 10–21 s in, with the CLI still up at the 30 s kill. This fixture is that shape with a known complete answer.
test("a complete answer from a CLI that stays up is kept, and the CLI is still stopped", async () => {
  const dir = scratch(), pidFile = join(dir, "child.pid");
  const started = performance.now();
  const result = await runOnce({ ...options("linger", [pidFile]), dir, timeoutMs: 20_000, settleMs: 300, now: () => READ });
  expect(result.error).toBeNull();
  expect(result.file?.read_at).toBe(at(READ));
  expect(result.file?.pools[0].weekly.left_pct).toBe(50);
  expect(performance.now() - started).toBeLessThan(5000);
  expect(receipts(dir)).toEqual([expect.objectContaining({ spawn: "ok", exit_code: null, error: null, stopped_after_answer: true })]);
  expect(existsSync(join(dir, "agy-quota.lock"))).toBe(false);
  expectStopped(pidFile);
});

test("a complete answer followed by a failing exit inside the settle time still fails", async () => {
  const dir = scratch();
  expect((await runOnce({ ...options("json-with-error"), dir, settleMs: 2000 })).file?.read_at).toBeNull();
  expect(receipts(dir)[0]).toMatchObject({ exit_code: 7, error: "garbled" });
});

// Review #302 B1/N1/N2: the answer is judged from ALL of stdout at the moment it is kept, never from an earlier parse.
const answer = JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{
  name: "Gemini Models", buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5 }],
}] } } });
for (const [name, steps, settleMs, timeoutMs, expected] of [
  // A valid answer, then bytes that make the whole of stdout invalid: never kept, even with no failing exit.
  ["trailing non-JSON after a valid answer", [0, answer + "\n", 80, "THIS IS NOT JSON"], 400, 1500, "timeout"],
  // Wrong bytes before the answer are not ignored either.
  ["leading non-JSON before a valid answer", [0, "x", 10, answer + "\n"], 200, 1200, "timeout"],
  // Whitespace with no newline after the answer is still a complete answer.
  ["whitespace tail without a newline", [0, answer + "   "], 200, 5000, "resolved"],
  // An answer split across chunks is judged once it is whole.
  ["answer split across chunks", [0, answer.slice(0, 40), 150, answer.slice(40) + "\n"], 200, 5000, "resolved"],
  // The answer lands near the deadline, inside the settle wait: the deadline keeps it, and stays the hard wall.
  ["answer inside the last settle window before the deadline", [700, answer + "\n"], 2000, 1200, "resolved"],
  // Nothing complete by the deadline: a timeout, as before.
  ["half an answer at the deadline", [0, answer.slice(0, 40)], 200, 800, "timeout"],
] as const) {
  test(`reader: ${name}`, async () => {
    const dir = scratch(), pidFile = join(dir, "child.pid");
    const started = performance.now();
    // Timestamp the reader's own byte count, independent of when this test next gets scheduled.
    let received = 0, lastByteMs = Infinity;
    const receipt = { spawn: "UNKNOWN", pid: null, first_byte_ms: null,
      get stdout_bytes() { return received; },
      set stdout_bytes(bytes: number) {
        received = bytes;
        lastByteMs = performance.now() - started;
      },
      elapsed_ms: null, exit_code: null, signal: null, error: null };
    const chunks = steps.filter((s): s is string => typeof s === "string");
    const reading = code(readAgyUsage({ ...options("staged", [pidFile, ...chunks]), settleMs, timeoutMs }, receipt));
    let bytes = 0;
    for (const [i, chunk] of chunks.entries()) {
      await Bun.sleep(Number(steps[2 * i]));
      if (receipt.elapsed_ms !== null || performance.now() - started >= timeoutMs) break;
      writeFileSync(pidFile + "." + i, "");
      bytes += Buffer.byteLength(chunk);
      while (received < bytes && receipt.elapsed_ms === null && performance.now() - started < timeoutMs)
        await Bun.sleep(2);
      if (received !== bytes) break;
    }
    const outcome = await reading;
    const premise = `${name}: a piece came too late for the reader to count it before the deadline`;
    expect(received, premise).toBe(Buffer.byteLength(chunks.join("")));
    expect(lastByteMs, premise).toBeLessThan(timeoutMs);
    expect(outcome).toBe(expected);
    // Bounded by the deadline plus the reap grace, whatever happened.
    expect(performance.now() - started).toBeLessThan(timeoutMs + 1500);
    expectStopped(pidFile);
  });
}

test("a valid answer followed by a failing exit before the deadline still fails, with no settle race", async () => {
  for (const settleMs of [500, 2000]) {
    const dir = scratch();
    expect(await code(runOnce({ ...options("json-with-error"), dir, settleMs }).then(r => { if (r.error) throw new AgyError(r.error); }))).toBe("garbled");
  }
});
