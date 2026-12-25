import {
  writeFileSync,
  renameSync,
  mkdirSync,
  openSync,
  closeSync,
  fsyncSync,
  appendFileSync,
  lstatSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import type { State } from "./core";
export const statePath = () =>
  process.env.TOKENLAYER_FABLE_STATE ??
  join(homedir(), ".config/tokenlayer/fable-switch.json");
/** Only ESRCH proves that no such process exists. */
function running(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== "ESRCH";
  }
}
/**
 * Clear temporary files that a killed save left beside `path`: plain files only, never a link, and never the file of
 * another process that still runs. save() does not wait, so a file with this process's number is no save in progress.
 */
function clearLeftovers(path: string) {
  const prefix = basename(path) + ".";
  try {
    for (const name of readdirSync(dirname(path))) {
      if (!name.startsWith(prefix)) continue;
      const pid = /^(\d+)\.(?:[0-9a-f-]{36}\.)?tmp$/.exec(name.slice(prefix.length))?.[1];
      if (!pid || (Number(pid) !== process.pid && running(Number(pid)))) continue;
      const file = join(dirname(path), name);
      if (lstatSync(file).isFile()) unlinkSync(file);
    }
  } catch {
    /* The save does not depend on it: its own file has a fresh name. */
  }
}
/** Caller holds the lock. The old file stays whole until the new one replaces it. */
export function save(s: State, path = statePath()) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  clearLeftovers(path); // First, so that a full disk has their room again.
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(s));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* The first error is the one to report; the next save clears the file. */
    }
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
export function event(value: unknown, path = eventPath()) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, "a", 0o600);
  try {
    appendFileSync(fd, JSON.stringify(value) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
