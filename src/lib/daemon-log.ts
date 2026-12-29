import { dlopen } from "bun:ffi";
import { closeSync, constants, copyFileSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, renameSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { writeErr } from "./egress";

// F_GETFL is 3 on Darwin and Linux. A failed query (-1) also has the append bit set.
function appends(fd: number) {
  const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    fcntl: { args: ["i32", "i32"], returns: "i32" },
  });
  try {
    const flags = libc.symbols.fcntl(fd, 3);
    return flags >= 0 && (flags & constants.O_APPEND) !== 0;
  } finally { libc.close(); }
}

function rotate(path: string, limit: number) {
  const out = fstatSync(1, { bigint: true });
  if (!out.isFile() || out.size < limit || out.nlink !== 1n) return;
  const same = (file: typeof out) => file.dev === out.dev && file.ino === out.ino;
  const named = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!named || !same(named) || !appends(1) || (same(fstatSync(2, { bigint: true })) && !appends(2))) return;

  const temp = path + "." + crypto.randomUUID();
  copyFileSync(path, temp, constants.COPYFILE_EXCL);
  try {
    const fd = openSync(temp, "r");
    try {
      fsyncSync(fd);
      if (fstatSync(fd, { bigint: true }).size !== out.size) throw Error();
    } finally { closeSync(fd); }
    renameSync(temp, path + ".1");
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
  // No daemon JS runs during this synchronous copy. A separate writer could still
  // append between the final size check and truncate. Keep the same open inode.
  if (fstatSync(1, { bigint: true }).size !== out.size) throw Error();
  ftruncateSync(1, 0);
}

export function limitDaemonLog(name: "ship" | "drain" | "fable", limit = 20 * 1024 * 1024) {
  const path = `${homedir()}/Library/Logs/tokenlayer/${name}.log`;
  let warnAfter = 0;
  function check() {
    try { rotate(path, limit); }
    catch {
      if (Date.now() < warnAfter) return;
      warnAfter = Date.now() + 60 * 60_000;
      writeErr(`${name}: could not rotate log, kept the live file intact`);
    }
  }
  check();
  setInterval(check, 10 * 60_000).unref();
}
