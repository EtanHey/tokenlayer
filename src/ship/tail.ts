import { closeSync, fstatSync, openSync, readSync, type Stats } from "node:fs";
import { recordGuard, recordLimit } from "./record-limit";

type LineRange = { offset: number; bytes: number };
export type Line = LineRange & { text: string };
export type ReadResult<T extends LineRange = Line> = { lines: T[]; nextOffset: number; raw: Buffer };
type Read = (fd: number, buf: Buffer, start: number, length: number, position: number) => number;

const NL = 0x0a;

/**
 * Read complete `\n`-terminated lines from `offset`, about `budget` bytes, ending on a line boundary.
 * A trailing line without `\n` is still being written and is left for the next read.
 * A single line larger than the budget is read whole. Unset bounds preserve legacy uncapped reads.
 */
export function readCompleteLines(
  path: string | number, offset: number, budget: number, maxRecordBytes: number | undefined, mode: "ranges",
): ReadResult<LineRange> & { opened: Stats };
export function readCompleteLines(
  path: string | number, offset: number, budget: number, maxRecordBytes?: number, read?: Read,
): ReadResult & { opened: Stats };
export function readCompleteLines(
  path: string | number, offset: number, budget: number, maxRecordBytes?: number, mode: Read | "ranges" = readSync,
): ReadResult<LineRange> & { opened: Stats } {
  const read: Read = mode === "ranges" ? readSync : mode;
  if (maxRecordBytes !== undefined) recordLimit(maxRecordBytes);
  const fd = typeof path === "number" ? path : openSync(path, "r");
  try {
    const opened = fstatSync(fd);
    const size = opened.size;
    if (offset > size) throw Error("file shortened before read");
    if (offset === size) return { opened, lines: [], nextOffset: offset, raw: Buffer.alloc(0) };
    const window = Math.max(1, Math.min(budget, size - offset));
    const ceiling = maxRecordBytes === undefined ? Infinity : Math.max(window, maxRecordBytes + 1);
    let want = window;
    let buf = Buffer.allocUnsafe(want);
    let n = 0;
    let end: number;
    for (;;) {
      while (n < want) {
        const got = read(fd, buf, n, want - n, offset + n);
        if (!got) throw Error("file shortened during read");
        n += got;
      }
      if (maxRecordBytes !== undefined) recordGuard(maxRecordBytes)(buf);
      end = buf.lastIndexOf(NL);
      if (end >= 0 || offset + n >= size) break;
      want = Math.min(want * 2, ceiling, size - offset);
      const larger = Buffer.allocUnsafe(want);
      buf.copy(larger);
      buf = larger;
    }
    if (end < 0) return { opened, lines: [], nextOffset: offset, raw: Buffer.alloc(0) };
    return { opened, ...scanLines(buf.subarray(0, end + 1), offset, mode !== "ranges") };
  } finally {
    if (typeof path === "string") closeSync(fd);
  }
}

export function splitLines(raw: Buffer, offset: number): ReadResult {
  return scanLines(raw, offset, true);
}

function scanLines(raw: Buffer, offset: number, text: true): ReadResult;
function scanLines(raw: Buffer, offset: number, text: boolean): ReadResult<LineRange>;
function scanLines(raw: Buffer, offset: number, text: boolean): ReadResult<LineRange> {
  const lines: (Line | LineRange)[] = [];
  let start = 0;
  while (start < raw.length) {
    const nl = raw.indexOf(NL, start);
    if (nl < 0) break;
    if (nl > start) {
      const bytes = nl - start + 1;
      lines.push(text
        ? { offset: offset + start, bytes, text: raw.toString("utf8", start, nl) }
        : { offset: offset + start, bytes });
    }
    start = nl + 1;
  }
  return { lines, nextOffset: offset + raw.length, raw };
}
