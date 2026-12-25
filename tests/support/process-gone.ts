import { readZombieLeader } from "../../src/lib/local-clickhouse";

function missing(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    throw error;
  }
}

/** A missing process or inert zombie leader counts as gone for teardown assertions. */
export function processGone(pid: number): boolean {
  // Look again at the end: init can reap a zombie after the first look and before its state is read.
  return missing(pid) || readZombieLeader(pid).zombie || missing(pid);
}
