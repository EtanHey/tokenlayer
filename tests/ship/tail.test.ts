import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, readSync, renameSync, rmSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { loadState } from "../../src/ship/state";
import { errorClass } from "../../src/ship/heartbeat";
import { join } from "node:path";
import { readCompleteLines } from "../../src/ship/tail";
import { RAW_BYTES } from "../../src/lib/clickhouse";
import { shipOnce, type ShipOptions } from "../../src/ship/ship";
import { aggregateLocalRoots } from "../../src/usage-daily/aggregate";

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "tokenlayer-tail-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// The tail buffer is allocated after fstat, immediately before the positional read.
async function duringRead(size: number, change: () => void, run: () => Promise<unknown>) {
  const alloc = Buffer.allocUnsafe;
  let hits = 0;
  Buffer.allocUnsafe = (length) => {
    if (length === size && ++hits === 1) change();
    if (hits > 8) throw Error("repeated read without progress");
    return alloc(length);
  };
  try { await run(); } finally { Buffer.allocUnsafe = alloc; }
  expect(hits).toBe(1);
}

for (const mode of ["gone", "resume", "split", "replace", "shorten", "rewrite", "rewrite-unlink", "EACCES", "packed"]) {
  test.skipIf(mode === "packed" && !Bun.which("zstd") || mode === "EACCES" && process.getuid?.() === 0)(
    `last batch before insert: ${mode}`, async () => {
      const root = join(dir, "sessions"), statePath = join(dir, "state");
      mkdirSync(root);
      const path = join(root, "a.jsonl"), a = '{"x":1}\n', b = '{"x":2}\n';
      const offsets: number[] = [];
      const opts: ShipOptions = {
        machine: "fixture", statePath, roots: [{ kind: "codex", dir: root }], rateBytesPerSec: 0,
        clickhouse: { insert: async (_: string, rows: { byte_offset: number }[]) => {
          offsets.push(...rows.map(r => r.byte_offset));
        } } as ShipOptions["clickhouse"],
      };
      if (mode === "resume") {
        writeFileSync(path, a);
        await shipOnce(opts);
        appendFileSync(path, b);
      } else if (mode === "packed") writeFileSync(path + ".zst", Bun.zstdCompressSync(Buffer.from(a + b)));
      else writeFileSync(path, a + b);
      let checks = 0;
      const result = await shipOnce({ ...opts, batchLines: mode === "split" ? 1 : undefined, shouldStop() {
        // Admission, batch start, then immediately before the identity check.
        if (++checks === 3) {
          if (mode === "replace") renameSync(path, path + ".old");
          if (mode === "replace" || mode.startsWith("rewrite")) writeFileSync(path, b + a);
          if (mode === "shorten") truncateSync(path, a.length);
          if (mode === "EACCES") chmodSync(root, 0);
          if (["gone", "resume", "split", "rewrite-unlink"].includes(mode)) unlinkSync(path);
        }
        return false;
      } }).catch(error => error).finally(() => chmodSync(root, 0o700));
      expect(checks).toBeGreaterThanOrEqual(3);
      if (!["gone", "resume", "split", "packed"].includes(mode)) {
        expect(result).toBeInstanceOf(AggregateError);
        expect(offsets).toEqual([]);
        return;
      }
      const checkpoint = loadState(statePath).files[path];
      expect((await shipOnce(opts)).lines).toBe(0);
      expect(offsets).toEqual([0, a.length]);
      expect(result.files).toBe(1);
      expect(checkpoint.offset).toBe(a.length + b.length);
      expect(loadState(statePath).files[path]).toEqual(checkpoint);
    });
}

