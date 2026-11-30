import { readZombieLeader } from "../../src/lib/local-clickhouse";

/** A missing process or inert zombie leader counts as gone for teardown assertions. */
export function processGone(pid: number): boolean {
  try { process.kill(pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    throw error;
  }
  return readZombieLeader(pid).zombie;
}
