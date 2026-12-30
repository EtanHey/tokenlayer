import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { shipOnce, type ShipOptions } from "../../src/ship/ship";
import { loadState } from "../../src/ship/state";
import { compareQuiet } from "./quiet-cases";

compareQuiet(shipOnce);

function fixture() {
  fs.mkdirSync(".local", { recursive: true });
  const root = fs.mkdtempSync(join(process.cwd(), ".local/quiet-test-"));
  const rows: unknown[] = [];
  const opts: ShipOptions = {
    machine: "fixture", roots: [{ kind: "codex", dir: root }], cache: {},
    statePath: join(root, "state"), rateBytesPerSec: 0,
    clickhouse: { async insert(_table: string, batch: unknown[]) { rows.push(...batch); } } as ShipOptions["clickhouse"],
  };
  return { root, opts, rows };
}

test("one zstd lookup per pass across packed files, including both decodes and recovery", async () => {
  const { root, opts, rows } = fixture();
  for (const name of ["one", "two"]) fs.writeFileSync(join(root, name + ".jsonl.zst"), Bun.zstdCompressSync(Buffer.from("{}\n")));
  const which = Bun.which;
  const lookup = spyOn(Bun, "which");
  try {
    const calls = [];
    for (const present of [false, true, true]) {
      lookup.mockClear();
      lookup.mockImplementation((name, options) => !present && name === "zstd" ? null : which(name, options));
      await shipOnce(opts);
      calls.push(lookup.mock.calls.filter(([name]) => name === "zstd").length);
      expect(rows).toHaveLength(present ? 2 : 0);
      expect(Object.keys(loadState(opts.statePath).files)).toHaveLength(present ? 2 : 0);
    }
    expect(calls).toEqual([1, 1, 1]);
  } finally { lookup.mockRestore(); }
});

test("an active append followed by truncation between polls must reach the store", async () => {
  const { root, opts, rows } = fixture();
  const file = join(root, "old.jsonl");
  opts.now = () => Date.now() + 5000;
  fs.writeFileSync(file, "{}\n");
  await shipOnce(opts);
  await shipOnce(opts);
  fs.appendFileSync(file, '{"n":1}\n');
  await shipOnce(opts);
  fs.truncateSync(file, 3);
  await shipOnce(opts);
  expect(rows).toContainEqual(expect.objectContaining({ byte_offset: 3 }));
  for (const suffix of ["", ".generations"]) {
    expect(loadState(opts.statePath + suffix).files[file].offset).toBe(3);
  }
});

test("quiet passes avoid rollback copies for unchanged checkpoints", async () => {
  const { root, opts } = fixture();
  fs.writeFileSync(join(root, "plain.jsonl"), "{}\n");
  fs.writeFileSync(join(root, "packed.jsonl.zst"), Bun.zstdCompressSync(Buffer.from("{}\n")));
  await shipOnce(opts);
  const copies = spyOn(globalThis, "structuredClone");
  try {
    await shipOnce(opts);
    expect(copies.mock.calls.filter(([value]) => value && typeof value === "object" && "generation" in value)).toHaveLength(0);
  } finally { copies.mockRestore(); }
});

const day = 86_400_000;

test("each old file gets one check every six passes, active files and folders get every pass", async () => {
  const { root, opts } = fixture();
  let now = Date.now() + 2 * day;
  opts.now = () => now;
  opts.sinceMs = now - 3 * day;
  const sub = join(root, "sub");
  fs.mkdirSync(sub);
  const old = Array.from({ length: 24 }, (_, i) => join(sub, i + ".jsonl"));
  const active = [join(root, "mtime.jsonl"), join(root, "ctime.jsonl")];
  for (const file of [...old, ...active]) fs.writeFileSync(file, "{}\n");
  for (const file of old.slice(12)) fs.utimesSync(file, 1, 1);
  const seen: string[] = [];
  opts.stat = file => {
    seen.push(file);
    const st = fs.statSync(file);
    if (file === active[0]) st.mtimeMs = now;
    if (file === active[1]) st.ctimeMs = now;
    return st;
  };
  await shipOnce(opts);
  await shipOnce(opts);
  const stats = spyOn(fs, "statSync");
  try {
    for (let cycle = 0; cycle < 2; cycle++) {
      const visits: string[] = [];
      for (let pass = 0; pass < 6; pass++) {
        stats.mockClear();
        seen.length = 0;
        now += 10_000;
        await shipOnce(opts);
        for (const dir of [root, sub]) expect(stats.mock.calls.some(([p]) => p === dir)).toBe(true);
        for (const p of active) expect(seen).toContain(p);
        const checks = seen.filter(p => old.includes(p));
        expect(checks).toHaveLength(4);
        visits.push(...checks);
      }
      expect(visits.sort()).toEqual([...old].sort());
    }
  } finally { stats.mockRestore(); }
});