test("plain shipping decodes only LF-inclusive ranges while text readers keep snapshots", async () => {
  const path = join(dir, "mixed.jsonl"), statePath = join(dir, "state");
  const a = '{"type":"user","text":"é🌱"}\r\n', b = '{"type":"user","text":"שלום"}\n';
  const complete = Buffer.from("\n" + a + "\n" + b + "\n");
  writeFileSync(path, Buffer.concat([complete, Buffer.from('{"text":"未')]));
  const offsets = [1, 2 + Buffer.byteLength(a)];
  const read = readCompleteLines(path, 0, 1024);
  expect(read.raw).toEqual(complete);
  expect(read.nextOffset).toBe(complete.length);
  read.raw.fill(0);
  expect(read.lines).toEqual([a, b].map((s, i) => ({
    offset: offsets[i], bytes: Buffer.byteLength(s), text: s.slice(0, -1),
  })));

  type Row = { byte_offset: number; line_bytes: number; raw: string; [RAW_BYTES]: Buffer };
  const rows: Row[] = [], conversions: string[] = [];
  const original = Buffer.prototype.toString;
  Buffer.prototype.toString = function (this: Buffer, encoding?: BufferEncoding, start?: number, end?: number) {
    const value = original.call(this, encoding, start, end);
    // Ignore harness detection on the file head and unrelated buffers.
    if (encoding === "utf8" && this.equals(complete)) conversions.push(value);
    return value;
  };
  try {
    await shipOnce({
      machine: "fixture", statePath, roots: [{ kind: "claude", dir }], rateBytesPerSec: 0,
      clickhouse: { insert: async (_: string, batch: Row[]) => { rows.push(...batch); } } as ShipOptions["clickhouse"],
    });
  } finally { Buffer.prototype.toString = original; }
  expect(loadState(statePath).files[path].offset).toBe(complete.length);
  expect(rows.map(r => [r.byte_offset, r.line_bytes, r.raw, r[RAW_BYTES]])).toEqual(
    [a, b].map((s, i) => [offsets[i], Buffer.byteLength(s), s, Buffer.from(s)]),
  );
  expect(conversions).toEqual([a, b]);
});

test("a lost offset fails instead of reporting EOF", () => {
  const path = join(dir, "short.jsonl");
  writeFileSync(path, "a");
  expect(() => readCompleteLines(path, 2, 10)).toThrow("shortened");
});

test("positive short reads continue at the next byte even across window growth", () => {
  const path = join(dir, "short.jsonl");
  writeFileSync(path, "a\n123456789\npartial");
  let next = 2;
  const result = readCompleteLines(path, next, 3, undefined, (fd, buf, start, length, position) => {
    expect(position).toBe(next);
    const n = readSync(fd, buf, start, Math.min(length, 2), position);
    next += n;
    return n;
  });
  expect(result.raw.toString()).toBe("123456789\n");
  expect(result.nextOffset).toBe(12);
});

test("daily aggregation counts a mid-read truncation as a failed file", async () => {
  const path = join(dir, "daily.jsonl");
  writeFileSync(path, "x".repeat(173));
  await duringRead(173, () => truncateSync(path), async () => {
    const result = await aggregateLocalRoots({ machine: "fixture", roots: [{ kind: "claude", dir }] });
    expect(result.filesFailed).toBe(1);
    expect(result.rows).toEqual([]);
  });
});

for (const rewrite of [false, true]) {
  test("append during retry after lost reply, prior rewrite=" + rewrite, async () => {
    const path = join(dir, "retry.jsonl"), statePath = join(dir, "state");
    const line = (text: string) => JSON.stringify({ type: "user", text }) + "\n";
    const [a, b, c, d, e, x] = ["A", "B", "C", "D", "E", "X"].map(line);
    const batches: { generation: string; byte_offset: number }[][] = [];
    const opts: ShipOptions = {
      machine: "fixture", statePath, roots: [{ kind: "claude", dir }], rateBytesPerSec: 0,
      clickhouse: { insert: async (_: string, rows: typeof batches[number]) => {
        batches.push(rows);
        if (batches.length === 2) throw Error("reply lost after insert");
      } } as ShipOptions["clickhouse"],
    };
    writeFileSync(path, a);
    await shipOnce(opts);
    appendFileSync(path, b + c + d);
    await expect(shipOnce(opts)).rejects.toBeInstanceOf(AggregateError);
    expect(batches[1].map(r => r.byte_offset)).toEqual([1, 2, 3].map(i => i * a.length));
    // A rewrite starts a new generation. Its bytes must not be checked against the old reservation.
    if (rewrite) writeFileSync(path, a + b + c + x);
    await duringRead((rewrite ? 4 : 3) * a.length, () => appendFileSync(path, e), () => shipOnce(opts));
    await shipOnce(opts);
    expect((await shipOnce(opts)).lines).toBe(0);
    const acknowledged = [...(rewrite ? [] : batches[0]), ...batches.slice(2).flat()];
    expect(acknowledged.map(r => r.byte_offset)).toEqual([0, 1, 2, 3, 4].map(i => i * a.length));
    expect(new Set(acknowledged.map(r => r.generation)).size).toBe(1);
    expect(acknowledged[0].generation !== batches[0][0].generation).toBe(rewrite);
  });
}

