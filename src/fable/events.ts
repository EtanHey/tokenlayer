import {
  readFileSync,
  existsSync,
  writeFileSync,
  renameSync,
  openSync,
  closeSync,
  fsyncSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  readSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import type { ClickHouse } from "../lib/clickhouse";
import { replaceFileSync } from "../lib/atomic-write";
import { writeErr } from "../lib/egress";
class PermanentShippingFault extends Error {
  constructor(readonly code: string) { super(code); }
}
const hash = (line: Buffer | string) =>
  createHash("sha256").update(line).digest("hex");

function parseEvent(line: string) {
  try {
    const { at, op, stage }: Record<string, unknown> = JSON.parse(line);
    if (typeof at === "string" && Number.isFinite(Date.parse(at)) &&
        typeof op === "string" && typeof stage === "string")
      return { at, op, stage };
  } catch { /* incomplete or malformed */ }
}

function readCursor(cursorPath: string, data: Buffer) {
  const cursor: { offset: number; lineHash: string; pendingEnd?: number } =
    lstatSync(cursorPath, { throwIfNoEntry: false })
      ? JSON.parse(readFileSync(cursorPath, "utf8"))
      : { offset: 0, lineHash: "" };
  if (cursor.offset > data.length || (cursor.pendingEnd ?? 0) > data.length)
    throw new PermanentShippingFault("log_truncated");
  if (cursor.offset) {
    const start = data.lastIndexOf("\n", cursor.offset - 2) + 1;
    if (hash(data.subarray(start, cursor.offset - 1)) !== cursor.lineHash)
      throw new PermanentShippingFault("cursor_mismatch");
  }
  return cursor;
}

function syncDirectory(path: string) {
  const dir = openSync(dirname(path), "r");
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

function keepFragment(path: string, start: number, tail: Buffer) {
  // The final name records that we reported this fragment, even if the cut failed.
  const copy = `${path}.torn-${start}-${hash(tail)}`;
  const prior = lstatSync(copy, { throwIfNoEntry: false });
  if (prior) {
    if (!prior.isFile() || (prior.mode & 0o777) !== 0o600 || !readFileSync(copy).equals(tail))
      throw Error("invalid saved fragment");
  } else {
    replaceFileSync(copy + ".saving", tail, 0o600);
    syncDirectory(path);
    writeErr("fable: kept an incomplete event in a private file beside the event log");
    renameSync(copy + ".saving", copy);
  }
  syncDirectory(path);
}

/** The controller lock covers this decision and the append. Only the last case needs operator repair. */
export function finishEventTail(fd: number, path: string): "ready" | "missing-newline" | "needs-repair" {
  try {
    const { size } = fstatSync(fd);
    if (!size) return "ready";
    const last = Buffer.alloc(1);
    try {
      if (readSync(fd, last, 0, 1, size - 1) === 1 && last[0] === 10) return "ready";
    } catch {
      // A failed probe tells us nothing about the separator. Check the full read below.
    }

    const data = readFileSync(path);
    if (data.length !== size) throw Error();
    if (data[size - 1] === 10) return "ready";
    const boundary = data.lastIndexOf(10) + 1;
    const tail = data.subarray(boundary);
    if (isUtf8(tail) && parseEvent(tail.toString("utf8"))) return "missing-newline";
    const { offset, pendingEnd = offset } = readCursor(path + ".cursor", data);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(pendingEnd) ||
        pendingEnd < offset || pendingEnd > boundary ||
        (offset && data[offset - 1] !== 10) || (pendingEnd && data[pendingEnd - 1] !== 10))
      throw Error();

    keepFragment(path, boundary, tail);
    try {
      ftruncateSync(fd, boundary);
    } catch {
      // A failed cut may already have taken effect. Never insert a blank record there.
      if (fstatSync(fd).size !== boundary) return "needs-repair";
    }
    return "ready";
  } catch { // read-failure: Needs-repair prevents appending over an unknown record boundary.
    // History can wait for repair. An intent write must still let routing proceed.
    return "needs-repair";
  }
}

/** Cursor advances only after acknowledgement; a persisted pending batch pins ambiguous retries. */
export async function shipEvents(
  ch: Pick<ClickHouse, "insert">,
  path = process.env.TOKENLAYER_FABLE_EVENTS ??
    join(homedir(), ".local/state/tokenlayer/fable/events.jsonl"),
) {
  if (!existsSync(path)) return;
  const cursorPath = path + ".cursor";
  const data = readFileSync(path);
  const cursor = readCursor(cursorPath, data);
  const end = cursor.pendingEnd ?? data.lastIndexOf("\n") + 1;
  if (end <= cursor.offset) return;
  const persist = () => {
    writeFileSync(cursorPath + ".tmp", JSON.stringify(cursor), { mode: 0o600 });
    const fd = openSync(cursorPath + ".tmp", "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(cursorPath + ".tmp", cursorPath);
    syncDirectory(cursorPath);
  };
  cursor.pendingEnd = end;
  persist();
  const lines = data
    .subarray(cursor.offset, end)
    .toString("utf8")
    .trimEnd()
    .split("\n");
  const tokens = lines.map(hash);
  const rows = lines.map((line, i) => {
    const e = parseEvent(line);
    if (!e) throw new PermanentShippingFault("malformed_event");
    return {
      ts: e.at.replace("T", " ").replace("Z", ""),
      op: e.op,
      stage: e.stage,
      payload: line,
      event_id: tokens[i],
    };
  });
  await ch.insert(
    "fable_switch_events",
    rows,
    "fable-" + hash(tokens.join("\n")),
  );
  cursor.offset = end;
  cursor.lineHash = tokens.at(-1)!;
  delete cursor.pendingEnd;
  persist();
}
export async function shipBestEffort(
  ch: Pick<ClickHouse, "insert">,
  log: (message: string) => void,
  path?: string,
) {
  try {
    await shipEvents(ch, path);
  } catch (error) {
    log(error instanceof PermanentShippingFault
      ? `fable: event shipping permanent fault (${error.code}); operator repair required; durable batch retained`
      : "fable: event shipping unavailable; durable batch retained for retry");
  }
}
