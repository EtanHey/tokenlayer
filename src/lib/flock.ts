import { closeSync, constants, ftruncateSync, openSync, writeSync } from "node:fs";
import { dlopen, FFIType } from "bun:ffi";

/** Takes the run lock at `path`; returns its release function, or undefined when another run holds it. */
export type Lock = (path: string) => (() => void) | undefined;

const LOCK_SH = 1, LOCK_EX = 2, LOCK_NB = 4, LOCK_UN = 8;
let libc: { flock: (fd: number, op: number) => number } | undefined;
function flock(fd: number, op: number): number {
  libc ??= dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } }).symbols as unknown as typeof libc;
  return libc!.flock(fd, op);
}

/** Probe an existing writer lock without creating the file or replacing its holder note. */
export function flockHeld(path: string): boolean {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); }
  catch { return false; }
  try { return flock(fd, LOCK_SH | LOCK_NB) !== 0; }
  finally { closeSync(fd); }
}

/**
 * A kernel flock: acquisition is atomic, the kernel drops it when the holder dies (so there is no stale lock to
 * reclaim and PID reuse cannot fake a holder), and only the holder can release it. The file is never deleted.
 */
export const flockLock: Lock = path => {
  let fd: number; try { fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600); } catch { return undefined; }
  if (flock(fd, LOCK_EX | LOCK_NB) !== 0) { closeSync(fd); return undefined; }
  try { ftruncateSync(fd, 0); writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + "\n", 0); } catch { /* holder note only */ }
  held.add(path);
  return () => { held.delete(path); flock(fd, LOCK_UN); closeSync(fd); };
};

const held = new Set<string>();

/** Check for a live acquisition by this process. The PID note can outlive its owner. */
export function ownsLock(path: string): boolean {
  return held.has(path);
}
