import { afterEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClickHouse } from "../../src/lib/clickhouse";
import { StoreUnreachableError } from "../../src/lib/clickhouse-retry";
import { heartbeatFailing } from "../../ratchet/heartbeat-age";
import { Heartbeat, type HeartbeatRow, type PassOutcome } from "../../src/ship/heartbeat";
import { shipOnce, type ShipOptions } from "../../src/ship/ship";
import { loadState, saveState } from "../../src/ship/state";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ship-backoff-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "session.jsonl"), statePath = join(dir, "state.json");
  const line = (content: string) => JSON.stringify({ type: "user", sessionId: "synthetic", timestamp: new Date().toISOString(), message: { role: "user", content } }) + "\n";
  writeFileSync(path, line("before"));
  const rows: Record<string, unknown>[] = [], logs: string[] = [], tokens: (string | undefined)[] = [];
  const clickhouse = new ClickHouse({ url: "http://unused.invalid", user: "synthetic", password: "synthetic", database: "tokenlayer" });
  let failure: Error | undefined, attempts = 0, stats = 0, now = Date.now();
  clickhouse.insert = async (_table, batch, token) => {
    attempts++; tokens.push(token);
    if (failure) throw failure;
    rows.push(...batch as Record<string, unknown>[]);
  };
  const opts: ShipOptions = { fileFailureBackoff: true, machine: "synthetic", roots: [{ kind: "claude", dir }], statePath, clickhouse,
    rateBytesPerSec: 0, now: () => now, stat: p => { stats++; return statSync(p); }, log: m => logs.push(m) };
  const state = () => loadState(statePath);
  return { opts, path, rows, logs, tokens, state, line, attempts: () => attempts, stats: () => stats,
    fail: (e: Error | undefined = new TypeError("synthetic per-file failure")) => { failure = e; },
    recover: () => { failure = undefined; }, advance: (ms: number) => { now += ms; }, now: () => now };
}

test("expired replay cannot clear a deferred store error until a session insert succeeds", async () => {
  const f = fixture(), second = fixture(), other = second.path;
  f.opts.roots = [...f.opts.roots, ...second.opts.roots];
  writeFileSync(other, f.line("original"));
  await shipOnce(f.opts);
  appendFileSync(f.path, f.line("blocked"));
  f.fail();
  await expect(shipOnce(f.opts)).rejects.toThrow("ship failed for some files");
  f.recover();
  const beats: HeartbeatRow[] = [];
  const heartbeat = new Heartbeat({ async insert(_, rows) { beats.push(rows[0] as HeartbeatRow); } }, "m1");
  const beat = async () => {
    const pass = await shipOnce(f.opts);
    expect(pass.deferredStore).toBe(1);
    await heartbeat.beat({ ...pass, deferredStore: pass.deferredStore, durationMs: 0 }, f.now());
  };
  const old = JSON.parse(f.line("expired"));
  old.timestamp = new Date(f.now() - 40 * 86400000).toISOString();
  renameSync(other, other + ".old");
  writeFileSync(other, JSON.stringify(old) + "\n");
  const attempts = f.attempts();
  await beat();
  expect(f.attempts()).toBe(attempts);
  expect(beats[0]).toMatchObject({ result: "error", error_class: "file_errors", lines: 1 });
  appendFileSync(other, f.line("fresh"));
  await beat();
  expect(f.attempts()).toBe(attempts + 1);
  expect(beats[1]).toMatchObject({ result: "ok", lines: 1 });
});

