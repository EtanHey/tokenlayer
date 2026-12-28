import { expect, test } from "bun:test";
import { HISTORY_MAX_RECORD_BYTES, recordGuard } from "../../src/ship/record-limit";

test("counts UTF-8 bytes and CR across calls, resetting only on LF", () => {
  const guard = recordGuard(4);
  const bytes = Buffer.from("a\n\n🙂\nabc\r\n🙂");
  guard(bytes.subarray(0, 5));
  guard(new Uint8Array());
  guard(bytes.subarray(5));
  expect(() => guard(Buffer.from("\r\n"))).toThrow(/^history record exceeds 0\.000003814697265625 MiB$/);
  for (const cap of [0, -1, 1.5, NaN, Infinity, HISTORY_MAX_RECORD_BYTES + 1]) {
    expect(() => recordGuard(cap)).toThrow(/^record limit must be between 1 byte and 16 MiB$/);
  }
});

test("matches a byte counter on seeded partitions through the first failing call", () => {
  let seed = 17;
  const next = (n: number) => (seed = (seed * 48271) % (2 ** 31 - 1)) % n;
  for (let trial = 0; trial < 100; trial++) {
    const cap = next(32) + 1, guard = recordGuard(cap);
    const input = Uint8Array.from({ length: 256 }, () => next(7) ? next(256) : 10);
    let bytes = 0;
    for (let start = 0; start < input.length;) {
      const chunk = input.subarray(start, start + 1 + next(23));
      for (const byte of chunk) {
        bytes = byte === 10 ? 0 : bytes + 1;
        if (bytes > cap) break;
      }
      if (bytes > cap) {
        expect(() => guard(chunk)).toThrow(new Error(`history record exceeds ${cap / 1024 ** 2} MiB`));
        break;
      }
      guard(chunk);
      start += chunk.length;
    }
  }
});

test("long JSONL uses bounded LF searches even with a late delimiter", () => {
  let iterations = 0;
  const windows: number[] = [];
  class Probe extends Uint8Array {
    override indexOf(byte: number, from = 0) {
      expect(byte).toBe(10);
      windows.push(this.length - from);
      return super.indexOf(byte, from);
    }
  }
  const line = JSON.stringify({ text: "x".repeat(65536) });
  const data = new Probe(Buffer.from(line + "\n" + line + "\n"));
  const guard = recordGuard(line.length);
  for (const chunk of [data.subarray(0, 32768), data.subarray(32768)]) {
    Object.defineProperty(chunk, Symbol.iterator, { value: function* () {
      for (let i = 0; i < chunk.length; i++) {
        iterations++;
        yield chunk[i];
      }
    } });
    guard(chunk);
  }
  console.log({ iterations, searches: windows.length, windows });
  expect(iterations).toBe(0);
  expect(windows).toEqual([32768, line.length + 1 - 32768, line.length + 1]);
  windows.length = 0;
  guard(data.subarray(0, line.length - 1));
  expect(() => guard(data)).toThrow("history record exceeds");
  expect(windows).toEqual([line.length - 1, 2]);
});
