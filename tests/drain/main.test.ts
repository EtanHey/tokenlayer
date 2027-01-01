import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Spool } from "../../src/drain/spool";

test.each([
  ["SIGTERM", "insert", "daemon"],
  ["SIGTERM", "poll", "daemon"],
  ["SIGINT", "insert", "daemon"],
  ["SIGINT", "insert", "--once"],
  ["SIGINT", "poll", "--once"],
] as const)("%s during %s in %s finishes pending work without another pop", async (signal, phase, mode) => {
  const dir = mkdtempSync(join(tmpdir(), "drain-stop-"));
  const spool = new Spool(dir);
  if (phase === "insert") spool.append([{ id: 1 }]);
  let polls = 0, stored = 0;
  const page = Array.from({ length: 1000 }, () => ({ timestamp: new Date(0).toISOString() }));
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const poll = req.method === "GET";
      if (poll) polls++;
      else stored += (await req.text()).trim().split("\n").length;
      if (polls + stored === 1) {
        child.kill(signal);
        await Bun.sleep(100);
      }
      return poll ? Response.json(polls === 1 ? page : []) : new Response("");
    },
  });
  const args = mode === "--once" ? [mode] : [];
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/drain/main.ts"), ...args], {
    env: {
      PATH: process.env.PATH, TOKENLAYER_ENV_FILES: "/dev/null", TOKENLAYER_STATE_DIR: dir,
      CLIPROXY_MGMT_KEY: "synthetic", TOKENLAYER_HUB_URL: server.url.href, CLICKHOUSE_URL: server.url.href,
    },
    stdout: "pipe", stderr: "pipe", timeout: 20_000, killSignal: "SIGKILL",
  });
  try {
    const code = await child.exited;
    expect(polls).toBe(phase === "insert" ? 0 : 1);
    expect(stored + spool.batches().flatMap(b => b.rows).length).toBe(phase === "insert" ? 1 : page.length);
    const summary = phase === "insert" ? "drained=0 inserted=1 spooled=0" : "drained=1000 inserted=0 spooled=1000";
    expect(await new Response(child.stdout).text()).toContain(`${summary} rejected=0`);
    const missed = mode === "--once" && phase === "insert";
    expect(code).toBe(missed ? 1 : 0);
    expect(await new Response(child.stderr).text()).toBe(missed ? "tokenlayer-drain: stopped before polling the usage queue\n" : "");
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

async function run(status: number, interval?: string) {
  const dir = mkdtempSync(join(tmpdir(), "drain-cli-"));
  let requests = 0;
  const repeated = Promise.withResolvers<void>();
  const queue = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      if (++requests === 2) repeated.resolve();
      return Response.json([], { status });
    },
  });
  const args = interval === undefined ? ["--once"] : [];
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/drain/main.ts"), ...args], {
    env: {
      PATH: process.env.PATH, TOKENLAYER_ENV_FILES: "/dev/null", TOKENLAYER_STATE_DIR: dir,
      CLIPROXY_MGMT_KEY: "synthetic", TOKENLAYER_HUB_URL: queue.url.href, CLICKHOUSE_URL: queue.url.href,
      TOKENLAYER_DRAIN_INTERVAL_MS: interval,
    },
    stdout: "ignore", stderr: "pipe",
  });
  try {
    await Promise.race([child.exited, repeated.promise, Bun.sleep(2000)]);
    expect(requests).toBe(interval === undefined ? 1 : 0);
    expect(child.exitCode).not.toBeNull();
    return { code: child.exitCode, error: (await new Response(child.stderr).text()).trim() };
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    await queue.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("--once reports a failed queue request to its caller", async () => {
  const result = await run(503);
  expect(result.error).toContain("HTTP 503");
  expect(result.code).toBe(1);
});

test("--once succeeds on an empty queue", async () => {
  expect(await run(200)).toEqual({ code: 0, error: "" });
});

test.each(["", "15s", "0", "-1", "Infinity"])("daemon refuses interval %s before polling", async interval => {
  const result = await run(200, interval);
  expect(result.code).toBe(2);
  expect(result.error).toMatch(/^tokenlayer-drain: TOKENLAYER_DRAIN_INTERVAL_MS .+$/);
});