function canReadDeniedFile() {
  const dir = mkdtempSync(join(tmpdir(), "ship-permissions-"));
  try {
    const path = join(dir, "probe");
    writeFileSync(path, "probe");
    chmodSync(path, 0);
    try { readFileSync(path); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EACCES") return false;
      throw error;
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const privileged = canReadDeniedFile();
for (const mode of ["stuck", "idle", "mixed", "recovery", "unreadable", "occasional"]) test.skipIf(
  privileged && (mode === "unreadable" || mode === "occasional")
)(`15-minute heartbeat during file backoff: ${mode}`, async () => {
  const f = fixture();
  const beats: HeartbeatRow[] = [];
  const heartbeat = new Heartbeat({ async insert(_table, rows) { beats.push(rows[0] as HeartbeatRow); } }, "m1");
  const unreadable = mode === "unreadable" || mode === "occasional";
  if (unreadable) chmodSync(f.path, 0);
  else if (mode === "idle") await shipOnce(f.opts);
  else if (mode === "mixed") {
    f.opts.maxRecordBytes = 1024;
    writeFileSync(join(f.opts.roots[0].dir, "bad.jsonl"), "x".repeat(2048) + "\n");
  } else f.fail();

  let deferred = 0;
  for (let tick = 0; tick < (unreadable ? 180 : 90); tick++) {
    if (mode === "occasional" && tick === 120) writeFileSync(join(f.opts.roots[0].dir, "good.jsonl"), f.line("good"));
    if (mode === "mixed") appendFileSync(f.path, f.line("good"));
    if (mode === "recovery" && tick === 3) f.recover();
    let pass: PassOutcome;
    try {
      const result = await shipOnce(f.opts);
      deferred += result.deferred ?? 0;
      pass = { ...result, deferredStore: result.deferredStore, durationMs: 0 };
    } catch (error) {
      expect(error).toBeInstanceOf(AggregateError);
      pass = { files: 0, lines: 0, bytes: 0, deferredStore: 0, durationMs: 0, error };
    }
    await heartbeat.beat(pass, f.now());
    f.advance(10_000);
    if (unreadable && tick === 89) {
      expect(f.state().failures?.[f.path]?.source).toBe("file");
      expect(beats.some(b => b.result === "ok")).toBe(true);
      beats.length = 0;
    }
  }
  const ok = beats.filter(b => b.result === "ok").length;
  const classes = [...new Set(beats.filter(b => b.result === "error").map(b => b.error_class))];
  const verdict = heartbeatFailing("local", { n: beats.length, ok, classes });
  expect(verdict).toMatchObject({ value: mode === "stuck" ? 15 : 0 });
  expect(classes).toEqual(mode === "idle" ? [] : ["file_errors"]);
  if (unreadable) {
    expect(f.rows).toHaveLength(mode === "occasional" ? 1 : 0);
    expect(beats.some(b => b.result === "ok" && !b.lines)).toBe(true);
  } else if (mode === "stuck") {
    expect(deferred).toBe(85);
    expect(f.attempts()).toBe(5);
    expect(ok).toBe(0);
  } else if (mode === "idle") expect(ok).toBe(15);
  else if (mode === "mixed") {
    expect(deferred).toBe(85);
    expect(beats.filter(b => b.lines > 0 && b.result === "ok").length).toBeGreaterThan(0);
  } else {
    expect(deferred).toBe(2);
    expect(beats[1]).toMatchObject({ result: "ok", lines: 1 });
  }
});

for (const changed of [false, true]) test(`failed append defers reads and preserves checkpoint/generation; changed=${changed}`, async () => {
  const f = fixture();
  await shipOnce(f.opts);
  const good = f.state().files[f.path];
  appendFileSync(f.path, f.line("after"));
  f.fail();
  await expect(shipOnce(f.opts)).rejects.toThrow("ship failed for some files");
  expect(f.state().files[f.path]).toEqual(good);
  expect(f.state()).toMatchObject({ failures: { [f.path]: { failures: 1, nextRetryAt: f.now() + 30_000, lastErrorClass: "TypeError" } } });
  const stats = f.stats(), attempts = f.attempts(), logs = [...f.logs];
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain(new Date(f.now() + 30_000).toISOString());
  if (changed) appendFileSync(f.path, f.line("later"));
  for (let tick = 0; tick < 2; tick++) {
    f.advance(10_000);
    expect(await shipOnce(f.opts)).toMatchObject({ lines: 0, resets: 0, deferred: 1 });
    expect(f.stats()).toBe(stats);
    expect(f.attempts()).toBe(attempts);
    expect(f.logs).toEqual(logs);
  }
  f.advance(10_000); f.recover();
  expect(await shipOnce(f.opts)).toMatchObject({ lines: changed ? 2 : 1, resets: 0 });
  expect(f.state()).toMatchObject({ failures: {} });
  expect(f.rows.every(row => row.generation === good.generation)).toBe(true);
  expect(new Set(f.rows.map(row => `${row.generation}:${row.byte_offset}`)).size).toBe(f.rows.length);
  expect(f.state().files[f.path].generation).toBe(good.generation);
});

test("failure backoff doubles to 30 minutes, survives reload and clears after recovery", async () => {
  const f = fixture(); f.fail();
  for (let i = 0; i < 9; i++) {
    await expect(shipOnce(f.opts)).rejects.toThrow();
    const delay = Math.min(30_000 * 2 ** i, 30 * 60_000);
    expect(f.state()).toMatchObject({ failures: { [f.path]: { failures: i + 1, nextRetryAt: f.now() + delay } } });
    f.advance(delay);
  }
  f.recover();
  expect(await shipOnce(f.opts)).toMatchObject({ lines: 1, resets: 0 });
  expect(f.state()).toMatchObject({ failures: {} });
  expect(f.tokens).toHaveLength(10);
  expect(f.tokens[0]).toMatch(/.+/);
  expect(f.tokens.every(token => token === f.tokens[0])).toBe(true);
});

test("rotation while deferred waits until deadline, then genuinely resets", async () => {
  const f = fixture(); await shipOnce(f.opts);
  appendFileSync(f.path, f.line("pending")); f.fail();
  await expect(shipOnce(f.opts)).rejects.toThrow();
  renameSync(f.path, f.path + ".old"); writeFileSync(f.path, f.line("replacement"));
  expect(await shipOnce(f.opts)).toMatchObject({ deferred: 1, resets: 0 });
  f.advance(30_000); f.recover();
  expect(await shipOnce(f.opts)).toMatchObject({ resets: 1, lines: 1 });
  expect(f.rows[1].generation).not.toBe(f.rows[0].generation);
});

test("store unreachable aborts the pass without recording per-file backoff", async () => {
  const f = fixture();
  writeFileSync(join(f.opts.roots[0].dir, "second.jsonl"), f.line("second"));
  f.fail(new StoreUnreachableError("ENOTFOUND", "synthetic unreachable", 3));
  const err = await shipOnce(f.opts).catch(e => e);
  expect(err).toBeInstanceOf(AggregateError);
  expect(err.errors.map((e: Error) => e.name)).toEqual(["StoreUnreachableError"]);
  expect(f.attempts()).toBe(1);
  expect((f.state() as unknown as { failures?: unknown }).failures).toBeUndefined();
  expect(f.logs).toEqual([]);
  f.recover();
  expect((await shipOnce(f.opts)).lines).toBe(2);
});


test("acknowledged chunks survive a later per-file failure without duplicate row keys", async () => {
  const f = fixture();
  appendFileSync(f.path, f.line("second"));
  f.opts.batchLines = 1;
  const insert = f.opts.clickhouse.insert.bind(f.opts.clickhouse);
  let calls = 0;
  f.opts.clickhouse.insert = async (...args) => {
    if (++calls === 2) throw Error("synthetic second chunk failure");
    return insert(...args);
  };
  await expect(shipOnce(f.opts)).rejects.toThrow();
  const good = f.state().files[f.path];
  expect(good.offset).toBe(Buffer.byteLength(f.line("before")));
  expect(f.rows).toHaveLength(1);
  f.advance(30_000);
  expect(await shipOnce(f.opts)).toMatchObject({ lines: 1, resets: 0 });
  expect(f.rows.map(row => [row.generation, row.byte_offset])).toEqual([[good.generation, 0], [good.generation, good.offset]]);
  expect(f.state()).toMatchObject({ failures: {} });
});

function statError(code: string): never {
  throw Object.assign(new Error("private detail"), { code });
}

test("stat failures alone cannot admit an old untracked file", async () => {
  const f = fixture();
  f.opts.sinceMs = statSync(f.path).mtimeMs + 1;
  for (const delay of [30_000, 60_000]) {
    await expect(shipOnce({ ...f.opts, stat: () => statError("EIO") })).rejects.toThrow("ship failed for some files");
    expect(f.state().failures?.[f.path]?.nextRetryAt).toBe(f.now() + delay);
    f.advance(delay);
  }
  expect(await shipOnce(f.opts)).toMatchObject({ files: 0, lines: 0, bytes: 0 });
  expect(f.attempts()).toBe(0);
  expect(f.state().files[f.path]).toBeUndefined();
  expect(f.state().failures).toEqual({});
});

test("a stat failure keeps an admitted read retry eligible after the cutoff moves", async () => {
  const f = fixture();
  writeFileSync(f.path, "x".repeat(2048) + "\n");
  await expect(shipOnce({ ...f.opts, maxRecordBytes: 1024 })).rejects.toThrow("ship failed for some files");
  expect(f.state().failures?.[f.path]?.source).toBe("file");
  f.advance(30_000);
  await expect(shipOnce({ ...f.opts, stat: () => statError("EIO") })).rejects.toThrow("ship failed for some files");
  f.advance(60_000);
  writeFileSync(f.path, f.line("recovered"));
  expect(await shipOnce({ ...f.opts, sinceMs: statSync(f.path).mtimeMs + 1 })).toMatchObject({ lines: 1 });
  expect(f.state().failures).toEqual({});
});

test("a stat failure preserves admission after a store failure", async () => {
  const f = fixture();
  f.fail();
  await expect(shipOnce(f.opts)).rejects.toThrow("ship failed for some files");
  expect(f.state().failures?.[f.path]?.source).toBe("store");
  f.recover();
  f.advance(30_000);
  await expect(shipOnce({ ...f.opts, stat: () => statError("EIO") })).rejects.toThrow("ship failed for some files");
  f.advance(60_000);
  expect(await shipOnce({ ...f.opts, sinceMs: statSync(f.path).mtimeMs + 1 })).toMatchObject({ lines: 1 });
  expect(f.state().failures).toEqual({});
});

test("failure retry stays eligible after the daemon pickup cutoff moves", async () => {
  const f = fixture(); f.fail();
  await expect(shipOnce(f.opts)).rejects.toThrow();
  f.advance(30_000); f.recover();
  expect(await shipOnce({ ...f.opts, sinceMs: f.now() + 1 })).toMatchObject({ lines: 1, resets: 0 });
  expect(f.state()).toMatchObject({ failures: {} });
});

test("initial stat EIO in the daemon backs off privately and retries only the failed file", async () => {
  const f = fixture(), sibling = fixture();
  f.opts.roots.push(...sibling.opts.roots);
  f.opts.cache = {};
  let probes = 0;
  f.opts.stat = path => {
    if (path === f.path && ++probes === 1) {
      throw Object.assign(new Error("private detail " + path), { code: "EIO" });
    }
    return statSync(path);
  };

  const error = await shipOnce(f.opts).catch((err: unknown) => err);
  const saved = f.state(), deadline = f.now() + 30_000;
  expect(probes).toBe(1);
  expect(f.rows.map(row => row.path)).toEqual([sibling.path]);
  expect(saved.files[sibling.path].offset).toBe(statSync(sibling.path).size);
  expect(saved.files[f.path]).toBeUndefined();
  expect(error).toBeInstanceOf(AggregateError);
  expect((error as AggregateError).message).toBe("ship failed for some files");
  expect((error as AggregateError).errors.map(e => e.message)).toEqual(["file stat failed: EIO"]);
  expect(saved.failures?.[f.path]).toEqual({ failures: 1, nextRetryAt: deadline, source: "file", lastErrorClass: "Error", statOnly: true });
  expect(f.logs).toEqual([`file failure; next retry at ${new Date(deadline).toISOString()}: ${f.path}; file stat failed: EIO`]);

  f.advance(29_999);
  expect(await shipOnce(f.opts)).toMatchObject({ files: 0, lines: 0, deferred: 1 });
  expect(probes).toBe(1);
  expect(f.attempts()).toBe(1);
  expect(f.state().failures).toEqual(saved.failures);

  f.advance(1);
  expect(await shipOnce(f.opts)).toMatchObject({ files: 1, lines: 1, resets: 0 });
  expect(f.state().failures).toEqual({});
  expect(f.state().files[f.path].offset).toBe(statSync(f.path).size);
  expect(f.rows.map(row => row.path)).toEqual([sibling.path, f.path]);
  expect(f.logs).toHaveLength(1);
});

test("stat retry log redacts the filename and omits private error detail", async () => {
  const f = fixture();
  const dir = f.opts.roots[0].dir;
  renameSync(f.path, join(dir, "session someone@example.com copy.jsonl"));
  await expect(shipOnce({ ...f.opts, stat: () => statError("EIO") })).rejects.toThrow("ship failed for some files");
  expect(f.logs).toHaveLength(1);
  expect(f.logs[0]).toContain(join(dir, "session [redacted] copy.jsonl") + "; file stat failed: EIO");
  expect(f.logs[0]).not.toContain("private detail");
});

test("failure log redacts source paths and leaves legacy state unchanged on load", async () => {
  const f = fixture();
  writeFileSync(f.opts.statePath, JSON.stringify({ version: 3, files: {} }));
  expect(f.state()).toEqual({ version: 3, files: {} });
  const secret = ["sk", "ant", "api03", "SYNTHETIC" + "fake".repeat(8)].join("-");
  const path = join(f.opts.roots[0].dir, secret + ".jsonl");
  renameSync(f.path, path); f.fail();
  await expect(shipOnce(f.opts)).rejects.toThrow();
  expect(f.logs).toHaveLength(1);
  expect(f.logs[0]).not.toContain(secret);
  expect(f.logs[0]).toContain(new Date(f.now() + 30_000).toISOString());
});

test("initial stat EIO fails backfill after saving the healthy sibling", async () => {
  // Two roots put the failed file first regardless of directory order.
  const f = fixture(), sibling = fixture();
  const opts = { ...f.opts, fileFailureBackoff: false, roots: [...f.opts.roots, ...sibling.opts.roots] };
  const error = await shipOnce({ ...opts, stat(path) {
    if (path === f.path) throw Object.assign(new Error("private detail " + path), { code: "EIO" });
    return statSync(path);
  } }).catch((err: unknown) => err);

  const saved = f.state();
  expect(f.rows.map(row => row.path)).toEqual([sibling.path]);
  expect(saved.files[sibling.path].offset).toBe(statSync(sibling.path).size);
  expect(saved.files[f.path]).toBeUndefined();
  expect(saved.failures).toBeUndefined();
  expect(f.logs).toEqual([]);
  expect(error).toBeInstanceOf(AggregateError);
  expect((error as AggregateError).message).toBe("ship failed for some files");
  expect((error as AggregateError).errors.map(e => e.message)).toEqual(["file stat failed: EIO"]);

  expect(await shipOnce(opts)).toMatchObject({ files: 1, lines: 1, resets: 0 });
  expect(f.rows.map(row => row.path)).toEqual([sibling.path, f.path]);
  expect(f.state().files[f.path].offset).toBe(statSync(f.path).size);
});

for (const code of ["ENOENT", "ENOTDIR"]) test(`retry clears saved failure when stat reports ${code}`, async () => {
  const f = fixture();
  await expect(shipOnce({ ...f.opts, stat: () => statError("EIO") })).rejects.toThrow("ship failed for some files");
  expect(f.state().failures?.[f.path]?.failures).toBe(1);
  f.advance(30_000);
  expect(await shipOnce({ ...f.opts, stat: () => statError(code) })).toMatchObject({ files: 0, lines: 0 });
  expect(f.state().failures).toEqual({});
  expect(f.logs).toHaveLength(1);
  expect(f.attempts()).toBe(0);
});

for (const daemon of [false, true]) for (const code of ["ENOENT", "ENOTDIR"]) {
  test(`initial stat ${code} skips the file in ${daemon ? "daemon" : "backfill"} mode`, async () => {
    const f = fixture();
    let attempted = false;
    const pass = await shipOnce({ ...f.opts, fileFailureBackoff: daemon, stat() {
      attempted = true;
      throw Object.assign(new Error("private detail"), { code });
    } });
    expect(attempted).toBe(true);
    expect(pass).toMatchObject({ files: 0, lines: 0 });
    expect(f.attempts()).toBe(0);
    expect(f.state().failures).toBeUndefined();
    expect(f.logs).toEqual([]);
  });
}

test("one-shot defaults retry immediately and ignore persisted daemon deadlines", async () => {
  const f = fixture();
  const oneShot = { ...f.opts, fileFailureBackoff: undefined };
  f.fail();
  await expect(shipOnce(oneShot)).rejects.toThrow("ship failed for some files");
  expect(f.state().failures).toBeUndefined();
  expect(f.logs).toEqual([]);
  f.recover();
  expect((await shipOnce(oneShot)).lines).toBe(1);
  appendFileSync(f.path, f.line("after"));
  f.fail();
  await expect(shipOnce({ ...f.opts, fileFailureBackoff: true })).rejects.toThrow();
  expect(f.state().failures![f.path].nextRetryAt).toBeGreaterThan(f.now());
  f.recover();
  expect(await shipOnce(oneShot)).toMatchObject({ lines: 1, resets: 0 });
  expect(f.state().failures?.[f.path]).toBeUndefined();
});


test("malformed failure counts with a logger never block later files", async () => {
  const f = fixture();
  const others = [1, 2, 3].map(n => join(f.opts.roots[0].dir, `z-other-${n}.jsonl`));
  for (const other of others) writeFileSync(other, f.line("other"));
  writeFileSync(f.opts.statePath, JSON.stringify({ version: 3, files: {}, failures: {
    [f.path]: { failures: "x", nextRetryAt: f.now(), lastErrorClass: "Error" },
  } }));
  const insert = f.opts.clickhouse.insert.bind(f.opts.clickhouse);
  f.opts.clickhouse.insert = async (table, rows, token) => {
    if ((rows[0] as { path: string }).path === f.path) throw new TypeError("synthetic first-file failure");
    return insert(table, rows, token);
  };
  const err = await shipOnce(f.opts).catch(e => e);
  expect(err).toBeInstanceOf(AggregateError);
  expect(err.errors).toHaveLength(1);
  expect(f.rows.map(row => row.path).sort()).toEqual(others.sort());
  expect(f.logs).toHaveLength(1);
  f.opts.clickhouse.insert = insert; f.advance(30_000);
  expect((await shipOnce(f.opts)).lines).toBe(1);
  expect(f.rows).toHaveLength(4);
  expect(f.state().failures).toEqual({});
});

test("state loading drops malformed failures and preserves checkpoints and valid entries", async () => {
  const f = fixture(); await shipOnce(f.opts);
  const good = f.state();
  const valid = { failures: 1, nextRetryAt: f.now(), lastErrorClass: "Error" };
  const bad = [null, [], "x", { ...valid, failures: 0 }, { ...valid, failures: 1.5 },
    { ...valid, failures: Number.MAX_SAFE_INTEGER + 1 }, { ...valid, nextRetryAt: "soon" },
    { ...valid, nextRetryAt: null }, { ...valid, lastErrorClass: 3 }];
  for (const record of bad) {
    writeFileSync(f.opts.statePath, JSON.stringify({ ...good, failures: { bad: record, valid } }));
    expect(f.state()).toEqual({ ...good, failures: { valid } });
  }
  for (const failures of [null, [], "x", 1]) {
    writeFileSync(f.opts.statePath, JSON.stringify({ ...good, failures }));
    expect(f.state()).toEqual(good);
  }
});

test("deadline a year ahead is due on the next tick even after a source change", async () => {
  const f = fixture(); f.fail();
  await expect(shipOnce(f.opts)).rejects.toThrow();
  const state = f.state();
  state.failures![f.path].nextRetryAt = f.now() + 365 * 24 * 60 * 60_000;
  saveState(f.opts.statePath, state);
  appendFileSync(f.path, f.line("changed")); f.recover();
  expect(await shipOnce(f.opts)).toMatchObject({ lines: 2, resets: 0 });
  expect(f.state().failures).toEqual({});
});

test("one successful insert after a 70-minute outage releases store failures but keeps file backoff", async () => {
  const f = fixture();
  const other = join(f.opts.roots[0].dir, "other.jsonl");
  const bad = join(f.opts.roots[0].dir, "bad.jsonl");
  writeFileSync(other, f.line("other"));
  writeFileSync(bad, "x".repeat(2048) + "\n");
  f.opts.maxRecordBytes = 1024;
  f.fail(new Error("synthetic HTTP 500"));
  // Exercise the full capped delay schedule during a 70-minute store outage.
  const start = f.now();
  while (f.now() - start < 70 * 60_000) {
    await shipOnce(f.opts).catch(error => { expect(error).toBeInstanceOf(AggregateError); });
    f.advance(30_000);
  }
  const failed = f.state().failures!;
  expect(failed[f.path].nextRetryAt).toBeGreaterThan(f.now());
  const fileFailure = structuredClone(failed[bad]);
  // A new file provides the first successful INSERT while all old files are deferred.
  const recovered = join(f.opts.roots[0].dir, "recovered.jsonl");
  writeFileSync(recovered, f.line("recovered")); f.recover();
  // Directory order is platform-dependent: released store-side files listed after the recovering
  // file ship in the same pass, the rest on the next. Assert the order-independent totals.
  const first = await shipOnce(f.opts);
  expect(first.lines).toBeGreaterThanOrEqual(1);
  expect(f.state().failures?.[f.path]).toBeUndefined();
  expect(f.state().failures?.[other]).toBeUndefined();
  expect(f.state().failures?.[bad]).toEqual(fileFailure);
  const second = await shipOnce(f.opts);
  expect(second).toMatchObject({ deferred: 1, resets: 0 });
  expect(first.lines + second.lines).toBe(3);
  expect(f.rows).toHaveLength(3);
  expect(f.state().failures?.[bad]).toEqual(fileFailure);
  expect(failed[f.path]).toMatchObject({ source: "store" });
  expect(failed[other]).toMatchObject({ source: "store" });
  expect(failed[bad]).toMatchObject({ source: "file" });
});