test("unchanged journal ahead after deletion saves the retry and reports unread bytes once", async () => {
  const path = join(dir, "retry.jsonl"), statePath = join(dir, "state");
  const line = '{"type":"user"}\n';
  const offsets: number[] = [], logs: string[] = [];
  let fail = false;
  const opts: ShipOptions = {
    machine: "fixture", statePath, roots: [{ kind: "claude", dir }], rateBytesPerSec: 0,
    clickhouse: { insert: async (_: string, rows: { byte_offset: number }[]) => {
      if (fail) throw Error("insert failed");
      offsets.push(...rows.map(r => r.byte_offset));
    } } as ShipOptions["clickhouse"],
  };
  writeFileSync(path, line);
  await shipOnce(opts);
  appendFileSync(path, line.repeat(3));
  fail = true;
  await expect(shipOnce(opts)).rejects.toBeInstanceOf(AggregateError);
  expect(loadState(statePath + ".generations").files[path].offset).toBe(4 * line.length);
  fail = false;
  let checks = 0;
  const result = await shipOnce({ ...opts, batchBytes: 2 * line.length, batchLines: 1,
    fileFailureBackoff: true, log: msg => logs.push(msg),
    shouldStop() {
      if (++checks === 3) unlinkSync(path);
      return false;
    },
  }).catch(error => error);
  expect(offsets).toEqual([0, line.length, 2 * line.length]);
  expect(loadState(statePath).files[path].offset).toBe(3 * line.length);
  expect(loadState(statePath).failures?.[path]).toBeUndefined();
  expect(errorClass(result)).toBe("file_errors");
  expect(result.errors).toHaveLength(1);
  expect((await shipOnce(opts)).lines).toBe(0);
  expect(logs).toEqual([`file deleted with ${line.length} unread bytes`]);
});

for (const mode of ["first", "equal", "inside", "longer", "ahead", "ahead-unlink"]) {
  test(`lost insert reply protects journal during rewrite: ${mode}`, async () => {
    const path = join(dir, "retry.jsonl"), statePath = join(dir, "state");
    const line = (tag: string) => JSON.stringify({ type: "user", text: tag.repeat(53) }) + "\n";
    const [a, b, c, d, x] = ["A", "B", "C", "D", "X"].map(line);
    const stored: string[] = [];
    let loseReply = false;
    const opts: ShipOptions = {
      machine: "fixture", statePath, roots: [{ kind: "claude", dir }], rateBytesPerSec: 0,
      clickhouse: { insert: async (_: string, rows: { generation: string }[]) => {
        stored.push(...rows.map(r => r.generation));
        if (loseReply) throw Error("reply lost after insert");
      } } as ShipOptions["clickhouse"],
    };
    writeFileSync(path, a);
    if (mode !== "first") await shipOnce(opts);
    appendFileSync(path, b + c + d);
    loseReply = true;
    await expect(shipOnce(opts)).rejects.toBeInstanceOf(AggregateError);
    loseReply = false;
    const journal = () => readFileSync(statePath + ".generations", "utf8");
    const before = journal();
    expect(stored).toHaveLength(4);
    // A later append puts the reserved end strictly inside the retry batch.
    const extra = mode === "inside" ? a : "";
    appendFileSync(path, extra);
    const retry = mode === "first" ? a + b + c + d : mode.startsWith("ahead") ? b : b + c + d + extra;
    const rewritten = a + b + c + x + extra + (mode === "longer" ? b : "");
    await duringRead(retry.length, () => {
      writeFileSync(path, rewritten);
      if (mode === "ahead-unlink") unlinkSync(path);
    }, async () => {
      await expect(shipOnce({ ...opts, batchBytes: retry.length })).rejects.toBeInstanceOf(AggregateError);
    });
    expect(journal()).toBe(before);
    expect(stored).toHaveLength(4);
    if (mode === "ahead-unlink") return;
    expect((await shipOnce(opts)).resets).toBe(1);
    expect(stored[4]).toBeDefined();
    expect(stored[4]).not.toBe(stored[0]);
    expect((await shipOnce(opts)).lines).toBe(0);
  });
}

