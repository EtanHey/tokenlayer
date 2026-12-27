import { test, expect, spyOn } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { isOwnedServerDirectory } from "../support/local-clickhouse-path";
import type { ClickHouse } from "../../src/lib/clickhouse";
import { clickhouseBinary, drainPrewarmedLocalClickHouse, prewarmLocalClickHouse, startLocalClickHouse } from "../../src/lib/local-clickhouse";

// The helper tries a server that exits up to three times and gives each start 30 s. This is above that worst case, so the
// helper always answers first, with its error and the server's log. A bare test timeout says neither, and Bun then also
// kills the pre-warmed servers of the next files. With the former limit of 30 s, the test with three failed
// starts once passed on CI after 26.9 s and once ran out of time.
const START_LIMIT_MS = 100_000;

test.skipIf(!clickhouseBinary())("S-7 production local ClickHouse helper serves a real isolated request", async () => {
  const local=await startLocalClickHouse();
  try {expect(await local.client.exec("SELECT 1")).toBe("1\n");}
  finally {await local.stop();}
}, START_LIMIT_MS);

function socket() {
  return Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(socket) {
    socket.end("HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nOk.");
  } } });
}

test.skipIf(!clickhouseBinary())("local ClickHouse starts concurrent servers on distinct ports", async () => {
  const results = await Promise.allSettled([false, true, false].map(queryLog => startLocalClickHouse({ queryLog })));
  const servers = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
  try {
    for (const result of results) if (result.status === "rejected") throw result.reason;
    expect(new Set(servers.map(ch => ch.client.config.url)).size).toBe(3);
    expect(await Promise.all(servers.map(ch => ch.client.queryJSON("SELECT 1 AS ok"))))
      .toEqual([[{ ok: 1 }], [{ ok: 1 }], [{ ok: 1 }]]);
  } finally { await Promise.all(servers.map(ch => ch.stop())); }
}, START_LIMIT_MS);

for (const queryLog of [false, true]) for (const listener of ["http", "tcp"]) test.skipIf(!clickhouseBinary())(`local ClickHouse retries an occupied ${listener} port (queryLog=${queryLog})`, async () => {
  const busy = socket();
  let attempts = 0;
  let ownHttp: number;
  const history: Array<() => string> = [];
  const spawn = Bun.spawn;
  const observed = spyOn(Bun, "spawn").mockImplementation(((argv: string[], options: Parameters<typeof spawn>[1]) => {
    const proc = spawn(argv, options);
    if (argv.includes(`--http_port=${ownHttp}`)) {
      const attempt = attempts;
      const log = argv.find(arg => arg.startsWith("--logger.log="))?.slice("--logger.log=".length);
      const describe = (code: number | null) => {
        let ready = "unknown";
        try { if (log) ready = String(readFileSync(log, "utf8").includes("Application: Ready for connections.")); } catch {}
        return `attempt ${attempt} exit=${proc.signalCode ?? code ?? "pending"} ready=${ready}`;
      };
      // Cache before retry cleanup. On timeout the exit callback can lag behind the failure.
      let snapshot: string | undefined;
      void proc.exited.then(code => { snapshot = describe(code); });
      history.push(() => snapshot ?? describe(proc.exitCode));
    }
    return proc;
  }) as typeof spawn);
  try {
    const ch = await startLocalClickHouse({ queryLog }, () => {
      const http = socket();
      const tcp = socket();
      try {
        attempts++;
        ownHttp = attempts === 1 && listener === "http" ? busy.port : http.port;
        return {
          http: ownHttp,
          tcp: attempts === 1 && listener === "tcp" ? busy.port : tcp.port,
        };
      } finally { http.stop(true); tcp.stop(true); }
    });
    try {
      expect(attempts).toBeGreaterThanOrEqual(2); // three if the second try exits early by chance
      expect(await ch.client.queryJSON("SELECT 1 AS ok")).toEqual([{ ok: 1 }]);
    } finally { await ch.stop(); }
  } catch (error) {
    throw new Error(`Occupied ${listener} port: ${history.map(describe => describe()).join("; ")}\n${error}`, { cause: error });
  } finally { observed.mockRestore(); busy.stop(true); }
}, START_LIMIT_MS);

