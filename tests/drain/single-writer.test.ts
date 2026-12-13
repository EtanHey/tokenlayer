import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "drain-lock-"));
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let pops = 0;
  const queue = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch() {
      if (++pops === 1) {
        first.resolve();
        await resume.promise;
      } else second.resolve();
      return Response.json([]);
    },
  });
  const children: Bun.Subprocess[] = [];
  function start(...args: string[]) {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/drain/main.ts"), ...args], {
      env: {
        PATH: process.env.PATH, TOKENLAYER_ENV_FILES: "/dev/null", TOKENLAYER_STATE_DIR: dir,
        CLIPROXY_MGMT_KEY: "synthetic", TOKENLAYER_HUB_URL: queue.url.href, CLICKHOUSE_URL: queue.url.href,
      },
      stdout: "ignore", stderr: "pipe",
    });
    children.push(child);
    return child;
  }
  cleanup = async () => {
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    resume.resolve();
    await Promise.all(children.map(child => child.exited));
    await queue.stop(true);
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, start, first: first.promise, second: second.promise, resume, get pops() { return pops; } };
}

let cleanup: () => Promise<void>;
afterEach(() => cleanup());

test("polling drain and --once race: only one pops while the other exits immediately", async () => {
  const q = fixture();
  const children = [q.start(), q.start("--once")];
  await q.first;
  // Keep the winner in its first request until the contender exits or makes a second pop.
  const loser = await Promise.race([q.second, ...children.map(async child => {
    await child.exited;
    return child;
  })]);
  expect(q.pops).toBe(1);
  if (!loser) throw new Error("both drains popped");
  expect(loser.exitCode).toBe(1);
  expect(await new Response(loser.stderr).text()).toContain("cannot lock spool");
});

test("a killed writer leaves its PID behind but the next --once can pop", async () => {
  const q = fixture();
  const holder = q.start();
  await q.first;
  holder.kill("SIGKILL");
  await holder.exited;
  q.resume.resolve();
  expect(JSON.parse(readFileSync(join(q.dir, "drain.lock"), "utf8")).pid).toBe(holder.pid);
  expect(await q.start("--once").exited).toBe(0);
  expect(q.pops).toBe(2);
});
