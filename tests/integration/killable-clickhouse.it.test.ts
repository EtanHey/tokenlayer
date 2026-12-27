import { expect } from "bun:test";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "../support/clickhouse-gate";
import { freePorts, startKillableClickHouse } from "../support/killable-clickhouse";

type Server = Awaited<ReturnType<typeof startKillableClickHouse>>;
async function dataPath(server: Server) {
  return (await server.client.exec("SELECT path FROM system.disks WHERE name = 'default'")).trim();
}

test("initial start replaces stolen ports even if another server answers ping", async () => {
  const busy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("Ok.") });
  let attempts = 0;
  try {
    const server = await startKillableClickHouse(0, () =>
      ++attempts === 1 ? { ...freePorts(), http: busy.port! } : freePorts());
    try {
      expect(attempts).toBeGreaterThan(1);
      const initialAttempts = attempts;
      expect((await server.client.exec("SELECT 1")).trim()).toBe("1");
      await server.killAndRestart();
      expect((await server.client.exec("SELECT 1")).trim()).toBe("1");
      expect(attempts).toBe(initialAttempts);
    } finally { await server.stop(); }
  } finally { await busy.stop(true); }
}, 35_000);

test("initial start reports a persistent port collision after three attempts", async () => {
  const busy = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  let attempts = 0;
  try {
    await expect(startKillableClickHouse(0, () => {
      attempts++;
      return { ...freePorts(), tcp: busy.port };
    })).rejects.toThrow(/exit=\d+[\s\S]*Address already in use/);
    expect(attempts).toBe(3);
  } finally { busy.stop(true); }
}, 15_000);

test("restart waits for the status lock before starting ClickHouse", async () => {
  const server = await startKillableClickHouse();
  try {
    const data = await dataPath(server);
    const status = join(data, "status");
    // Keep the old process's inode intact and lock the replacement before the kill.
    renameSync(status, status + ".old");
    const holder = Bun.spawn(["python3", "-c", `
import fcntl, sys, time
with open(sys.argv[1], 'w') as f:
    fcntl.flock(f, fcntl.LOCK_EX)
    print('ready', flush=True)
    time.sleep(2)
`, status], { stdout: "pipe" });
    try {
      expect((await holder.stdout.getReader().read()).done).toBe(false);
      await server.killAndRestart();
      expect((await server.client.exec("SELECT 1")).trim()).toBe("1");
      expect(readFileSync(join(data, "../server.err.log"), "utf8")).not.toContain("Cannot lock file");
    } finally { await holder.exited; }
  } finally { await server.stop(); }
}, 40_000);

test("bad configuration reports the exit and parser error immediately", async () => {
  const server = await startKillableClickHouse();
  try {
    writeFileSync(join(await dataPath(server), "../config.xml"), "<clickhouse></broken>");
    await expect(server.killAndRestart()).rejects.toThrow(/exit=\d+[\s\S]*(SAXParseException|mismatched tag)/i);
  } finally { await server.stop(); }
}, 10_000);

test("a busy listen port gets exactly one more start", async () => {
  const server = await startKillableClickHouse();
  const busy = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  try {
    const data = await dataPath(server);
    const config = join(data, "../config.xml");
    writeFileSync(config, readFileSync(config, "utf8").replace("<clickhouse>",
      `<clickhouse><interserver_http_port>${busy.port}</interserver_http_port>`));
    await expect(server.killAndRestart()).rejects.toThrow(/exit=\d+[\s\S]*Address already in use/);
    const errors = readFileSync(join(data, "../server.err.log"), "utf8");
    expect(errors.split("\n").filter(line => line.includes("Address already in use"))).toHaveLength(2);
  } finally { busy.stop(true); await server.stop(); }
}, 15_000);
