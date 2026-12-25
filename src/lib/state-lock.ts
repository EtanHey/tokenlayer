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
export function lockState(who: string, path: string, whatToDo: string): () => void {
  const refuse = (why: string): never => { writeErr(`${who}: ${path} is ${why}`); process.exit(1); };
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
    refuse("a link, and a save would put a file in its place. Nothing was changed. Name the file itself.");
  const lock = `${path}.lock`;
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  // Opened as flockLock opens it, this throws the real cause; after it, no lock means another process has it.
  closeSync(openSync(lock, "a+", 0o600));
  return flockLock(lock)
    ?? refuse(`in use by another process (its pid is in ${basename(lock)}). Nothing was changed. ${whatToDo}`);
}
