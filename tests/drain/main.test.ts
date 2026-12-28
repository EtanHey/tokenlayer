import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

test.each(["15s", "0", "-1", "Infinity"])("daemon refuses interval %s before polling", async interval => {
  const result = await run(200, interval);
  expect(result.code).toBe(2);
  expect(result.error).toMatch(/^tokenlayer-drain: TOKENLAYER_DRAIN_INTERVAL_MS .+$/);
});
