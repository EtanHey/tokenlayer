import type { Deps } from "./run";
import { cutThreads, outcome, stoppedThreads } from "./threads";

type Reads = Pick<Deps, "threads" | "cuts" | "outcome">;
type Request = { [K in keyof Reads]: { kind: K; args: Parameters<Reads[K]> } }[keyof Reads];

if (import.meta.main) {
  const path = process.argv[2]!;
  process.on("message", (q: Request) => {
    try {
      // Each call closes its read-only connection before replying, even between sends.
      const result = q.kind === "threads" ? stoppedThreads(path, ...q.args)
        : q.kind === "cuts" ? cutThreads(path, ...q.args) : outcome(path, ...q.args);
      process.send!(result);
    } catch { process.send!(null); }
  });
}

export const READ_MS = 20_000;
// One child per pass. Only the time spent awaiting SQLite (including startup and IPC)
// counts against the budget. The pass asks one question at a time.
export function reader(path: string, budget = READ_MS): Reads & AsyncDisposable {
  let reply: ((value: unknown) => void) | undefined;
  const start = () => Bun.spawn([process.execPath, import.meta.path, path], {
    stdin: "ignore", stdout: "ignore", stderr: "ignore",
    ipc(value) { reply?.(value); },
    onExit() { reply?.(null); },
  });
  let child: ReturnType<typeof start> | undefined;
  async function close() {
    if (!child) return;
    child.kill("SIGKILL");
    await child.exited;
    child = undefined;
  }
  async function ask<T>(request: Request): Promise<T> {
    if (budget <= 0) throw Error("T3 state too slow");
    const began = performance.now();
    const timeout = setTimeout(() => {
      budget = 0;
      reply?.(null); // Wake the parent to kill and reap the reader in finally.
    }, budget);
    try {
      child ??= start();
      const value = await new Promise<unknown>(resolve => {
        reply = resolve;
        child!.send(request);
      });
      if (value == null) throw Error("T3 state unreadable");
      return value as T;
    } finally {
      clearTimeout(timeout);
      reply = undefined;
      budget -= performance.now() - began;
      if (budget <= 0) {
        await close();
        throw Error("T3 state too slow");
      }
    }
  }
  return {
    threads: (...args) => ask({ kind: "threads", args }),
    cuts: (...args) => ask({ kind: "cuts", args }),
    outcome: (...args) => ask({ kind: "outcome", args }),
    [Symbol.asyncDispose]: close,
  };
}
