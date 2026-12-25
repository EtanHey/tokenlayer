import { closeSync, mkdirSync, openSync } from "node:fs";
import { basename, dirname } from "node:path";
import { writeErr } from "./egress";
import { flockLock } from "./flock";

/**
 * Hold `<path>.lock` until this process ends, or say in one line that the state file is in use and exit 1.
 * A state file is loaded, worked on and saved whole, so a second process on it drops the first one's checkpoints, and
 * both write the same `<path>.tmp`. Call this before the state is read. The kernel frees the lock when the holder dies.
 */
export function lockState(who: string, path: string, whatToDo: string): () => void {
  const lock = `${path}.lock`;
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  closeSync(openSync(lock, "a", 0o600)); // Throws the real cause; after it, no lock means another process has it.
  const release = flockLock(lock);
  if (release) return release;
  writeErr(`${who}: ${path} is in use by another process (its pid is in ${basename(lock)}). Nothing was changed. ${whatToDo}`);
  process.exit(1);
}
