import { expect } from "bun:test";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Pause inside the real CLI, after writeSync has put bytes on disk but before
// the caller can continue. Keep the handshake outside the CLI's fresh output.
export function pauseAtFirstWrite(out: string, name: string) {
  const target = join(out, name), hook = out + ".preload.ts";
  const ready = out + ".ready", resume = out + ".resume";
  writeFileSync(hook, `
    import * as fs from "node:fs";
    import { spyOn } from "bun:test";
    const target = ${JSON.stringify(target)};
    const write = fs.writeSync;
    const spy = spyOn(fs, "writeSync").mockImplementation((...args) => {
      const n = write(...args);
      if (n > 0 && fs.statSync(target, {throwIfNoEntry:false})?.size > 0) {
        spy.mockRestore();
        fs.writeFileSync(${JSON.stringify(ready)}, "");
        const deadline = performance.now() + 10000;
        while (!fs.existsSync(${JSON.stringify(resume)})) {
          if (performance.now() >= deadline) throw Error("Test did not release CLI");
          Bun.sleepSync(1);
        }
      }
      return n;
    });
  `);
  return {
    args: ["--preload", hook],
    resume: () => writeFileSync(resume, ""),
    async wait(child: Bun.Subprocess, timeout: number) {
      const deadline = performance.now() + timeout;
      while (!existsSync(ready)) {
        if (child.exitCode !== null || child.signalCode || performance.now() >= deadline)
          throw Error(`CLI did not pause after the first non-empty write to ${name} within ${timeout} ms`);
        await Bun.sleep(1);
      }
      expect(child.exitCode).toBeNull();
      const bytes = statSync(target).size;
      expect(bytes).toBeGreaterThan(0);
      expect(existsSync(join(out, "manifest.json"))).toBe(false);
      return bytes;
    },
  };
}