for (const seed of [17, 59, 127]) {
  for (const mode of ["zero", "middle", "same", "longer", "replace", "append"]) {
    test(`ship checks ${mode} during read, seed ${seed}`, async () => {
      const path = join(dir, "fixture.jsonl"), statePath = join(dir, "state");
      const line = (n: number) => JSON.stringify({ type: "user", text: "a".repeat(n) }) + "\n";
      const a = line(seed), b = line(seed + 9), c = line(seed + 5);
      const offsets: number[] = [];
      const opts: ShipOptions = {
        machine: "fixture", statePath, roots: [{ kind: "claude", dir }], rateBytesPerSec: 0,
        clickhouse: { insert: async (_: string, rows: { byte_offset: number }[]) => {
          offsets.push(...rows.map(r => r.byte_offset));
        } } as ShipOptions["clickhouse"],
      };
      writeFileSync(path, a);
      await shipOnce(opts);
      const journal = () => readFileSync(statePath + ".generations", "utf8");
      const before = journal();
      appendFileSync(path, b + "     ");
      await duringRead(b.length + 5, () => {
        if (mode === "append") appendFileSync(path, line(seed));
        else if (mode === "zero" || mode === "middle") truncateSync(path, mode === "zero" ? 0 : a.length + 3);
        else {
          if (mode === "replace") renameSync(path, path + ".old");
          writeFileSync(path, c + b + (mode === "longer" ? a : ""));
        }
      }, async () => {
        if (mode === "append") expect((await shipOnce(opts)).lines).toBe(1);
        else await expect(shipOnce(opts)).rejects.toBeInstanceOf(AggregateError);
      });
      if (mode === "append") {
        expect(offsets).toEqual([0, a.length]);
        expect((await shipOnce(opts)).lines).toBe(1);
      } else {
        expect(journal()).toBe(before);
        expect(offsets).toEqual([0]);
        if (mode === "zero" || mode === "middle") writeFileSync(path, c + b);
        await shipOnce(opts);
        expect(offsets).toEqual(mode === "longer" ? [0, 0, c.length, c.length + b.length] : [0, 0, c.length]);
      }
      expect((await shipOnce(opts)).lines).toBe(0);
    });
  }
}

test("returns complete lines with exact byte offsets and leaves a partial last line unread", () => {
  const f = join(dir, "a.jsonl");
  writeFileSync(f, '{"a":"é"}\n{"b":2}\n{"partial"');
  const r = readCompleteLines(f, 0, 1024);
  expect(r.lines.map((l) => [l.offset, l.text])).toEqual([
    [0, '{"a":"é"}'],
    [11, '{"b":2}'],
  ]);
  expect(r.nextOffset).toBe(19);
});

test("resumes from an offset and respects the byte budget on line boundaries", () => {
  const f = join(dir, "b.jsonl");
  writeFileSync(f, "1111\n2222\n3333\n");
  const first = readCompleteLines(f, 0, 7);
  expect(first.lines.map((l) => l.text)).toEqual(["1111"]);
  const rest = readCompleteLines(f, first.nextOffset, 1024);
  expect(rest.lines.map((l) => [l.offset, l.text])).toEqual([
    [5, "2222"],
    [10, "3333"],
  ]);
  expect(rest.nextOffset).toBe(15);
});

test("a single line longer than the budget is still read whole", () => {
  const f = join(dir, "c.jsonl");
  const big = "x".repeat(5000);
  writeFileSync(f, `${big}\nnext\n`);
  const r = readCompleteLines(f, 0, 100);
  expect(r.lines[0].text.length).toBe(5000);
  expect(r.nextOffset).toBe(r.lines.at(-1)!.offset + r.lines.at(-1)!.bytes);
});

test("blank lines advance the offset but are not emitted", () => {
  const f = join(dir, "d.jsonl");
  writeFileSync(f, "a\n\nb\n");
  const r = readCompleteLines(f, 0, 1024);
  expect(r.lines.map((l) => [l.offset, l.text])).toEqual([
    [0, "a"],
    [3, "b"],
  ]);
  expect(r.nextOffset).toBe(5);
});
