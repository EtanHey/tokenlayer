import { dlopen } from "bun:ffi";
import fs from "node:fs";
import { homedir } from "node:os";
import { writeErr } from "./egress";

// F_GETFL is 3 on Darwin and Linux. A failed query (-1) also has the append bit set.
function appends(fd: number) {
  const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    fcntl: { args: ["i32", "i32"], returns: "i32" },
  });
  try {
    const flags = libc.symbols.fcntl(fd, 3);
    return flags >= 0 && (flags & fs.constants.O_APPEND);
  } finally { libc.close(); }
}

const stat = (fd: number) => fs.fstatSync(fd, { bigint: true });
function rotate(path: string, limit: number) {
  const out = stat(1);
  if (!out.isFile() || out.size < limit || out.nlink !== 1n) return;
  const same = (s: typeof out) => s.dev === out.dev && s.ino === out.ino;
  const named = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!named || !same(named) || !appends(1) || (same(stat(2)) && !appends(2))) return;

  const tmp = path + "." + crypto.randomUUID();
  try {
    fs.copyFileSync(path, tmp, fs.constants.COPYFILE_EXCL);
    const fd = fs.openSync(tmp, "r");
    try {
      fs.fsyncSync(fd);
      if (stat(fd).size !== out.size) throw Error();
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, path + ".1");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") fs.rmSync(tmp, { force: true });
    throw e;
  }
  // No daemon JS runs during this synchronous copy. A separate writer could still
  // append between the final size check and truncate. Keep the same open inode.
  if (stat(1).size !== out.size) throw Error();
  fs.ftruncateSync(1, 0);
}

export function limitDaemonLog(name: "ship" | "drain" | "fable", limit = 20 * 1024 * 1024) {
  let next = 0;
  function check() {
    try { rotate(`${homedir()}/Library/Logs/tokenlayer/${name}.log`, limit); }
    catch {
      if (Date.now() < next) return;
      next = Date.now() + 3_600_000;
      writeErr("Log rotation failed, file intact");
    }
  }
  check();
  setInterval(check, 600_000).unref();
}
