import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { redactText } from "../../src/lib/redact";
import { join, relative } from "node:path";
import { shipOnce, type ShipOptions } from "../../src/ship/ship";
import { loadState, saveState } from "../../src/ship/state";
import { heldStore, program } from "../support/held-store";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const line = (id: string) => JSON.stringify({ type: "session_meta", payload: { originator: "cli", id } }) + "\n";

function world() {
  fs.mkdirSync(".local", { recursive: true });
  const dir = fs.mkdtempSync(join(process.cwd(), ".local/version-"));
  dirs.push(dir);
  const statePath = join(dir, "state"), journal = statePath + ".generations", log = journal + ".log";
  saveState(journal, { version: 3, files: {}, legacyReplay: ["x".repeat(20_000)] });
  const file = join(dir, "a.jsonl");
  fs.writeFileSync(file, line("one"));
  type Row = { generation: string; byte_offset: number; content_hash: string };
  const rows: Row[] = [];
  const run = async (lost = false, old = false) => {
    const clickhouse = { async insert(_table: string, batch: Row[]) {
      rows.push(...batch);
      if (lost) throw Error("reply lost");
    } } as ShipOptions["clickhouse"];
    // An older shipper sees only v3 and writes whole snapshots. Hide its unknown sidecar.
    if (old) fs.renameSync(log, log + ".hidden");
    try {
      return await shipOnce({ machine: "fixture", cache: {}, statePath, clickhouse, rateBytesPerSec: 0,
        roots: [{ kind: "codex", dir }], writeState: old ? saveState : undefined });
    } finally { if (old) fs.renameSync(log + ".hidden", log); }
  };
  const fold = (path = statePath) => program("src/ship/main.ts", { HOME: dir }, ["--fold-generations", path]).ended;
  return { dir, file, statePath, journal, log, rows, run, fold };
}

test("S1 a fold before downgrade protects a rewritten reservation with a lost reply", async () => {
  const w = world();
  await w.run();
  fs.appendFileSync(w.file, line("two"));
  await expect(w.run(true)).rejects.toThrow();
  fs.writeFileSync(w.file, line("one") + line("TWO"));
  expect((await w.fold()).code).toBe(0);
  expect(await w.run(false, true)).toMatchObject({ resets: 1, lines: 2 });
  expect(w.rows.at(-1)!.generation).not.toBe(w.rows[1].generation);
});

test("a stop requested during insert folds before the last heartbeat", async () => {
  const w = world(), store = heldStore("session_events");
  const script = join(w.dir, "stop.ts");
  // Deliver the signal synchronously so the heartbeat cannot race its handler.
  fs.writeFileSync(script, `
    const send = fetch;
    globalThis.fetch = (url, opts) => {
      const query = new URL(url).searchParams.get("query") ?? "";
      if (query.includes("session_events")) process.emit("SIGTERM");
      if (query.includes("ship_heartbeat")) console.log("bytes at heartbeat", Bun.file(${JSON.stringify(w.log)}).size);
      return send(url, opts);
    };
    await import(${JSON.stringify(join(import.meta.dir, "../../src/ship/main.ts"))});
  `);
  try {
    store.release();
    const result = await program(relative(join(import.meta.dir, "../.."), script), {
      HOME: w.dir, CLICKHOUSE_URL: store.url, TOKENLAYER_SHIP_STATE: w.statePath, TOKENLAYER_CODEX_DIR: w.dir,
    }).ended;
    expect(result.code).toBe(0);
    expect(store.inserts).toHaveLength(1);
    expect(store.beats()).toBe(1);
    expect(result.out).toContain("bytes at heartbeat 0");
  } finally { store.stop(); }
}, 10_000);

for (const lost of [true, false]) test(lost ? "S2 stale log cannot shorten a new reservation" : "S2b stale log cannot replace an acknowledged revision", async () => {
  const w = world();
  await w.run();
  const stale = fs.readFileSync(w.log);
  if (lost) {
    fs.appendFileSync(w.file, line("two"));
    await expect(w.run(true, true)).rejects.toThrow();
    fs.writeFileSync(w.file, line("one") + line("TWO"));
  } else {
    fs.writeFileSync(w.file, line("ONE") + line("two"));
    await w.run(false, true);
    fs.appendFileSync(w.file, line("three"));
  }
  const before = w.rows.at(-1)!;
  expect(loadState(w.journal).files[w.file].offset).toBe(2 * line("two").length);
  expect(await w.run()).toMatchObject(lost ? { resets: 1, lines: 2 } : { resets: 0, lines: 1 });
  expect(before.generation === w.rows.at(-1)!.generation).toBe(!lost);
  const kept = fs.readdirSync(w.dir).filter(name => name.includes(".log.unmatched-"));
  expect(kept).toHaveLength(1);
  expect(fs.readFileSync(join(w.dir, kept[0]))).toEqual(stale);
});