// A signal leaves `exitCode` null, so that alone does not show that a starting server is gone.
test.skipIf(!clickhouseBinary())("local ClickHouse starts again at once when a signal ends a starting server", async () => {
  const spawn = Bun.spawn;
  const own: number[] = []; // the http ports of this test's servers; pre-warmed ones may start meanwhile
  let killed = false; // only once: the retry can get the same port again
  const spawned = spyOn(Bun, "spawn").mockImplementation(((argv: string[], options: Parameters<typeof spawn>[1]) => {
    const proc = spawn(argv, options);
    if (!killed && argv.includes(`--http_port=${own[0]}`)) { killed = true; proc.kill("SIGKILL"); }
    return proc;
  }) as typeof spawn);
  try {
    const ch = await startLocalClickHouse({}, () => {
      const http = socket(), tcp = socket();
      try { own.push(http.port); return { http: http.port, tcp: tcp.port }; } finally { http.stop(true); tcp.stop(true); }
    });
    try {
      expect(own.length).toBeGreaterThanOrEqual(2); // three if the second try exits early by chance
      expect(await ch.client.queryJSON("SELECT 1 AS ok")).toEqual([{ ok: 1 }]);
    } finally { await ch.stop(); }
  } finally { spawned.mockRestore(); }
}, START_LIMIT_MS);

test.skipIf(!clickhouseBinary())("a pre-warmed server that no longer answers is replaced, although its process still looks alive", async () => {
  const spawned = spyOn(Bun, "spawn");
  const depth = prewarmLocalClickHouse(1);
  const allReady = Promise.withResolvers<void>();
  // Preparation can fail before the cold asks finish and we reach the await below.
  void allReady.promise.catch(() => {});
  const paths = new Map<ClickHouse, string>();
  const dataPath = async (client: ClickHouse) =>
    (await client.exec("SELECT path FROM system.disks WHERE name = 'default'")).trim();
  const prepare = async (client: ClickHouse) => {
    try {
      paths.set(client, await dataPath(client));
      if (paths.size === 3) allReady.resolve();
    } catch (error) { allReady.reject(error); throw error; }
  };
  const asked: Awaited<ReturnType<typeof startLocalClickHouse>>[] = [];
  try {
    asked.push(await startLocalClickHouse({ prepare }));
    asked.push(await startLocalClickHouse({ prepare }));
    await allReady.promise;
    expect(new Set([...paths.keys()].map(client => client.config.url)).size).toBe(3);
    // A later failed bind can have the same port. Only the winner serves this data directory.
    const spareEntry = [...paths].find(([client]) => !asked.some(ch => ch.client === client));
    if (!spareEntry) throw Error("no spare prepared");
    const [client, path] = spareEntry;
    const at = spawned.mock.calls.findIndex(([argv]) => Array.isArray(argv) && argv.includes(`--path=${path}`));
    expect(at).toBeGreaterThanOrEqual(0);
    const spare = spawned.mock.results[at]!.value as ReturnType<typeof Bun.spawn>;
    await Promise.all(asked.splice(0).map(ch => ch.stop()));
    expect(spare.exitCode).toBeNull();
    expect(spare.signalCode).toBeNull();
    expect(await dataPath(client)).toBe(path);
    // What Bun reports until it sees the end of a killed child. That lasts for a moment only, so hold it.
    for (const field of ["exitCode", "signalCode"]) Object.defineProperty(spare, field, { get: () => null });
    spare.kill("SIGKILL");
    await spare.exited;
    const ch = await startLocalClickHouse({ prepare });
    try {
      expect(ch.client).not.toBe(client);
      expect(await dataPath(ch.client)).not.toBe(path);
      expect(await ch.client.queryJSON("SELECT 1 AS ok")).toEqual([{ ok: 1 }]);
    } finally { await ch.stop(); }
  } finally {
    try { await Promise.all(asked.map(ch => ch.stop())); }
    finally {
      spawned.mockRestore();
      prewarmLocalClickHouse(depth);
      await drainPrewarmedLocalClickHouse();
    }
  }
}, START_LIMIT_MS);

test.skipIf(!clickhouseBinary())("local ClickHouse stops after three exits and includes the final error log tail", async () => {
  const root = resolve(import.meta.dir, "../..", ".local");
  const before = new Set(existsSync(root) ? readdirSync(root) : []);
  let dir: string | undefined;
  const busy = socket();
  let attempts = 0;
  try {
    const error: unknown = await startLocalClickHouse({}, () => {
      const http = socket();
      http.stop(true);
      attempts++;
      return { http: http.port, tcp: busy.port };
    }).catch(error => error);
    const firstLine = error instanceof Error ? error.message.split("\n", 1)[0] : "";
    const logDir = firstLine.match(/ \(logs in (.+)\)$/)?.[1];
    if (logDir && isOwnedServerDirectory(root, logDir, before)) dir = logDir;
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error("expected startup failure");
    expect(attempts, error.message).toBe(3);
    expect(dir).toBeDefined();
    const tail = readFileSync(`${dir}/server.err.log`, "utf8").trimEnd().split("\n").slice(-20).join("\n");
    expect(tail).not.toBe("");
    expect(error.message).toContain(tail);
    expect(error.message).toContain("Address already in use");
  } finally {
    busy.stop(true);
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      expect(existsSync(dir)).toBe(false);
    }
  }
}, START_LIMIT_MS);
