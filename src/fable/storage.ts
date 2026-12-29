import {
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  openSync,
  closeSync,
  fsyncSync,
  appendFileSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { State } from "./core";
import { finishEventTail } from "./events";
import { writeErr } from "../lib/egress";
export const statePath = () =>
  process.env.TOKENLAYER_FABLE_STATE ??
  join(homedir(), ".config/tokenlayer/fable-switch.json");
/** Caller holds the lock, so `<state>.tmp` has one user: a file or link found there is a leftover. */
export function save(s: State, path = statePath()) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + ".tmp";
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, "wx", 0o600);
  let open = true;
  try {
    writeFileSync(fd, JSON.stringify(s));
    fsyncSync(fd);
    open = false;
    closeSync(fd);
    renameSync(tmp, path);
  } catch (error) {
    // The first error is the one to report, whatever the clean-up meets.
    try { if (open) closeSync(fd); } catch {}
    try { rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
  const dir = openSync(dirname(path), "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}
/** Kernel lock is shared with dashboard writers and released automatically on process death. */
export async function locked<T>(
  fn: () => Promise<T>,
  path = statePath(),
): Promise<T> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const { dlopen, FFIType } = await import("bun:ffi");
  const lib = dlopen(
    process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6",
    { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } },
  );
  const fd = openSync(path + ".lock", "a", 0o600);
  try {
    for (let i = 0; lib.symbols.flock(fd, 6) !== 0; i++) {
      if (i >= 100) throw Error("controller busy");
      await Bun.sleep(100);
    }
    return await fn();
  } finally {
    lib.symbols.flock(fd, 8);
    closeSync(fd);
    lib.close();
  }
}
export const eventPath = () =>
  process.env.TOKENLAYER_FABLE_EVENTS ??
  join(homedir(), ".local/state/tokenlayer/fable/events.jsonl");

/** Under the controller lock, recover an append interrupted before the debt was cleared. */
export function retryEvent(value: unknown, path = eventPath()) {
  let lines: string[];
  try {
    lines = readFileSync(path, "utf8").split("\n");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return event(value, path);
  }
  const line = JSON.stringify(value);
  if (lines.at(-1) === line) {
    // The shipper needs the delimiter. Keep the exact payload and its event ID.
    const fd = openSync(path, "a", 0o600);
    try {
      appendFileSync(fd, "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } else if (!lines.includes(line)) {
    event(value, path);
  }
}

export function event(value: unknown, path = eventPath()) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let fd: number;
  try { fd = openSync(path, "a+", 0o600); }
  catch { fd = openSync(path, "a", 0o600); } // A write-only history file can still take an intent.
  try {
    const line = JSON.stringify(value) + "\n";
    const tail = finishEventTail(fd, path);
    appendFileSync(fd, (tail === "ready" ? "" : "\n") + line);
    fsyncSync(fd);
    if (tail === "needs-repair")
      writeErr("fable: incomplete event left in the log, history needs operator repair");
  } finally {
    closeSync(fd);
  }
}
