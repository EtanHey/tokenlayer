import { test, expect, spyOn } from "bun:test";
import type { ClickHouse } from "../../src/lib/clickhouse";
import { clickhouseBinary, drainPrewarmedLocalClickHouse, prewarmLocalClickHouse, startLocalClickHouse } from "../../src/lib/local-clickhouse";

// The helper tries a server that exits up to three times and gives each start 30 s. This is above that worst case, so the
// helper always answers first, with its error and the server's log. A bare test timeout says neither, and Bun then also
// kills the pre-warmed servers of the next files. With the former limit of 30 s, the test with three failed
// starts once passed on CI after 26.9 s and once ran out of time.
const START_LIMIT_MS = 100_000;

test.skipIf(!clickhouseBinary())("a pre-warmed server that no longer answers is replaced, although its process still looks alive", async () => {
  const spawned = spyOn(Bun, "spawn");
  const depth = prewarmLocalClickHouse(1);
  const allReady = Promise.withResolvers<void>();
  const ready = new Set<string>();
  const prepare = async (client: ClickHouse) => { if (ready.add(client.config.url).size === 3) allReady.resolve(); };
  try {
    // Two cold starts; the second ask also starts the spare. The spare is the one that no ask returned. All three run at
    // the same time, so here their ports differ; an earlier try can have had the same port, so take the latest start on it.
    const asked = [await startLocalClickHouse({ prepare }), await startLocalClickHouse({ prepare })];
    await allReady.promise;
    const [spareUrl] = [...ready].filter(url => !asked.some(ch => ch.client.config.url === url));
    const at = spawned.mock.calls.map(([argv]) => Array.isArray(argv) && argv.includes(`--http_port=${new URL(spareUrl!).port}`)).lastIndexOf(true);
    await Promise.all(asked.map(ch => ch.stop()));
    const spare = spawned.mock.results[at]!.value as ReturnType<typeof Bun.spawn>;
    // What Bun reports until it sees the end of a killed child. That lasts for a moment only, so hold it.
    for (const field of ["exitCode", "signalCode"]) Object.defineProperty(spare, field, { get: () => null });
    spare.kill("SIGKILL");
    await spare.exited;
    // The spare is gone for sure, so an answer can only come from another server, whatever its port.
    const ch = await startLocalClickHouse({ prepare });
    try { expect(await ch.client.queryJSON("SELECT 1 AS ok")).toEqual([{ ok: 1 }]); }
    finally { await ch.stop(); }
  } finally {
    spawned.mockRestore();
    prewarmLocalClickHouse(depth);
    await drainPrewarmedLocalClickHouse();
  }
}, START_LIMIT_MS);
