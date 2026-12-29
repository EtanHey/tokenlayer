import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv } from "../support/child-process";
import { applySchema } from "../../src/lib/schema";
import { clickhouseBinary, startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { LiveMoment } from "../../ratchet/live-moment";
import { LIVE_QUERY_SQL } from "../../ratchet/live-sql";
// @ts-expect-error untyped ratchet judge
import { evaluate } from "../../ratchet/table.mjs";

const rows = JSON.parse(readFileSync(join(import.meta.dir, "../../ratchet/rows.json"), "utf8")).rows as { id: string; command: string }[];
const row = (id: string) => rows.find((r) => r.id === id)!;

/** One session_events row: event `tsAgo` seconds before now (or 1970), first ingested `ingestAgo` seconds before now. */
type Event = { machine: string; path: string; offset: number; hash?: string; generation?: string; tsAgo: number | "1970"; ingestAgo: number };
/** Absolute times, as a shipper writes them: a replayed line carries exactly the ts of the original. */
let base = Date.now();
const at = (secondsAgo: number) => `toDateTime64('${new Date(base - secondsAgo * 1000).toISOString().replace("T", " ").replace("Z", "")}', 3, 'UTC')`;
const value = (e: Event) => `('${e.machine}', 'claude', '${e.path}', '${e.path}', '${e.generation ?? "g1"}', ${e.offset}, '${e.hash ?? `${e.path}-${e.offset}`}', `
  + `${e.tsAgo === "1970" ? "toDateTime64(0, 3, 'UTC')" : at(e.tsAgo)}, ${at(e.ingestAgo)})`;
const range = (n: number, f: (i: number) => Event) => Array.from({ length: n }, (_, i) => f(i));

describe.skipIf(!clickhouseBinary())("live rows shipper_live_lag_s and ch_live_query_p95_ms → real local ClickHouse", () => {
  let ch: LocalClickHouse;
  let home: string;
  beforeAll(async () => {
    ch = await startLocalClickHouse({ prepare: applySchema });
    home = mkdtempSync(join(tmpdir(), "live-rows-"));
  }, 40000);
  afterAll(async () => {
    await ch?.stop();
    rmSync(home, { recursive: true, force: true });
  });
  const reset = async (events: Event[]) => {
    await ch.client.exec("TRUNCATE TABLE tokenlayer.session_events");
    await ch.client.exec("TRUNCATE TABLE tokenlayer.session_first_ingest");
    base = Date.now();
    if (events.length) await ch.client.exec(`INSERT INTO tokenlayer.session_events (machine, harness, path, session_id, generation, byte_offset, content_hash, ts, ingested_at) VALUES ${events.map(value).join(", ")}`);
  };
  /** The row's own command against the local server; HOME is empty so no real credentials are read. */
  const measure = (id: string) => {
    const line = lastLine(id);
    expect(line).toMatch(/^\d+(?:\.\d+)?$/);
    return Number(line);
  };
  const lastLine = (id: string) => {
    const run = Bun.spawnSync(["bash", "-c", row(id).command], {
      timeout: 20_000,
      cwd: join(import.meta.dir, "../.."),
      env: childEnv({ HOME: home, CLICKHOUSE_URL: ch.client.config.url, CLICKHOUSE_USER: "default", CLICKHOUSE_PASSWORD: "", CLICKHOUSE_DB: "tokenlayer" }),
    });
    expect({ exit: run.exitCode, stderr: run.stderr.toString().slice(-500) }).toEqual({ exit: 0, stderr: "" });
    return run.stdout.toString().trim().split("\n").pop()!;
  };
  const live = (machine: string, n: number, lag: number) => range(n, (i) => ({ machine, path: `${machine}-live`, offset: i, tsAgo: 30 * 60 - i * 30, ingestAgo: 30 * 60 - i * 30 - lag }));

  test("live shippers read green although 1970 rows, history replays and a generation replay landed just now", async () => {
    await reset([
      ...live("m1", 40, 5),
      ...live("m4", 40, 8),
      ...range(30, (i) => ({ machine: "m4", path: "antigravity-import", offset: i, tsAgo: "1970", ingestAgo: 60 })),
      ...range(30, (i) => ({ machine: "m4", path: "history-replay", offset: i, tsAgo: 20 * 86400 + i, ingestAgo: 30 })),
      // A rewritten file re-ships its live events under a new generation: same ts and content, ingested much later.
      ...range(20, (i) => ({ machine: "m1", path: "m1-live", offset: i, hash: `m1-live-${i}`, generation: "g2", tsAgo: 30 * 60 - i * 30, ingestAgo: 10 })),
    ]);
    const lag = measure("shipper_live_lag_s");
    expect(lag).toBeGreaterThanOrEqual(5);
    expect(lag).toBeLessThanOrEqual(8.5);
    expect(evaluate(row("shipper_live_lag_s"), lag)).toBe(true);
  });

  test("same-key replay stays green after replacement and first-ingest aggregate merges", async () => {
    const events = live("m1", 40, 5);
    await reset(events);
    await ch.client.exec(`INSERT INTO tokenlayer.session_events (machine, harness, path, session_id, generation, byte_offset, content_hash, ts, ingested_at) VALUES ${events.map(e => value({ ...e, ingestAgo: 1 })).join(", ")}`);
    await ch.client.exec("OPTIMIZE TABLE tokenlayer.session_events FINAL");
    await ch.client.exec("OPTIMIZE TABLE tokenlayer.session_first_ingest FINAL");
    expect(Number((await ch.client.exec("SELECT count() FROM tokenlayer.session_events FINAL")).trim())).toBe(40);
    const lag = measure("shipper_live_lag_s");
    expect(lag).toBe(5);
    expect(evaluate(row("shipper_live_lag_s"), lag)).toBe(true);
  });

  test("a shipper that stopped for 20 min and then caught up trips the row, even when the other machine ships far more", async () => {
    await reset([
      ...live("m1", 400, 5).map((e, i) => ({ ...e, path: `m1-busy-${i % 7}` })),
      // m4's shipper stopped 20 min ago and restarted 30 s ago: its backlog landed in one go.
      ...range(30, (i) => ({ machine: "m4", path: "m4-live", offset: i, tsAgo: 20 * 60 - i * 30, ingestAgo: 30 })),
    ]);
    const lag = measure("shipper_live_lag_s");
    expect(lag).toBeGreaterThan(60);
    expect(evaluate(row("shipper_live_lag_s"), lag)).toBe(false);
  });

  test("no live events in the window reads 0 (nothing is waiting), not MISSING", async () => {
    await reset(range(5, (i) => ({ machine: "m4", path: "antigravity-import", offset: i, tsAgo: "1970", ingestAgo: 5 })));
    expect(lastLine("shipper_live_lag_s")).toBe("0");
  }, 30_000);

  test("a lone event one second ahead of the M1's clock is on time: 0, not MISSING", async () => {
    await reset([{ machine: "m4", path: "m4-live", offset: 0, tsAgo: 10, ingestAgo: 11 }]);
    expect(lastLine("shipper_live_lag_s")).toBe("0");
  });

  test("a clock that runs ahead hides no real lag, on its own machine or on another", async () => {
    const ahead = (machine: string) => range(40, (i) => ({ machine, path: `${machine}-ahead`, offset: i, tsAgo: 60 + i, ingestAgo: 61 + i }));
    const late = range(5, (i) => ({ machine: "m4", path: "m4-late", offset: i, tsAgo: 20 * 60 + i, ingestAgo: 30 }));
    for (const machine of ["m1", "m4"]) {
      await reset([...ahead(machine), ...late]);
      const lag = measure("shipper_live_lag_s");
      expect(lag).toBeGreaterThan(19 * 60);
      expect(evaluate(row("shipper_live_lag_s"), lag)).toBe(false);
    }
  });

  test("events that were days ahead when they landed never dilute a real lag once their time comes", async () => {
    await reset([
      ...range(40, (i) => ({ machine: "m4", path: "m4-future", offset: i, tsAgo: 600 + i, ingestAgo: 3 * 86400 })),
      { machine: "m4", path: "m4-late", offset: 0, tsAgo: 20 * 60, ingestAgo: 30 },
    ]);
    const lag = measure("shipper_live_lag_s");
    expect(lag).toBe(20 * 60 - 30);
    expect(evaluate(row("shipper_live_lag_s"), lag)).toBe(false);
  });

  // One Claude reply `tsAgo` seconds before now (negative: ahead) with its cache tokens, `w1h` of the created ones for an hour.
  const reply = (id: string, tsAgo: number, read: number, created: number, w1h: number) => ch.client.exec(
    "INSERT INTO tokenlayer.session_events (machine, harness, path, session_id, content_hash, ts, ingested_at, cache_read_tokens, cache_creation_tokens, raw) VALUES "
    + `('m1', 'claude', '${id}', '${id}', '${id}', ${at(tsAgo)}, ${at(0)}, ${read}, ${created}, '${JSON.stringify({ message: { usage: { cache_creation: { ephemeral_1h_input_tokens: w1h } } } })}')`);

  test("an event dated in the future cannot lift the 24 h cache rows: a bad ratio still alarms", async () => {
    await reset([]);
    await reply("now", 3600, 50, 100, 40);
    await reply("future", -2 * 86400, 10_000, 100, 100);
    const ratio = measure("cache_read_write_ratio_24h");
    expect(ratio).toBe(0.5);
    expect(evaluate(row("cache_read_write_ratio_24h"), ratio)).toBe(false);
    expect(measure("w1h_share_24h")).toBe(0.4);
  });

  test("nor sink them, while an event within the allowed clock skew counts", async () => {
    await reset([]);
    await reply("now", 3600, 300, 100, 40);
    await reply("future", -2 * 86400, 0, 10_000, 0);
    expect(measure("cache_read_write_ratio_24h")).toBe(3);
    await reply("skewed", -60, 100, 100, 0);
    expect(measure("cache_read_write_ratio_24h")).toBe(2);
  });

  test("a store with only future-dated events has no 24 h ratio: MISSING, not a pass", async () => {
    await reset([]);
    await reply("future", -2 * 86400, 10_000, 100, 100);
    for (const id of ["cache_read_write_ratio_24h", "w1h_share_24h"]) expect(() => measure(id)).toThrow();
  });

  test("the live query prunes old partitions under FINAL and returns what plain FINAL returns", async () => {
    // Two versions of each recent key (an insert retry) plus a 1970 partition.
    const recent = range(50, (i) => ({ machine: "m1", path: `s${i % 5}`, offset: i, tsAgo: 3600 + i, ingestAgo: 60 }));
    await reset([...recent, ...range(20, (i) => ({ machine: "m4", path: "agy", offset: i, tsAgo: "1970" as const, ingestAgo: 60 }))]);
    await ch.client.exec(`INSERT INTO tokenlayer.session_events (machine, harness, path, session_id, generation, byte_offset, content_hash, ts, ingested_at) VALUES ${recent.map((e) => value({ ...e, ingestAgo: 1 })).join(", ")}`);
    const plan = await ch.client.exec(`EXPLAIN indexes = 1 ${LIVE_QUERY_SQL}`);
    const [, selected, total] = plan.match(/Parts: (\d+)\/(\d+)/)!;
    expect(Number(selected)).toBeLessThan(Number(total));
    const answer = async (sql: string) => (await ch.client.exec(sql)).trim().split("\n").sort();
    const plain = "SELECT session_id, count() FROM tokenlayer.session_events FINAL WHERE ts>now()-INTERVAL 1 DAY GROUP BY session_id";
    expect(await answer(LIVE_QUERY_SQL)).toEqual(["s0\t10", "s1\t10", "s2\t10", "s3\t10", "s4\t10"]);
    expect(await answer(LIVE_QUERY_SQL)).toEqual(await answer(plain));
  });

  test("the live query's line counts what else runs on the server, and never the probe's own queries", async () => {
    await reset(live("m1", 40, 5));
    const probe = () => JSON.parse(lastLine("ch_live_query_p95_ms")) as { value: number; say: string };
    const quiet = probe();
    expect(quiet.value).toBeGreaterThan(0);
    // Both clocks on the real store: its own part of a trip is never longer than the longest trip.
    const [, trips] = /^20 trips took up to (\d+) ms here; /.exec(quiet.say) ?? [];
    expect(quiet.value).toBeLessThanOrEqual(Number(trips) + 1);
    expect(quiet.say).toMatch(/; load \d+\.\d; (no merges|at most \d+ merges? at once \(\d+ MB\)); no other queries$/);
    const other = ch.client.exec("SELECT sleepEachRow(0.5) FROM numbers(60) SETTINGS max_block_size=1, function_sleep_max_microseconds_per_block=0", { queryId: "someone-else" }).catch(() => "");
    while ((await ch.client.exec("SELECT count() FROM system.processes WHERE query_id='someone-else'")).trim() !== "1") await Bun.sleep(20);
    expect(probe().say).toMatch(/; at most 1 other query at once, the longest (under 0\.1|\d+\.\d) s \(Select\)$/);
    await ch.client.exec("KILL QUERY WHERE query_id='someone-else' SYNC");
    await other;
  }, 40_000);

  test("the store's own time covers the whole query, to its last block", async () => {
    // Three blocks of a megabyte, 0.2 s each: a header sent with the first block (no wait_end_of_query) says 0.2 s.
    let answer = new Headers();
    await ch.client.exec("SELECT repeat('x', 1000000), sleepEachRow(0.2) FROM numbers(3) SETTINGS max_block_size=1", { headers: (h) => { answer = h; } });
    expect(Number(JSON.parse(answer.get("x-clickhouse-summary")!).elapsed_ns) / 1e6).toBeGreaterThanOrEqual(600);
  });

  test("a query that is slow in the store itself turns the row red on its second run and posts; quick again, it clears", async () => {
    await reset(live("m1", 40, 5));
    // The probe's own query on a table whose session_id sleeps 10 ms a row, 30 rows: 0.3 s in the store, none in the probe.
    await ch.client.exec("CREATE TABLE tokenlayer.slow_events (id UInt32, ts DateTime64(3), session_id String ALIAS concat('s', toString(sleepEachRow(0.01)))) ENGINE = ReplacingMergeTree ORDER BY id");
    await ch.client.exec("INSERT INTO tokenlayer.slow_events (id, ts) SELECT number, now64(3) FROM numbers(30)");
    const swap = () => ch.client.exec("EXCHANGE TABLES tokenlayer.session_events AND tokenlayer.slow_events");
    const outbox = join(home, "outbox.md"), ID = "ch_live_query_p95_ms", TRIPS = "ch_live_query_trip_p95_ms";
    writeFileSync(outbox, "");
    const job = (measured: string[]) => {
      const run = Bun.spawnSync([process.execPath, "ratchet/live-schedule.ts"], {
        cwd: join(import.meta.dir, "../.."),
        env: childEnv({ HOME: home, CLICKHOUSE_URL: ch.client.config.url, CLICKHOUSE_USER: "default", CLICKHOUSE_PASSWORD: "", CLICKHOUSE_DB: "tokenlayer",
          TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: join(home, "state.json"),
          TOKENLAYER_RATCHET_OVERRIDE: JSON.stringify(Object.fromEntries(rows.filter((r) => !measured.includes(r.id)).map((r) => [r.id, "skip"]))) }),
      });
      expect({ exit: run.exitCode, stderr: run.stderr.toString().slice(-500) }).toEqual({ exit: 0, stderr: "" });
      return { log: JSON.parse(run.stdout.toString()), posts: readFileSync(outbox, "utf8").split("\n").filter((l) => l.startsWith("### ")) };
    };
    await swap();
    const first = job([ID]), second = job([ID]);
    await swap();
    const third = job([ID, TRIPS]);
    await ch.client.exec("DROP TABLE tokenlayer.slow_events");
    expect(first.posts).toEqual([]);
    expect(first.log.say[ID]).toMatch(/^value (29\d|[3-9]\d\d)(\.\d+)?, .*; not posted: posts if the next run fails too$/);
    expect(second.posts).toHaveLength(1);
    expect(second.posts[0]).toMatch(/ FAIL ch_live_query_p95_ms: value (29\d|[3-9]\d\d)(\.\d+)?, threshold ≤ 250 ms; 20 trips took up to \d+ ms here; .+; the run before: \d+(\.\d+)?$/);
    expect(second.log.fail).toEqual([ID]);
    expect(third.posts).toHaveLength(2);
    expect(third.posts[1]).toContain(" cleared ch_live_query_p95_ms: value ");
    // The job's own time beside it: only in the log.
    expect(third.log.say[TRIPS]).toMatch(/^value \d+(\.\d+)?, threshold ≤ 5000 ms; load \d+\.\d; report only$/);
  }, 60_000);

  test("a reading that is cut off half-way through its server time limit is gone from the server when the probe goes on", async () => {
    // Only count attempts that see the query still running immediately after hang-up.
    for (let attempt = 1; attempt <= 4; attempt++) {
      const own = `cut-off-${attempt}-`, running = async () => Number((await ch.client.exec(`SELECT count() FROM system.processes WHERE startsWith(query_id, '${own}')`)).trim());
      const start = performance.now();
      let hungUp = -1;
      const moment = new LiveMoment({ exec: async (sql, opts) => {
        if (!sql.includes("system.merges")) return "0\t0\t\n";
        if (performance.now() - start < 400) { await Bun.sleep(500); return "0\t0\n"; } // Leaves the next one half a second.
        // The reading's own settings on a query that would run for 20 s.
        const slow = `SELECT sleepEachRow(0.1) FROM numbers(200) SETTINGS max_block_size=1, ${sql.split("SETTINGS ")[1]}`;
        try { return await ch.client.exec(slow, opts); } catch (e) { hungUp = await running(); throw e; }
      } }, own);
      await moment.read();
      await moment.read();
      expect(await running()).toBe(0);
      expect(moment.say()).toContain("no merges (read 1 of 2 times)");
      if (hungUp < 1 && attempt < 4) continue;
      expect(hungUp).toBe(1); // Hanging up alone does not stop it.
      break;
    }
  }, 20_000);
});
