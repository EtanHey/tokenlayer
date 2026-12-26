import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { shipOnce, type ShipOptions } from "../../src/ship/ship";
import { loadState } from "../../src/ship/state";

const windowBytes = 64 * 1024;
const line = '{"entrypoint":"cli"}\n';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true });
});

function fixture() {
  fs.mkdirSync(".local", { recursive: true });
  const dir = fs.mkdtempSync(join(process.cwd(), ".local/prefix-"));
  dirs.push(dir);
  const path = join(dir, "test.jsonl");
  const rows: { generation: string; byte_offset: number }[] = [];
  let time = Date.now();
  const opts: ShipOptions = {
    cache: {}, machine: "test", roots: [{ kind: "claude", dir }], statePath: join(dir, "state"),
    rateBytesPerSec: 0, now: () => time,
    clickhouse: { async insert(_table: string, batch: typeof rows) { rows.push(...batch); } } as ShipOptions["clickhouse"],
  };
  // Distinct lines ensure a one-byte shift also changes the end of the prefix.
  const data = line + Array.from({ length: 160 }, (_, i) => JSON.stringify({ i }).padEnd(1023) + "\n").join("");
  fs.writeFileSync(path, data);
  return { data, path, opts, rows, checkpoint: () => loadState(opts.statePath).files[path]!,
    append: () => fs.appendFileSync(path, line), advance: (ms: number) => time += ms };
}

async function bytesRead(run: () => Promise<unknown>) {
  const read = spyOn(fs, "readSync");
  try {
    await run();
    return read.mock.results.reduce((total, result) => total + Number(result.value), 0);
  } finally { read.mockRestore(); }
}

test("20 growing passes read one full 5 MiB prefix, at most 64 KiB per pass and the new lines", async () => {
  const { path, opts, append, checkpoint } = fixture();
  const size = 5 * 1024 * 1024;
  fs.writeFileSync(path, line.trimEnd().padEnd(1023) + "\n" + "{}".padEnd(1023).concat("\n").repeat(size / 1024 - 1));
  await shipOnce(opts);
  opts.cache = {}; // Cold daemon, existing checkpoint.
  const bytes = await bytesRead(async () => {
    for (let i = 0; i < 20; i++) {
      append();
      expect((await shipOnce(opts)).lines).toBe(1);
    }
  });
  expect(bytes).toBeGreaterThanOrEqual(size);
  expect(bytes).toBeLessThanOrEqual(size + 20 * (windowBytes + line.length));
  expect(checkpoint().fingerprint).toBe(createHash("sha256").update(fs.readFileSync(path)).digest("hex"));
});

for (const mode of ["growing", "quiet", "restart"]) {
  test("a same-length middle edit gets a new generation on full verification while " + mode, async () => {
    const { path, data, opts, append, advance, rows, checkpoint } = fixture();
    await shipOnce(opts);
    const original = checkpoint();
    const baseline = opts.statePath + "-full";
    fs.copyFileSync(opts.statePath, baseline);
    const changed = data.replace('{"i":50}', '{"i":99}');
    fs.writeFileSync(path, changed);
    fs.utimesSync(path, new Date(), new Date(Date.now() + 2000));
    if (mode === "growing") append();
    expect((await shipOnce(opts)).resets).toBe(0);
    expect(checkpoint().generation).toBe(original.generation);
    advance(599_999);
    if (mode === "growing") append();
    expect((await shipOnce(opts)).resets).toBe(0);
    if (mode === "restart") opts.cache = {};
    else advance(2);
    rows.length = 0;
    expect((await shipOnce(opts)).resets).toBe(1);
    const replay = rows.splice(0);
    expect(checkpoint().generation).not.toBe(original.generation);
    expect(replay).toHaveLength(mode === "growing" ? 163 : 161);
    // Compare to a full verification of the identical file and original generation.
    await shipOnce({ ...opts, cache: undefined, statePath: baseline });
    expect(checkpoint()).toEqual(loadState(baseline).files[path]!);
    expect(rows).toEqual(replay);
    advance(600_001);
    expect(await bytesRead(() => shipOnce(opts))).toBe(0);
  });
}

test("a quiet append pays for one full read, then becomes free again", async () => {
  const { opts, append, advance, checkpoint } = fixture();
  await shipOnce(opts);
  append();
  expect(await bytesRead(() => shipOnce(opts))).toBe(windowBytes + line.length);
  expect(await bytesRead(() => shipOnce(opts))).toBe(0);
  advance(600_001);
  expect(await bytesRead(() => shipOnce(opts))).toBe(checkpoint().offset);
  advance(600_001);
  expect(await bytesRead(() => shipOnce(opts))).toBe(0);
});

test("evicting the oldest of 65 active files makes even its quiet prefix due", async () => {
  const { path, opts, append, checkpoint } = fixture();
  await shipOnce(opts);
  append();
  await shipOnce(opts);
  const others = Array.from({ length: 64 }, (_, i) => path + i + ".jsonl");
  for (const other of others) fs.copyFileSync(path, other);
  await shipOnce({ ...opts, files: others });
  expect(await bytesRead(() => shipOnce({ ...opts, files: [path] }))).toBe(checkpoint().offset);
});

test("shifted bytes, truncation and replacement reset immediately", async () => {
  const { opts, path, data, checkpoint } = fixture();
  await shipOnce(opts);
  fs.writeFileSync(path, " " + data);
  expect((await shipOnce(opts)).resets).toBe(1);
  const previous = checkpoint();
  fs.writeFileSync(path + ".new", " " + data + line);
  fs.renameSync(path + ".new", path);
  expect((await shipOnce(opts)).resets).toBe(1);
  expect(checkpoint().inode).not.toBe(previous.inode);
  fs.truncateSync(path, line.length + 1);
  expect((await shipOnce(opts)).resets).toBe(1);
});

test("a rewrite that decides an unknown harness cannot replay under the old generation", async () => {
  const { opts, path, data, checkpoint, advance } = fixture();
  const marker = '{"entrypoint":"sdk-ts"}\n';
  fs.writeFileSync(path, "{}".padEnd(marker.length - 1) + "\n" + data.slice(line.length));
  await shipOnce(opts);
  const previous = checkpoint();
  expect(previous.harnessDecided).toBe(false);
  fs.writeFileSync(path, marker + data.slice(line.length) + line);
  await shipOnce(opts);
  advance(600_001);
  await shipOnce(opts);
  expect(checkpoint().parser.harness).toBe("t3");
  expect(checkpoint().generation).not.toBe(previous.generation);
});

test("a failed insert forces full verification of the journal and resumes at the acknowledged byte", async () => {
  const { opts, path, append, checkpoint, rows } = fixture();
  await shipOnce(opts);
  append();
  await shipOnce(opts);
  const ack = checkpoint();
  append();
  const insert = spyOn(opts.clickhouse, "insert").mockRejectedValueOnce(Error("failed"));
  try { await expect(shipOnce(opts)).rejects.toThrow(); } finally { insert.mockRestore(); }
  expect(checkpoint()).toEqual(ack);
  rows.length = 0;
  const length = fs.statSync(path).size;
  expect(await bytesRead(() => shipOnce(opts))).toBeGreaterThanOrEqual(length + ack.offset);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ generation: ack.generation, byte_offset: ack.offset });
  append();
  expect(await bytesRead(() => shipOnce({ ...opts, cache: undefined }))).toBe(length + line.length);
});
