import { expect, spyOn, test } from "bun:test";
import { runLoop } from "../../src/steer/loop";
import { HubClient } from "../../src/steer/client";
import { tick } from "../../src/steer/steer";

for (const method of ["GET", "PATCH"]) test(`backs off repeated ${method} 503s, honours Retry-After and recovers`, async () => {
  let count = 0;
  const server = Bun.serve({ port: 0, fetch(req) {
    if (req.method === method && count++ < 3) return new Response("busy", { status: 503, headers: { "Retry-After": "10" } });
    return Response.json({ files: method === "PATCH" ? [{ id: "a", provider: "claude", account_type: "oauth", priority: 0 }] : [] });
  } });
  let now = 0;
  const starts: number[] = [];
  const waits: number[] = [];
  const client = new HubClient(server.url.toString(), "synthetic-key");
  try {
    await runLoop({
      intervalMs: 1000, now: () => now, random: () => 0,
      stopping: () => starts.length >= 5, sleep: async ms => { waits.push(ms); now += ms; },
      execute: async () => { starts.push(now); return tick(client, { now, log: () => {} }); },
      log: () => {},
    });
    expect(starts.slice(0, 4)).toEqual(method === "GET" ? [0, 10000, 20000, 30000] : [0, 1000, 2000, 3000]);
    if (method === "PATCH") expect(count).toBe(0);
    expect(waits.at(-1)).toBe(1000);
  } finally { server.stop(true); }
});

test("slow failed ticks retain a full delay and exponential growth is capped", async () => {
  let now = 0;
  const waits: number[] = [];
  await runLoop({
    intervalMs: 1000, now: () => now, random: () => 0,
    stopping: () => waits.length === 12,
    sleep: async ms => { waits.push(ms); now += ms; },
    execute: async () => { now += 1300; throw new Error("503"); }, log: () => {},
  });
  expect(waits.slice(0, 3)).toEqual([2000, 4000, 8000]);
  expect(waits.at(-1)).toBe(300000);
});

for (const method of ["GET", "PATCH"]) test(`${method} errors redact echoed credentials before truncation`, async () => {
  const key = "synthetic!management$key";
  const server = Bun.serve({ port: 0, fetch() {
    return Response.json({ error: `${"x".repeat(10)} ${key} Authorization: Basic abcdef Bearer opaque-secret` }, { status: 503 });
  } });
  try {
    const client = new HubClient(server.url.toString(), key);
    const error = await (method === "GET" ? client.list() : client.setPriority("a", 50)).catch(e => String(e));
    expect(error).not.toContain(key);
    expect(error).not.toContain("synthetic!");
    expect(error).not.toContain("abcdef");
    expect(error).not.toContain("opaque-secret");
    expect(error).toContain(method === "GET" ? "503" : "read-only");
  } finally { server.stop(true); }
});

test("jitter is applied, recovery resets growth, and Retry-After is capped", async () => {
  const { HubError } = await import("../../src/steer/client");
  const waits: number[] = [];
  let calls = 0;
  await runLoop({
    intervalMs: 1000, random: () => 0.5, now: () => 0,
    stopping: () => waits.length === 5,
    sleep: async ms => { waits.push(ms); },
    execute: async () => {
      calls++;
      if (calls === 3) return { credentials: 0, changes: 0, errors: 0 };
      if (calls === 5) throw new HubError("503", 999999999);
      throw new Error("503");
    }, log: () => {},
  });
  expect(waits).toEqual([2250, 4500, 1000, 2250, 300000]);
});

test("Retry-After accepts HTTP dates, clamps seconds, and ignores garbage", async () => {
  const { HubError } = await import("../../src/steer/client");
  // HTTP dates drop the .999 at issuance. Setup can cost another 1,101 ms before the client reads it.
  const issued = Math.floor(Date.now() / 1000) * 1000 + 999;
  let header = new Date(issued + 60_000).toUTCString();
  const server = Bun.serve({ port: 0, fetch: () => new Response("", { status: 503, headers: { "Retry-After": header } }) });
  const clock = spyOn(Date, "now");
  try {
    for (const [value, setupMs, expectedMs] of [
      [header, 0, 59_001],
      [header, 1_101, 57_900],
      ["999999999", 0, 300_000],
      ["garbage", 0, 0],
    ] as const) {
      header = value;
      clock.mockReturnValue(issued + setupMs);
      const error = await new HubClient(server.url.toString(), "synthetic-key").list().catch(e => e);
      expect(error).toBeInstanceOf(HubError);
      expect(error.retryAfterMs).toBe(expectedMs);
    }
  } finally {
    clock.mockRestore();
    server.stop(true);
  }
});
