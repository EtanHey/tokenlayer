import { expect, test } from "bun:test";
import { join } from "node:path";

// Exercise the actual property crash helper with a real killed child, while
// hiding Bun's cached status and reaper promise. The OS exit observer must win.
test("ship crash helper finishes when the owned child's Bun exit promise stalls", async () => {
  const module = join(import.meta.dir, "../support/ship-rewrites.ts");
  const child = Bun.spawn([process.execPath, "-e", `
    const spawn = Bun.spawn;
    let owned;
    let kills = 0, deadline;
    Bun.spawn = () => {
      owned = spawn([process.execPath, '-e', 'console.log("CRASH_BOUNDARY"); setInterval(() => {}, 1000)'], { stdout: 'pipe', stderr: 'pipe' });
      return { pid: owned.pid, stdout: owned.stdout, stderr: owned.stderr,
        exitCode: null, signalCode: null, exited: new Promise(() => {}),
        kill(signal) {
          if (signal !== 'SIGKILL') throw Error('wrong signal');
          if (++kills === 1) deadline = setTimeout(() => { console.error('crash helper stalled'); process.exit(86); }, 500);
          owned.kill(signal);
        } };
    };
    const { killAt } = await import(${JSON.stringify(module)});
    try {
      await killAt({ clickhouse: { config: {} } }, 'after', 1, 'synthetic-owned-directory');
      if (kills !== 2) throw Error('signal/finally cleanup missing');
      if (await owned.exited !== 137 || owned.signalCode !== 'SIGKILL') throw Error('real child was not killed');
    } finally { clearTimeout(deadline); owned?.kill('SIGKILL'); }
  `], { env: process.env, stdout: "pipe", stderr: "pipe" });
  const stderr = await new Response(child.stderr).text();
  expect({ code: await child.exited, stderr: stderr.replace(/^local clickhouse zombie leader:.*\n/gm, "") }).toEqual({ code: 0, stderr: "" });
});
