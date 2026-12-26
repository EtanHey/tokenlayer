import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { ClickHouse } from "../../src/lib/clickhouse";
import { shipOnce, type ShipOptions } from "../../src/ship/ship";
import { loadState, saveState } from "../../src/ship/state";
import { lockShipState } from "../../src/lib/state-lock";
import { program } from "../support/held-store";
import { seedLineage, type Source } from "../../scripts/history/source";
import { killAt } from "../support/ship-rewrites";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });

async function fixture() {
  fs.mkdirSync(".local", { recursive: true });
  const dir = fs.mkdtempSync(join(process.cwd(), ".local/reserve-"));
  const rows: string[] = [];
  let received = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let hold = false;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    rows.push(await req.text());
    if (hold && rows.length === 4) { received.resolve(); await release.promise; }
    return new Response("");
  } });
  cleanup.push(() => { release.resolve(); server.stop(true); fs.rmSync(dir, { recursive: true, force: true }); });
  const clickhouse = new ClickHouse({ url: server.url.origin, database: "tokenlayer", user: "", password: "" });
  const opts: ShipOptions = { machine: "fixture", roots: [{ kind: "codex", dir }], clickhouse,
    rateBytesPerSec: 0, batchLines: 1, statePath: join(dir, "seed"), saveEveryMs: -1 };
  const paths = ["a", "b", "c"].map(id => join(dir, id + "-שלום.jsonl"));
  const line = (id: string) => JSON.stringify({ type: "session_meta", payload: { originator: "cli", id } }) + "\n";
  for (const p of paths) fs.writeFileSync(p, line("initial"));
  await shipOnce(opts);
  const seed = loadState(opts.statePath);
  for (const p of paths) fs.appendFileSync(p, line("one") + line("two"));
  function start(name: string, block = false) {
    rows.length = 0;
    hold = block;
    received = Promise.withResolvers<void>();
    release = Promise.withResolvers<void>();
    const statePath = join(dir, name), journal = statePath + ".generations";
    saveState(statePath, seed);
    // Put the size threshold between reservations three and four.
    const record = JSON.stringify({ path: paths[0], checkpoint: seed.files[paths[0]], snapshot: "f".repeat(64) });
    const pad = Math.floor(Buffer.byteLength(record) * 3.5) - Buffer.byteLength(JSON.stringify(seed));
    saveState(journal, { ...seed, legacyReplay: ["x".repeat(pad)] });
    return { options: { ...opts, statePath, cache: {} }, journal, log: journal + ".log", received, release };
  }
  return { start, dir, paths, rows };
}

test("SIGKILL across six batches matches whole-journal recovery, including wire rows", async () => {
  const f = await fixture();
  async function run(point: string) {
    const lost = point.endsWith("lost-reply");
    const { options, journal, log, received, release } = f.start(point, lost);
    await killAt(options, point, 4, f.dir, lost ? received.promise : undefined);
    if (lost) release.resolve();
    const read = () => [loadState(options.statePath), loadState(journal)];
    const stopped = read(), sent = [...f.rows];
    if (point.startsWith("fold") || point === "truncate") expect(fs.statSync(log).size).toBeGreaterThan(0);
    await shipOnce({ ...options, writeState: point.startsWith("whole-") ? saveState : undefined });
    expect(new Set(f.rows).size).toBe(6);
    return { stopped, sent, resumed: read(), rows: [...f.rows] };
  }
  for (const point of ["journal-before", "before", "progress", "checkpoint", "lost-reply"]) {
    const reference = await run("whole-" + point);
    // A complete unsynced append survives SIGKILL. A torn append is tested separately.
    const phases = point === "before" ? ["appended", "before", "fold-before", "fold-after", "truncate"] : [point];
    for (const phase of phases) {
      expect(await run(phase), phase).toEqual(reference);
    }
  }
}, 30_000);

test("repair only the torn tail, even with multibyte paths, and seed history read-only", async () => {
  const f = await fixture();
  const { options, journal, log } = f.start("state");
  await shipOnce({ ...options, maxLines: 2 });
  const expected = loadState(journal);
  const path = Object.keys(expected.files).find(p => expected.files[p].offset === fs.statSync(p).size)!;
  const data = fs.readFileSync(log);
  expect(fs.statSync(log).mode & 0o777).toBe(0o600);
  fs.appendFileSync(log, data.subarray(0, data.indexOf(10) - 3));
  // Only the last line lacks LF. Complete records before it are valid.
  expect(loadState(journal)).toEqual(expected);
  const imported = join(f.dir, "import");
  fs.renameSync(options.statePath, options.statePath + ".saved");
  seedLineage({ path } as Source, imported, [options.statePath]);
  fs.renameSync(options.statePath + ".saved", options.statePath);
  expect(loadState(imported + ".generations").files[path]).toEqual(expected.files[path]);
  expect(fs.statSync(log).size).toBeGreaterThan(data.length);
  await shipOnce({ ...options, maxLines: 1 });
  expect(loadState(journal).files[path]).toEqual(expected.files[path]);
  for (const bad of ["{", "{}", "", '{"path":"a","checkpoint":{}}']) {
    fs.writeFileSync(log, bad + "\n" + data);
    expect(() => loadState(journal)).toThrow();
    await expect(shipOnce(options)).rejects.toThrow();
  }
  expect(f.rows).toHaveLength(3);
});

test("log and directory are synced before send, fold leaves the v3 journal self-contained", async () => {
  const f = await fixture();
  const { options, journal, log } = f.start("state");
  const events: string[] = [], sync = fs.fsyncSync;
  const synced = spyOn(fs, "fsyncSync").mockImplementation(fd => {
    sync(fd);
    events.push(fs.fstatSync(fd).isDirectory() ? "dir" : "file");
  });
  const insert = options.clickhouse.insert.bind(options.clickhouse);
  options.clickhouse.insert = async (...args) => { events.push("send"); await insert(...args); };
  try { await shipOnce({ ...options, maxLines: 1 }); } finally { synced.mockRestore(); }
  expect(events.slice(0, 3)).toEqual(["file", "dir", "send"]);
  const expected = loadState(journal);
  const fold = () => program("src/ship/main.ts", { HOME: f.dir }, ["--fold-generations", options.statePath]).ended;
  const unlock = lockShipState("fixture", options.statePath, "busy");
  try { expect((await fold()).code).toBe(1); } finally { unlock(); }
  expect(fs.statSync(log).size).toBeGreaterThan(0);
  expect((await fold()).code).toBe(0);
  expect(fs.statSync(log).size).toBe(0);
  expect(JSON.parse(fs.readFileSync(journal, "utf8"))).toEqual(expected);
});

test("each single-file loss retains acknowledged generations and replays only missing progress", async () => {
  const f = await fixture();
  for (const loss of ["progress", "journal", "log"]) {
    const { options, journal, log } = f.start(loss);
    await shipOnce({ ...options, maxLines: 2 });
    const expected = loadState(options.statePath).files;
    fs.unlinkSync(loss === "progress" ? options.statePath : loss === "journal" ? journal : log);
    await shipOnce(options);
    expect(f.rows.length).toBe(loss === "progress" ? 11 : 6);
    for (const path of f.paths) {
      const cp = loadState(options.statePath).files[path];
      expect(cp.generation).toBe(expected[path].generation);
      expect(cp.offset).toBe(fs.statSync(path).size);
      expect(loadState(journal).files[path].fingerprint).toBe(cp.fingerprint);
    }
  }
});
