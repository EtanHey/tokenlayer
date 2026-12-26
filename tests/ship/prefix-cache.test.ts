import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { shipOnce, type ShipOptions } from "../../src/ship/ship";
import { loadState, saveState } from "../../src/ship/state";
import type { ClickHouse } from "../../src/lib/clickhouse";

const KiB = 1024;
const line = (n: number, fill = "x") => '{"entrypoint":"cli","text":"'.padEnd(n - 3, fill) + '"}\n';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

async function fixture(count = 4) {
  fs.mkdirSync(".local", { recursive: true });
  const dir = fs.mkdtempSync(".local/ship-");
  dirs.push(dir);
  const path = join(dir, "session.jsonl"), statePath = join(dir, "state");
  const block = line(128 * KiB);
  fs.writeFileSync(path, line(1024) + line(block.length - 1024));
  for (let i = 1; i < count; i++) fs.appendFileSync(path, block);
  let now = Date.now(), fail = false;
  const rows: { generation: string; byte_offset: number; content_hash: string }[] = [];
  const opts: ShipOptions = {
    roots: [{ kind: "claude", dir }], machine: "synthetic", statePath, rateBytesPerSec: 0,
    now: () => now, prefixCache: new Map(),
    clickhouse: { async insert(_table: string, batch: typeof rows) {
      if (fail) throw Error("offline");
      for (const { generation, byte_offset, content_hash } of batch) rows.push({ generation, byte_offset, content_hash });
    } } as ClickHouse,
  };
  await shipOnce(opts);
  const append = () => fs.appendFileSync(path, line(10 * KiB));
  function rewrite(position: number) {
    const fd = fs.openSync(path, "r+");
    try { fs.writeSync(fd, "y", position); } finally { fs.closeSync(fd); }
  }
  async function readBytes() {
    const read = spyOn(fs, "readSync");
    try {
      await shipOnce(opts);
      return read.mock.results.reduce((sum, r) => sum + Number(r.value), 0);
    } finally { read.mockRestore(); }
  }
  return { path, opts, rows, append, rewrite, readBytes, checkpoint: () => loadState(statePath).files[path],
    advance: (minutes: number) => { now += minutes * 60_000; }, fail: (v: boolean) => { fail = v; } };
}

test("50 MiB acknowledged, 10 KiB appended: read only the guards and suffix", async () => {
  const f = await fixture(400);
  f.append();
  const bytes = await f.readBytes();
  expect(f.rows).toHaveLength(402);
  expect(f.rows.at(-1)!.generation).toBe(f.rows[0].generation);
  expect(f.rows.at(-1)!.byte_offset).toBe(50 * 1024 * KiB);
  expect(bytes).toBe(74 * KiB + 256);
}, 30_000);

test("successive appends extend the same hash without delaying the full audit", async () => {
  const f = await fixture();
  for (let i = 0; i < 14; i++) {
    f.advance(1);
    f.append();
    expect(await f.readBytes()).toBe(74 * KiB + 256);
  }
  f.advance(1);
  expect(await f.readBytes()).toBe(652 * KiB + 64 * KiB + 256);
  expect(f.rows).toHaveLength(19);
  expect(f.checkpoint().fingerprint).toBe(createHash("sha256").update(fs.readFileSync(f.path)).digest("hex"));
});

for (const change of ["truncate", "replace", "same size", "head", "tail"]) {
  test(change + " starts a new generation before inserting", async () => {
    const f = await fixture();
    if (change === "truncate") fs.writeFileSync(f.path, line(1024));
    else if (change === "replace") {
      fs.renameSync(f.path, f.path + ".old");
      fs.writeFileSync(f.path, line(128 * KiB).repeat(5));
    } else {
      f.rewrite(change === "head" ? 60 : change === "tail" ? 511 * KiB : 200 * KiB);
      if (change !== "same size") f.append();
    }
    expect((await shipOnce(f.opts)).resets).toBe(1);
    expect(f.rows[5].generation).not.toBe(f.rows[0].generation);
    expect(f.rows[5].byte_offset).toBe(0);
    expect(f.rows.slice(5).map(r => r.content_hash)).toEqual(fs.readFileSync(f.path, "utf8").trimEnd().split("\n")
      .map(s => createHash("sha256").update(s + "\n").digest("hex")));
    expect((await shipOnce(f.opts)).lines).toBe(0);
  });
}

for (const event of ["restart", "checkpoint", "failed insert", "expiry"]) {
  test(event + " forces full verification", async () => {
    const f = await fixture();
    f.append();
    if (event === "restart") f.opts.prefixCache = new Map();
    if (event === "expiry") f.advance(61);
    if (event === "checkpoint") {
      const state = loadState(f.opts.statePath);
      state.files[f.path].mtimeMs--;
      saveState(f.opts.statePath, state);
    }
    if (event === "failed insert") {
      f.fail(true);
      await expect(shipOnce(f.opts)).rejects.toThrow();
      f.fail(false);
    }
    expect(await f.readBytes()).toBeGreaterThanOrEqual(522 * KiB);
    expect(f.rows).toHaveLength(6);
    expect(f.checkpoint().fingerprint).toBe(createHash("sha256").update(fs.readFileSync(f.path)).digest("hex"));
  });
}

for (const restart of [false, true]) {
  test("hidden rewrite plus growth is found even if growth stops" + (restart ? " across restart" : ""), async () => {
    const f = await fixture();
    f.rewrite(200 * KiB);
    f.append();
    await shipOnce(f.opts);
    if (restart) f.opts.prefixCache = new Map();
    else f.advance(15);
    expect((await shipOnce(f.opts)).resets).toBe(1);
    expect(f.checkpoint().fingerprint).toBe(createHash("sha256").update(fs.readFileSync(f.path)).digest("hex"));
    expect((await shipOnce(f.opts)).lines).toBe(0);
  });
}

// A delayed audit cannot retract an INSERT. This is the blocker for enabling the cache.
test("hidden rewrite plus growth: compare distinct suffix generations against the daemon", async () => {
  async function generations(sampled: boolean) {
    const f = await fixture();
    if (!sampled) delete f.opts.prefixCache;
    f.rewrite(200 * KiB);
    f.append();
    await shipOnce(f.opts);
    f.advance(15);
    await shipOnce(f.opts);
    return new Set(f.rows.filter(r => r.byte_offset === 512 * KiB).map(r => r.generation)).size;
  }
  expect(await generations(false)).toBe(1);
  expect(await generations(true)).toBe(2);
});