test("S3 ENOSPC stops the pass and the next pass repairs a half-written record", async () => {
  const w = world(), paths = [w.file, join(w.dir, "b.jsonl"), join(w.dir, "c.jsonl")];
  for (const path of paths) fs.writeFileSync(path, line("one"));
  await w.run();
  for (const path of paths) fs.appendFileSync(path, line("two"));
  const write = fs.writeFileSync;
  let left = 2;
  const spy = spyOn(fs, "writeFileSync").mockImplementation((file, data, opts) => {
    if (typeof data === "string" && data.startsWith('{"path":') && --left === 0) {
      write(file, data.slice(0, 80), opts);
      throw Error("ENOSPC: no space left on device");
    }
    write(file, data, opts);
  });
  try { await expect(w.run()).rejects.toThrow("ENOSPC"); } finally { spy.mockRestore(); }
  expect(fs.readFileSync(w.log, "utf8").endsWith("\n")).toBe(false);
  expect(w.rows).toHaveLength(4);
  expect((await w.run()).lines).toBe(2);
  for (const path of paths) expect(loadState(w.journal).files[path].offset).toBe(fs.statSync(path).size);
});

test("S4 diagnostics give the line, missing state or unsafe file and repair", async () => {
  const w = world();
  await w.run();
  fs.appendFileSync(w.log, "{\n");
  await expect(w.run()).rejects.toThrow(w.log + ":2");
  fs.chmodSync(w.log, 0o644);
  const error = (await w.fold()).err;
  // The CLI redacts its diagnostics, including paths near a sensitive-looking random suffix.
  expect(error).toContain(redactText(w.log));
  expect(error).toContain("chmod 600");
  expect((await w.fold(w.statePath + "-typo")).code).not.toBe(0);
});

for (const lost of [true, false]) test((lost ? "lost" : "restored older") + " snapshot cannot conceal an unacknowledged suffix", async () => {
  const w = world();
  await w.run();
  const original = fs.readFileSync(w.journal);
  fs.appendFileSync(w.file, line("two"));
  await expect(w.run(true)).rejects.toThrow();
  const log = fs.readFileSync(w.log);
  if (lost) fs.unlinkSync(w.journal);
  else saveState(w.journal, loadState(w.statePath));
  await expect(w.run()).rejects.toThrow("docs/telemetry.md#journal-recovery");
  expect(fs.readFileSync(w.log)).toEqual(log);
  fs.writeFileSync(w.journal, original, { mode: 0o600 });
  fs.writeFileSync(w.file, line("one") + line("TWO"));
  expect(await w.run()).toMatchObject({ resets: 1, lines: 2 });
});

test("read-only history accepts progress replaced during the read", async () => {
  const w = world();
  await w.run();
  const current = loadState(w.statePath), read = fs.readFileSync;
  const spy = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof read>) => {
    const data = read(...args);
    if (args[0] === w.statePath) saveState(w.statePath, current);
    return data;
  }) as typeof read);
  try { expect(loadState(w.statePath, "legacy")).toEqual(current); } finally { spy.mockRestore(); }
});

for (const lost of [true, false]) test((lost ? "deleted" : "restored") + " journal with a pending rewrite cannot make old progress supersede it", async () => {
  const w = world();
  await w.run();
  const old = loadState(w.statePath);
  expect((await w.fold()).code).toBe(0);
  fs.writeFileSync(w.file, line("ONE"));
  await expect(w.run(true)).rejects.toThrow();
  const log = fs.readFileSync(w.log);
  if (lost) fs.unlinkSync(w.journal);
  else saveState(w.journal, old);
  await expect(w.run()).rejects.toThrow("Restore the matching snapshot");
  expect(fs.readFileSync(w.log)).toEqual(log);
});
