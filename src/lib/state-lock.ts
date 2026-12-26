import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { basename, dirname } from "node:path";
import { writeErr } from "./egress";
import { flockLock } from "./flock";

/**
 * Hold `<path>.lock` until this process ends, or say in one line that the state file is in use and exit 1.
 * A state file is loaded, worked on and saved whole, so a second process on it drops the first one's checkpoints, and
 * both write the same `<path>.tmp`. Call this before the state is read. The kernel frees the lock when the holder dies.
 * A link is refused: it is a second name with a lock of its own, and the first save puts a plain file in its place.
 */
export function lockState(who: string, path: string, whatToDo: string, sidecars: string[] = []): () => void {
  const refuse = (why: string): never => { writeErr(`${who}: ${path} is ${why}`); process.exit(1); };
  for (const file of [path, ...sidecars]) {
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (file === path && entry?.isSymbolicLink())
      refuse("a link, and a save would put a file in its place. Nothing was changed. Name the file itself.");
    if (entry && file !== path) {
      if (!entry.isFile() || entry.nlink !== 1) refuse(`paired with ${file}, which must be a regular file with one link.`);
      if (entry.mode & 0o077) refuse(`paired with ${file}, which grants group or other access. Run chmod 600 "${file}".`);
    }
  }
  const lock = `${path}.lock`;
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  // Opened as flockLock opens it, this throws the real cause; after it, no lock means another process has it.
  closeSync(openSync(lock, "a+", 0o600));
  return flockLock(lock)
    ?? refuse(`in use by another process (its pid is in ${basename(lock)}). Nothing was changed. ${whatToDo}`);
}

export function lockShipState(who: string, path: string, whatToDo: string) {
  if (/\.generations(?:\.log)?$/.test(path)) throw Error("name the progress file, not a generation sidecar");
  return lockState(who, path, whatToDo, [path + ".generations", path + ".generations.log"]);
}
