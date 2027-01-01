import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { applySchema } from "../../src/lib/schema";
import { fillSessionFolders } from "../../src/lib/session-folders";
import * as repartition from "../../src/lib/session-repartition";
import type { ClickHouse } from "../../src/lib/clickhouse";
import { traceFileTiming } from "../support/file-timing";
import { dropThrowawayTokenlayerDatabase } from "../support/reset-local-clickhouse";
/** Every run here takes both Macs' shippers as ready unless a test says otherwise (the real probe reads launchd and ssh). */
const repartitionSessionEvents = (c: ClickHouse, o: repartition.RepartitionOptions = {}) =>
  repartition.repartitionSessionEvents(c, { shipperCheck: async () => [], ...o });
import { clickhouseBinary, startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";

/** The live table before R12: schema/004 with monthly partitions and row-rewriting TTL merges. */
function legacyMonthlyDDL(): string {
  const ddl = readFileSync(new URL("../../schema/004_session_events.sql", import.meta.url), "utf8");
  const legacy = ddl.replace("PARTITION BY toYYYYMMDD(ts)", "PARTITION BY toYYYYMM(ts)").replace(/,\s*ttl_only_drop_parts = 1/, "");
  if (legacy === ddl || /ttl_only_drop_parts/.test(legacy)) throw new Error("fixture no longer derives the monthly table from schema/004");
  return legacy;
}

const row = (path: string, harness: string, ts: string, ingested = "now64(3, 'UTC') - INTERVAL 1 HOUR") =>
  `('m4', '${harness}', '${path}', 'g1', 0, '${path}', ${ts}, ${ingested}, '{"line":"${path}"}')`;
const insert = (ch: LocalClickHouse, table: string, values: string[]) => ch.client.exec(
  `INSERT INTO tokenlayer.${table} (machine, harness, path, generation, byte_offset, content_hash, ts, ingested_at, raw) VALUES ${values.join(",")}`);

/** First of `days` consecutive UTC days in one month, ending at least two days ago. */
function monthlyFixtureStart(days: number): string {
  const latest = "toDate(now64(3, 'UTC')) - INTERVAL 2 DAY";
  const end = `if(toDayOfMonth(${latest}) >= ${days}, ${latest}, toStartOfMonth(${latest}) - INTERVAL 1 DAY)`;
  return `toDateTime(${end} - toIntervalDay(${days - 1}), 'UTC')`;
}

/** `n` recent claude rows in one insert, so one part: big enough for a copy to be watched while it runs. */
const bulk = (ch: LocalClickHouse, n: number) => ch.client.exec(
  `INSERT INTO tokenlayer.session_events (machine, harness, path, generation, byte_offset, content_hash, ts, ingested_at, raw)
   SELECT 'm4', 'claude', concat('bulk-', toString(intDiv(number, 500))), 'g1', number, toString(number),
     toStartOfDay(now64(3, 'UTC')) - INTERVAL 3 DAY + toIntervalSecond(number % 600),
     now64(3, 'UTC') - INTERVAL 1 HOUR, repeat('x', 200)
   FROM numbers(${n})`);
const runningCopies = async (ch: LocalClickHouse) =>
  Number((await ch.client.exec("SELECT count() FROM system.processes WHERE startsWith(query_id, 'r12-')")).trim());
async function untilCopyRuns(ch: LocalClickHouse, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await runningCopies(ch)) return true;
  return false;
}

describe.skipIf(!clickhouseBinary())("monthly → daily repartition → real local ClickHouse", () => {
  let ch: LocalClickHouse;
  let normal: LocalClickHouse | undefined;
  let queryLogged: LocalClickHouse | undefined;
  afterAll(async () => { await Promise.all([normal?.stop(), queryLogged?.stop()]); });
  const tables = async () => (await ch.client.queryJSON<{ name: string; partition_key: string }>(
    "SELECT name, partition_key FROM system.tables WHERE database = 'tokenlayer' AND startsWith(name, 'session_events') ORDER BY name"));
  const finalRows = async () => (await ch.client.queryJSON<{ path: string; harness: string }>(
    "SELECT path, harness FROM tokenlayer.session_events FINAL ORDER BY path"));
  const expected = [
    { path: "agy-old", harness: "antigravity" },
    { path: "jan-1970", harness: "claude" },
    { path: "recent-a", harness: "t3" }, // the later version of a duplicated key wins
    { path: "recent-b", harness: "codex" },
    { path: "undated", harness: "t3" },
  ];

  const repartitionCase = (name: string, run: () => Promise<void>, timeout: number, queryLog = false) => {
    test.serial(name, async () => {
      ch = queryLog
        ? (queryLogged ??= await startLocalClickHouse({ queryLog: true }))
        : (normal ??= await startLocalClickHouse());
      await dropThrowawayTokenlayerDatabase(ch);
      if (!queryLog) await seedMonthly();
      await run();
    }, timeout);
  };

  // Replay the migrated definitions into a fresh database. Functions survive the
  // database reset, but the folder fill marker belongs to the new view's UUID.
  let monthlySchema: { ddl: string }[] | undefined;
  async function seedMonthly() {
    await ch.client.exec("CREATE DATABASE tokenlayer");
    if (!monthlySchema) {
      await ch.client.exec(legacyMonthlyDDL());
      await applySchema(ch.client);
      // Base tables first, then the context view before the views that read it.
      monthlySchema = await ch.client.queryJSON<{ ddl: string }>(
        `SELECT create_table_query AS ddl FROM system.tables WHERE database = 'tokenlayer'
         ORDER BY engine IN ('View', 'MaterializedView'), name != 'v_session_events_context', name`);
    } else {
      for (const { ddl } of monthlySchema) await ch.client.exec(ddl);
      await fillSessionFolders(ch.client);
    }
    await ch.client.exec("SYSTEM STOP MERGES tokenlayer.session_events"); // keep both versions of recent-a on disk
    await insert(ch, "session_events", [
      row("recent-a", "claude", "now64(3, 'UTC') - INTERVAL 2 DAY", "now64(3, 'UTC') - INTERVAL 2 HOUR"),
      row("recent-b", "codex", "now64(3, 'UTC') - INTERVAL 25 DAY"),
      row("expired", "claude", "now64(3, 'UTC') - INTERVAL 45 DAY"),
      row("agy-old", "antigravity", "now64(3, 'UTC') - INTERVAL 45 DAY"),
      row("undated", "t3", "toDateTime64(0, 3, 'UTC')"),
      row("jan-1970", "claude", "toDateTime64(86400 * 3, 3, 'UTC')"),
    ]);
    await insert(ch, "session_events", [row("recent-a", "t3", "now64(3, 'UTC') - INTERVAL 2 DAY")]);
    expect((await ch.client.exec("SELECT count() FROM tokenlayer.session_events")).trim()).toBe("7");
  }

  repartitionCase("the next case has a fresh database on the same ClickHouse server", async () => {
    await ch.client.exec("CREATE TABLE tokenlayer.leftover (value UInt8) ENGINE = MergeTree ORDER BY value");
    await ch.client.exec("INSERT INTO tokenlayer.leftover VALUES (42)");
    const [before] = await ch.client.queryJSON<{ uuid: string }>(
      "SELECT toString(uuid) AS uuid FROM system.tables WHERE database = 'tokenlayer' AND name = 'session_events'");
    await dropThrowawayTokenlayerDatabase(ch);
    expect(await ch.client.exec("SELECT count() FROM system.tables WHERE database = 'tokenlayer'")).toBe("0\n");
    await seedMonthly();
    const [after] = await ch.client.queryJSON<{ uuid: string }>(
      "SELECT toString(uuid) AS uuid FROM system.tables WHERE database = 'tokenlayer' AND name = 'session_events'");
    expect(after?.uuid).toBeTruthy();
    expect(after?.uuid).not.toBe(before?.uuid);
    expect(await tables()).toEqual([{ name: "session_events", partition_key: "toYYYYMM(ts)" }]);
  }, 40_000);

  repartitionCase("copies kept rows part by part into daily partitions, drops the archive, keeps the views working", async () => {
    const report = await repartitionSessionEvents(ch.client, { floorBytes: 0 });
    expect(report.state).toBe("done");
    expect(await tables()).toEqual([{ name: "session_events", partition_key: "toYYYYMMDD(ts)" }]);
    const [t] = await ch.client.queryJSON<{ create_table_query: string }>(
      "SELECT create_table_query FROM system.tables WHERE database = 'tokenlayer' AND name = 'session_events'");
    expect(t.create_table_query).toContain("ttl_only_drop_parts = 1");
    expect(t.create_table_query).toContain("merge_with_ttl_timeout = 3600");
    expect(t.create_table_query).toMatch(/TTL toDateTime\(ts\) \+ toIntervalDay\(30\) WHERE \(harness != 'antigravity'\) AND \(toYYYYMM\(ts\) != 197001\)/);
    expect(await finalRows()).toEqual(expected);
    // Both versions of recent-a are copied as they are; the day's merge collapses them like any replay.
    await ch.client.exec("OPTIMIZE TABLE tokenlayer.session_events FINAL");
    expect((await ch.client.exec("SELECT count() FROM tokenlayer.session_events")).trim()).toBe("5");
    // MATERIALIZED columns are recomputed from raw by the insert.
    expect((await ch.client.exec("SELECT sum(raw_has_message) + countIf(raw = '') FROM tokenlayer.session_events")).trim()).toBe("0");
    expect((await ch.client.exec("SELECT count() FROM tokenlayer.v_session_events_meta")).trim()).toBe("5");
    // schema:apply afterwards is a no-op and leaves the daily table as is.
    await applySchema(ch.client);
    expect(await tables()).toEqual([{ name: "session_events", partition_key: "toYYYYMMDD(ts)" }]);
    expect((await repartitionSessionEvents(ch.client, { floorBytes: 0 })).state).toBe("already-daily");
  }, 60_000);

  repartitionCase("a window cut short resumes, and rows shipped meanwhile win over the archive's older versions", async () => {
    const first = await repartitionSessionEvents(ch.client, { floorBytes: 0, maxParts: 1 });
    expect(first.state).toBe("partial");
    expect(first.copied).toHaveLength(1);
    expect((await tables()).map(t => t.name)).toEqual(["session_events", "session_events_monthly"]);
    // The shipper keeps writing to the live (daily) table during the window.
    await insert(ch, "session_events", [row("recent-b", "codex", "now64(3, 'UTC') - INTERVAL 25 DAY", "now64(3, 'UTC')")]);
    await insert(ch, "session_events", [row("recent-a", "t3", "now64(3, 'UTC') - INTERVAL 2 DAY", "now64(3, 'UTC')")]);
    const done = await repartitionSessionEvents(ch.client, { floorBytes: 0 });
    expect(done.state).toBe("done");
    expect(await finalRows()).toEqual(expected);
    expect((await tables()).map(t => t.name)).toEqual(["session_events"]);
  }, 60_000);

  repartitionCase("the disk floor refuses before the exchange and changes nothing", async () => {
    await expect(repartitionSessionEvents(ch.client, { floorBytes: 2 ** 60 })).rejects.toThrow(/floor/);
    expect(await tables()).toEqual([{ name: "session_events", partition_key: "toYYYYMM(ts)" }]);
    expect((await ch.client.exec("SELECT count() FROM tokenlayer.session_events")).trim()).toBe("7");
  }, 40_000);

  repartitionCase("dry run reports the plan and changes nothing", async () => {
    const plan = await repartitionSessionEvents(ch.client, { floorBytes: 0, dryRun: true });
    expect(plan.state).toBe("dry-run");
    expect(plan.remaining.map(p => p.partition).sort()).toEqual(expect.arrayContaining(["197001"]));
    expect(await tables()).toEqual([{ name: "session_events", partition_key: "toYYYYMM(ts)" }]);
  }, 40_000);
  repartitionCase("M1: copies one day of a part per INSERT, each with its own query_id", async () => {
    await ch.client.exec("CREATE DATABASE tokenlayer");
    await ch.client.exec(legacyMonthlyDDL());
    await applySchema(ch.client);
    await ch.client.exec("SYSTEM STOP MERGES tokenlayer.session_events");
    // One part whose kept rows fall on three days.
    const start = monthlyFixtureStart(3);
    await insert(ch, "session_events", [
      row("d1", "claude", `${start} + INTERVAL 2 DAY`),
      row("d2", "codex", `${start} + INTERVAL 1 DAY`),
      row("d3", "t3", start),
    ]);
    const plan = await repartitionSessionEvents(ch.client, { floorBytes: 0, dryRun: true });
    expect(plan.remaining).toHaveLength(1);
    const since = (await ch.client.exec("SELECT toString(now64(6))")).trim();
    expect((await repartitionSessionEvents(ch.client, { floorBytes: 0 })).state).toBe("done");
    await ch.client.exec("SYSTEM FLUSH LOGS");
    const copies = await ch.client.queryJSON<{ query_id: string; query: string }>(
      `SELECT query_id, query FROM system.query_log WHERE type = 'QueryFinish' AND query_kind = 'Insert'
        AND startsWith(query_id, 'r12-') AND event_time_microseconds >= toDateTime64('${since}', 6)`);
    expect(copies).toHaveLength(3);
    for (const c of copies) expect(c.query).toMatch(/toYYYYMMDD\(ts\) = \d{8}/);
    expect(new Set(copies.map(c => c.query_id)).size).toBe(3);
  }, 60_000, true);

  function bulkCopyCase(name: string, run: (client: ClickHouse) => Promise<void>) {
    repartitionCase(name, async () => {
      // The only part must be the one we check after the kill, even when smaller parts would copy first.
      await freshMonthly(() => bulk(ch, 20_000));
      try {
        await run(endlessCopies(0));
        expect(await runningCopies(ch)).toBe(0);
        expect(await archiveCount("startsWith(path, 'bulk-')")).toBe(20_000);
      } finally {
        await ch.client.exec("KILL QUERY WHERE startsWith(query_id, 'r12-') SYNC").catch(() => {}); // 26.11 throws when none runs
        expect(await runningCopies(ch)).toBe(0);
      }
    }, 60_000);
  }

  bulkCopyCase("M1: a watchdog kills the server-side copy when free disk falls under the floor; the archive part stays", async client => {
    const lowWhileCopying = async () => (await runningCopies(ch)) ? 0 : 2 ** 50;
    const report = await repartitionSessionEvents(client, {
      floorBytes: 2 ** 40, freeBytes: lowWhileCopying, watchMs: 100,
    });
    expect(report.state).toBe("partial");
    expect(report.stopped).toMatch(/floor/);
  });

  repartitionCase("S1: the pre-exchange refusal tests the largest part with the disk multiplier", async () => {
    await bulk(ch, 20_000);
    const [largest] = await ch.client.queryJSON<{ name: string; b: string }>(
      "SELECT name, toString(bytes_on_disk) b FROM system.parts WHERE database = 'tokenlayer' AND table = 'session_events' AND active ORDER BY bytes_on_disk DESC LIMIT 1");
    const floorBytes = 2 ** 40;
    // Room for the largest part once, not for what its copy really takes.
    const free = async () => floorBytes + Number(largest.b);
    await expect(repartitionSessionEvents(ch.client, { floorBytes, freeBytes: free })).rejects.toThrow(new RegExp(`${largest.name}.*nothing changed`));
    expect(await tables()).toEqual([{ name: "session_events", partition_key: "toYYYYMM(ts)" }]);
  }, 60_000);

  repartitionCase("S2: refuses to start while a copy from an earlier run still runs on the server", async () => {
    const { url } = ch.client.config;
    const orphan = fetch(`${url}/?query_id=r12-orphan-test`, { method: "POST", body: `SELECT count() FROM numbers(${10 ** 12}) SETTINGS max_threads = 1` })
      .then(r => r.text()).catch(() => "");
    try {
      expect(await untilCopyRuns(ch)).toBe(true);
      await expect(repartitionSessionEvents(ch.client, { floorBytes: 0 })).rejects.toThrow(/still running.*r12-orphan-test/);
      expect(await tables()).toEqual([{ name: "session_events", partition_key: "toYYYYMM(ts)" }]);
    } finally {
      await ch.client.exec("KILL QUERY WHERE query_id = 'r12-orphan-test' SYNC");
      await orphan;
    }
  }, 60_000);

  bulkCopyCase("S2: an abort (Ctrl-C) kills the server-side copy before returning; the archive part stays", async client => {
    const abort = new AbortController();
    const run = repartitionSessionEvents(client, { floorBytes: 0, signal: abort.signal });
    const running = await untilCopyRuns(ch);
    abort.abort();
    await expect(run).rejects.toThrow(/abort/);
    expect(running).toBe(true);
  });

  repartitionCase("S2: a rerun does not copy again a day whose rows already arrived", async () => {
    expect((await repartitionSessionEvents(ch.client, { floorBytes: 0, maxParts: 0 })).state).toBe("partial");
    // As if an earlier run's copy landed in full and then died before DROP PART.
    const cols = "machine, harness, path, generation, byte_offset, content_hash, ts, ingested_at, raw";
    await ch.client.exec(`INSERT INTO tokenlayer.session_events (${cols}) SELECT ${cols} FROM tokenlayer.session_events_monthly
      WHERE harness = 'antigravity' OR toYYYYMM(ts) = 197001 OR toDateTime(ts) + INTERVAL 30 DAY > now() SETTINGS max_partitions_per_insert_block = 0`);
    await ch.client.exec("SYSTEM STOP MERGES tokenlayer.session_events");
    // 5, not 6: an insert block collapses recent-a's two versions (optimize_on_insert), as the copy's own blocks do.
    const before = (await ch.client.exec("SELECT count() FROM tokenlayer.session_events")).trim();
    expect(before).toBe("5");
    expect((await repartitionSessionEvents(ch.client, { floorBytes: 0 })).state).toBe("done");
    expect((await ch.client.exec("SELECT count() FROM tokenlayer.session_events")).trim()).toBe(before);
    expect(await finalRows()).toEqual(expected);
  }, 60_000);

  repartitionCase("S3: --dry-run sends only SELECTs in every resumable state", async () => {
    await ch.client.exec("CREATE DATABASE tokenlayer");
    await ch.client.exec(legacyMonthlyDDL());
    await applySchema(ch.client);
    await insert(ch, "session_events", [row("recent-b", "codex", "now64(3, 'UTC') - INTERVAL 25 DAY")]);
    const writesDuring = async (fn: () => Promise<unknown>) => {
      const since = (await ch.client.exec("SELECT toString(now64(6))")).trim();
      await fn();
      await ch.client.exec("SYSTEM FLUSH LOGS");
      return (await ch.client.queryJSON<{ query: string }>(
        `SELECT query FROM system.query_log WHERE type = 'QueryStart' AND event_time_microseconds >= toDateTime64('${since}', 6)
         AND query_kind != 'Select' AND NOT startsWith(query, 'SYSTEM FLUSH LOGS') AND NOT startsWith(query, 'SELECT toString(now64')`)).map(r => r.query);
    };
    const dry = () => repartitionSessionEvents(ch.client, { floorBytes: 0, dryRun: true });
    // Fresh monthly table.
    expect(await writesDuring(dry)).toEqual([]);
    // Crashed after EXCHANGE, before RENAME: the monthly table is session_events_daily_next.
    const ddl = readFileSync(new URL("../../schema/004_session_events.sql", import.meta.url), "utf8")
      .replace("CREATE TABLE IF NOT EXISTS tokenlayer.session_events", "CREATE TABLE tokenlayer.session_events_daily_next");
    await ch.client.exec(ddl);
    await ch.client.exec("EXCHANGE TABLES tokenlayer.session_events AND tokenlayer.session_events_daily_next");
    const exchanged = await tables();
    expect(await writesDuring(dry)).toEqual([]);
    expect(await tables()).toEqual(exchanged);
    // Resumed with the archive in place.
    await ch.client.exec("RENAME TABLE tokenlayer.session_events_daily_next TO tokenlayer.session_events_monthly");
    expect(await writesDuring(dry)).toEqual([]);
  }, 60_000, true);

  repartitionCase("S4: the back-out statements put the monthly table back live with its merges running", async () => {
    expect((await repartitionSessionEvents(ch.client, { floorBytes: 0, maxParts: 1 })).state).toBe("partial");
    // The archive's merges are stopped during the window, so a plain EXCHANGE back would leave them stopped.
    await expect(ch.client.exec("OPTIMIZE TABLE tokenlayer.session_events_monthly FINAL")).rejects.toThrow();
    for (const sql of repartition.BACK_OUT_SQL) await ch.client.exec(sql);
    expect((await tables()).find(t => t.name === "session_events")?.partition_key).toBe("toYYYYMM(ts)");
    await insert(ch, "session_events", [row("after-back-out", "claude", "now64(3, 'UTC') - INTERVAL 2 DAY")]);
    await ch.client.exec("OPTIMIZE TABLE tokenlayer.session_events FINAL");
  }, 60_000);

  repartitionCase("N5: a stored archive column the daily table lacks stops the copy instead of being dropped", async () => {
    expect((await repartitionSessionEvents(ch.client, { floorBytes: 0, maxParts: 0 })).state).toBe("partial");
    await ch.client.exec("ALTER TABLE tokenlayer.session_events_monthly ADD COLUMN extra_col String DEFAULT 'x'");
    await expect(repartitionSessionEvents(ch.client, { floorBytes: 0 })).rejects.toThrow(/extra_col/);
  }, 60_000);
  repartitionCase("N1: an insert that started before the exchange keeps the archive until it ends", async () => {
    const { url } = ch.client.config;
    // ClickHouse buffers one block. Feed two blocks of 100 so the first lands in the monthly table.
    // The next match at 2^60 keeps the INSERT open without adding parts for the copy to chase.
    const writer = fetch(`${url}/?query_id=old-ship-insert`, { method: "POST", body:
      `INSERT INTO tokenlayer.session_events (machine, harness, path, generation, byte_offset, content_hash, ts, raw)
       SELECT 'm4', 'claude', 'late', 'g1', number, toString(number), now64(3, 'UTC') - INTERVAL 1 DAY, 'x'
       FROM system.numbers WHERE number % bitShiftLeft(toUInt64(1), 60) < 200
       SETTINGS max_threads = 1, max_block_size = 100, min_insert_block_size_rows = 100` })
      .then(r => r.text()).catch(() => "");
    try {
      for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(50)) {
        if (await liveCount("path = 'late'")) break;
      }
      // Registration alone can precede opening the monthly table. Require a flushed block and the same active writer.
      expect(await liveCount("path = 'late'")).toBeGreaterThan(0);
      expect((await ch.client.exec("SELECT count() FROM system.processes WHERE query_id = 'old-ship-insert'")).trim()).toBe("1");
      const report = await repartitionSessionEvents(ch.client, { floorBytes: 0 });
      expect(report.state).toBe("partial");
      expect(report.stopped).toMatch(/old-ship-insert/);
      expect((await tables()).map(t => t.name)).toEqual(["session_events", "session_events_monthly"]);
    } finally {
      await ch.client.exec("KILL QUERY WHERE query_id = 'old-ship-insert' SYNC");
      await writer;
    }
    expect((await repartitionSessionEvents(ch.client, { floorBytes: 0 })).state).toBe("done");
  }, 60_000);

  // ---- Round 2 (re-review S5–S10) ----
  const archiveCount = async (where = "1") =>
    Number((await ch.client.exec(`SELECT count() FROM tokenlayer.session_events_monthly WHERE ${where}`)).trim());
  const liveCount = async (where = "1") => Number((await ch.client.exec(`SELECT count() FROM tokenlayer.session_events WHERE ${where}`)).trim());
  /** A fresh monthly table holding only what `fill` inserts. */
  async function freshMonthly(fill: () => Promise<unknown>) {
    await ch.client.exec("DROP TABLE tokenlayer.session_events SYNC");
    await ch.client.exec(legacyMonthlyDDL());
    await ch.client.exec("SYSTEM STOP MERGES tokenlayer.session_events");
    await fill();
  }
  const partBytes = async (table: string) => Number((await ch.client.exec(
    `SELECT sum(bytes_on_disk) FROM system.parts WHERE database = 'tokenlayer' AND table = '${table}' AND active`)).trim());
  /** One insert (one part) of `n` claude rows spread evenly over `days` recent UTC days, `text` bytes of incompressible raw each. */
  const spread = (n: number, days: number, text: (i: string) => string = () => "'x'") => ch.client.exec(
    `INSERT INTO tokenlayer.session_events (machine, harness, path, generation, byte_offset, content_hash, line_bytes, ts, ingested_at, raw)
     SELECT 'm4', 'claude', concat('spread-', toString(number)), 'g1', number, toString(number), length(${text("number")}),
       ${monthlyFixtureStart(days)} + toIntervalDay(number % ${days}) + INTERVAL 1 HOUR,
       now64(3, 'UTC') - INTERVAL 1 HOUR, ${text("number")}
     FROM numbers(${n})`);

  repartitionCase("S5: a day is sized by its text, so a day with few rows but most of the bytes sets the need", async () => {
    // Days 1 and 3: 450 tiny rows each. Day 2: 100 rows carrying nearly all the bytes. By rows the largest day is 45%
    // of the part; by bytes, day 2 is about 97%.
    await freshMonthly(() => ch.client.exec(
      `INSERT INTO tokenlayer.session_events (machine, harness, path, generation, byte_offset, content_hash, line_bytes, ts, ingested_at, raw)
       SELECT 'm4', 'claude', concat('s5-', toString(number)), 'g1', number, toString(number), length(raw),
         ${monthlyFixtureStart(3)} + toIntervalDay(if(number < 100, 1, if(number < 550, 0, 2))) + INTERVAL 1 HOUR,
         now64(3, 'UTC') - INTERVAL 1 HOUR, if(number < 100, randomPrintableASCII(20000), 'x') AS raw
       FROM numbers(1000)`));
    const bytes = await partBytes("session_events");
    const plan = await repartitionSessionEvents(ch.client, { floorBytes: 0, killMarginBytes: 0, dryRun: true });
    expect(plan.remaining).toHaveLength(1);
    expect(plan.remaining[0].maxDayBytes).toBeGreaterThan(0.9 * bytes);
    expect(plan.needBytes).toBeGreaterThan(1.1 * bytes + 3 * 0.9 * bytes);
  }, 60_000);

  repartitionCase("S5/N8: a resumed run tests what is left of a part before copying any of it", async () => {
    await freshMonthly(() => spread(4000, 4));
    expect((await repartitionSessionEvents(ch.client, { floorBytes: 0, maxParts: 0 })).state).toBe("partial"); // swap only
    const bytes = await partBytes("session_events_monthly");
    const floorBytes = 2 ** 40;
    // Room for the part once: each quarter-day passes "free - 3 x day >= floor", the whole part does not.
    const report = await repartitionSessionEvents(ch.client, { floorBytes, killMarginBytes: 0, settleMs: 0, freeBytes: async () => floorBytes + bytes });
    expect(report.state).toBe("partial");
    expect(report.stopped).toMatch(/4 days left to copy/);
    expect(await liveCount()).toBe(0);
    expect(await archiveCount()).toBe(4000);
  }, 60_000);

  const lowWhileCopying = (low: () => Promise<number>) => async () => (await runningCopies(ch)) ? low() : 2 ** 50;

  // ---- A part is sized by the rows its copy will write ----
  /** One insert (one part) at a single instant 45 days ago: `expired` claude rows, then `kept` Antigravity rows, `text` random bytes each. */
  const mostlyExpired = (expired: number, kept: number, text = 2000) => ch.client.exec(
    `INSERT INTO tokenlayer.session_events (machine, harness, path, generation, byte_offset, content_hash, line_bytes, ts, ingested_at, raw)
     SELECT 'm4', if(number < ${expired}, 'claude', 'antigravity'), concat(if(number < ${expired}, 'gone-', 'kept-'), leftPad(toString(number), 6, '0')), 'g1', number,
       toString(number), ${text}, toStartOfDay(now64(3, 'UTC')) - INTERVAL 45 DAY, now64(3, 'UTC') - INTERVAL 1 HOUR, randomPrintableASCII(${text})
     FROM numbers(${expired + kept}) SETTINGS max_insert_threads = 1, max_threads = 1`);
  const biggest = async () => {
    const [p] = await ch.client.queryJSON<{ name: string; bytes: string; rows: string }>(`SELECT name, toString(bytes_on_disk) AS bytes, toString(rows) AS rows
      FROM system.parts WHERE database = 'tokenlayer' AND table = 'session_events' AND active ORDER BY bytes_on_disk DESC LIMIT 1`);
    return { name: p.name, bytes: Number(p.bytes), rows: Number(p.rows) };
  };
  /**
   * The client with its copies made endless: each reads its rows by joining them to an infinite stream of numbers on
   * byte_offset, and rows from `holdFrom` on wait for a number that never comes. So the rows before `holdFrom` land, the
   * others cannot, and only a KILL ends the INSERT, however fast or slow the machine is. `onCopy` may replace its answer.
   */
  const endlessCopies = (holdFrom: number, onCopy: (running: Promise<string>) => Promise<string> = running => running) => new Proxy(ch.client, {
    get(target, prop, receiver) {
      if (prop !== "exec") return Reflect.get(target, prop, receiver);
      return (sql: string, o?: { queryId?: string; signal?: AbortSignal }) => {
        if (!o?.queryId?.startsWith("r12-")) return target.exec(sql, o);
        const m = /^(INSERT INTO \S+ \(.*?\)) SELECT (.*?) FROM (\S+ WHERE [\s\S]*?)\n\s*SETTINGS ([\s\S]*)$/.exec(sql);
        if (!m) throw new Error("test proxy could not make the copy endless");
        const [, into, cols, from, settings] = m;
        return onCopy(target.exec(`${into} SELECT ${cols} FROM system.numbers AS n INNER JOIN (SELECT ${cols} FROM ${from}) AS a
          ON n.number = if(a.byte_offset < ${holdFrom}, a.byte_offset, bitShiftLeft(toUInt64(1), 60) + a.byte_offset)
          SETTINGS ${settings}, join_algorithm = 'hash', query_plan_join_swap_table = 'false',
            max_joined_block_size_rows = 64, min_joined_block_size_rows = 0, min_joined_block_size_bytes = 0`, o)); // or the join holds back its few rows
      };
    },
  });
  const keptPaths = (from: number, n: number) =>
    Array.from({ length: n }, (_, i) => ({ path: `kept-${String(from + i).padStart(6, "0")}`, harness: "antigravity" }));

  repartitionCase("K1: a part that is nearly all expired needs disk for its kept rows only, and every kept row arrives", async () => {
    await mostlyExpired(3000, 5);
    const big = await biggest();
    expect(big.rows).toBe(3005);
    const floorBytes = 2 ** 40;
    // Half the part: sized by all its rows it would need 4.1 times its bytes (1.1 x the part + 3 x its one day).
    const options = { floorBytes, killMarginBytes: 0, settleMs: 0, freeBytes: async () => floorBytes + big.bytes / 2 };
    expect((await repartitionSessionEvents(ch.client, { ...options, dryRun: true })).refusal).toBeUndefined();
    expect((await repartitionSessionEvents(ch.client, options)).state).toBe("done");
    // The seed's Antigravity, 1970 and in-window rows, and the big part's own kept rows.
    expect(await finalRows()).toEqual([...expected, ...keptPaths(3000, 5)].sort((a, b) => (a.path < b.path ? -1 : 1)));
  }, 60_000);

  repartitionCase("K2: a part whose kept rows do not fit is refused and nothing changes", async () => {
    await mostlyExpired(1500, 1500);
    const big = await biggest();
    const floorBytes = 2 ** 40;
    // Room for the kept half once, not for the merges of its day.
    const options = { floorBytes, killMarginBytes: 0, settleMs: 0, freeBytes: async () => floorBytes + big.bytes * 0.6 };
    await expect(repartitionSessionEvents(ch.client, options)).rejects.toThrow(new RegExp(`${big.name}.*nothing changed`));
    expect(await tables()).toEqual([{ name: "session_events", partition_key: "toYYYYMM(ts)" }]);
    expect(await liveCount()).toBe(3007);
    // 1.1 + 3 times the kept half, not 4.1 times the part.
    const { needBytes } = await repartitionSessionEvents(ch.client, { ...options, dryRun: true });
    expect((needBytes - floorBytes) / big.bytes).toBeGreaterThan(2);
    expect((needBytes - floorBytes) / big.bytes).toBeLessThan(2.2);
  }, 60_000);

  repartitionCase("K3: a rerun after a kill passes the same gate, sized by kept rows", async () => {
    await freshMonthly(() => mostlyExpired(20_000, 50, 400));
    const { bytes } = await biggest();
    const floorBytes = 2 ** 40;
    const room = async () => floorBytes + bytes / 2;
    const options = { floorBytes, killMarginBytes: 0, settleMs: 0, watchMs: 100 };
    const killed = await repartitionSessionEvents(endlessCopies(0), {
      ...options, freeBytes: async () => (await runningCopies(ch)) ? 0 : room(),
    });
    expect(killed.state).toBe("partial");
    expect(killed.stopped).toMatch(/killed it/);
    expect(await archiveCount()).toBe(20_050);
    // Kept rows that do not fit still stop a resumed run before it copies anything.
    const short = await repartitionSessionEvents(ch.client, { ...options, freeBytes: async () => floorBytes + bytes / 1000 });
    expect(short.stopped).toMatch(/1 days left to copy/);
    expect(await archiveCount()).toBe(20_050);
    expect((await repartitionSessionEvents(ch.client, { ...options, freeBytes: room })).state).toBe("done");
    expect(await finalRows()).toEqual(keptPaths(20_000, 50));
  }, 60_000);

  repartitionCase("K4: the part that needs the least disk goes first, so a fully expired one frees its disk before any copy", async () => {
    await mostlyExpired(3000, 0);
    const big = await biggest();
    const report = await repartitionSessionEvents(ch.client, { floorBytes: 0, maxParts: 1 });
    expect(report.copied.map(p => p.part)).toEqual([big.name]);
    expect(report.copied[0].kept).toBe(0);
    expect(await liveCount()).toBe(0);
  }, 60_000);

  repartitionCase("K5: the dry run says how many rows the run keeps and deletes, and the disk that frees", async () => {
    await mostlyExpired(3000, 5);
    const big = await biggest();
    const plan = await repartitionSessionEvents(ch.client, { floorBytes: 0, dryRun: true });
    // The seed holds 6 kept rows (both versions of recent-a) and 1 expired one.
    expect(plan.deletion).toEqual({ keptRows: 11, deletedRows: 3001, freedBytes: expect.any(Number), certainFreedBytes: 0 }); // every part keeps something
    expect(plan.deletion!.freedBytes).toBeGreaterThan(0.98 * big.bytes);
    expect(plan.deletion!.freedBytes).toBeLessThan(await partBytes("session_events"));
    expect(plan.actions!.join("\n")).toMatch(/keep 11 rows and delete 3001 expired rows/);
  }, 60_000);

  repartitionCase("K6: a part merged away while the plan is read is sized again, never taken for fully expired", async () => {
    /** The first `n` part lists still name a part a merge has just replaced, so the row scan finds none of its rows. */
    const stale = (n: number) => {
      let lists = 0;
      return new Proxy(ch.client, {
        get(target, prop, receiver) {
          if (prop !== "queryJSON") return Reflect.get(target, prop, receiver);
          return async (sql: string, o?: { signal?: AbortSignal }) => {
            const rows = await target.queryJSON(sql, o);
            return /FROM system\.parts/.test(sql) && lists++ < n ? [...rows, { partition: "202001", part: "202001_1_9_1", bytes: String(2 ** 33), rows: "10" }] : rows;
          };
        },
      });
    };
    const plan = await repartitionSessionEvents(stale(1), { floorBytes: 0, dryRun: true });
    expect(plan.remaining.map(p => p.part)).not.toContain("202001_1_9_1");
    await expect(repartitionSessionEvents(stale(Infinity), { floorBytes: 0 })).rejects.toThrow(/202001_1_9_1.*rerun/);
    expect(await tables()).toEqual([{ name: "session_events", partition_key: "toYYYYMM(ts)" }]);
  }, 60_000);

  repartitionCase("K7: when the kept rows take more disk than estimated, the watchdog stops the copy, nothing is lost and a rerun finishes", async () => {
    // One day, lines of equal length: 99% expired and repetitive, 1% kept and incompressible. Both shares say 1%, but
    // the kept rows hold most of the part's compressed bytes.
    await freshMonthly(() => ch.client.exec(
      `INSERT INTO tokenlayer.session_events (machine, harness, path, generation, byte_offset, content_hash, line_bytes, ts, ingested_at, raw)
       SELECT 'm4', if(number % 100 = 0, 'antigravity', 'claude'), 'skewed', 'g1', number,
         toString(number), 2000, toStartOfDay(now64(3, 'UTC')) - INTERVAL 45 DAY, now64(3, 'UTC') - INTERVAL 1 HOUR,
         if(number % 100 = 0, randomPrintableASCII(2000), repeat('x', 2000))
       FROM numbers(100000) SETTINGS max_insert_threads = 1, max_threads = 1`));
    const kept = async (table: string, final = "") => (await ch.client.exec(
      `SELECT count(), sum(sipHash64(path, byte_offset, content_hash, ts, ingested_at, raw)) FROM tokenlayer.${table} ${final} WHERE harness = 'antigravity'`)).trim();
    const before = await kept("session_events");
    expect(before).toStartWith("1000\t");
    const { bytes } = await biggest();
    // Real bytes on disk, outdated parts included, so free disk falls as the copy lands.
    const onDisk = async () => Number(await ch.client.exec(
      "SELECT sum(bytes_on_disk) FROM system.parts WHERE database = 'tokenlayer' AND startsWith(table, 'session_events')"));
    const start = await onDisk(), floorBytes = 2 ** 40;
    const options = { floorBytes, killMarginBytes: 0, settleMs: 0, watchMs: 100, freeBytes: async () => floorBytes + bytes / 10 + start - await onDisk() };
    expect((await repartitionSessionEvents(ch.client, { ...options, dryRun: true })).refusal).toBeUndefined(); // the estimate admits it
    // Half the kept rows land, in parts of about 50; the other half cannot, so the copy is still open whenever the low
    // reading comes, and only the watchdog can end it.
    const killed = await repartitionSessionEvents(endlessCopies(50_000), {
      ...options, extraCopySettings: { max_threads: 1, min_insert_block_size_rows: 50, min_insert_block_size_bytes: 50_000 },
    });
    expect(killed.state).toBe("partial");
    expect(killed.stopped).toMatch(/fell under.*killed it/);
    expect(killed.stopped).not.toMatch(/already finished/); // the kill ended it
    expect(await runningCopies(ch)).toBe(0);
    const landed = await liveCount();
    expect(landed).toBeGreaterThan(0); // part of the copy had landed, and only part
    expect(landed).toBeLessThan(1000);
    expect(await archiveCount()).toBe(100_000);
    expect(await kept("session_events_monthly")).toBe(before);
    const done = await repartitionSessionEvents(ch.client, { floorBytes: 0 });
    expect(done.state).toBe("done"); // the run's own check: 0 kept keys missing before the part drops
    expect(done.copied[0].kept).toBe(1000);
    expect(await kept("session_events", "FINAL")).toBe(before);
    expect(Number(await ch.client.exec("SELECT count() FROM tokenlayer.session_events FINAL"))).toBe(1000);
  }, 60_000);

  repartitionCase("K8: the dry run separates what is certain from what is estimated", async () => {
    await mostlyExpired(3000, 5);
    const mixed = await biggest();
    await mostlyExpired(4000, 0);
    const gone = await biggest();
    expect(gone.name).not.toBe(mixed.name);
    const plan = await repartitionSessionEvents(ch.client, { floorBytes: 1000, killMarginBytes: 100, dryRun: true });
    // Certain: only the part that keeps no rows. Estimated on top: the mixed part's expired share.
    expect(plan.deletion!.certainFreedBytes).toBe(gone.bytes);
    expect(plan.deletion!.freedBytes).toBeGreaterThan(gone.bytes);
    // Worst: the largest part that keeps any row keeps all its bytes, in one day.
    expect(plan.worstNeedBytes! / (1100 + 4.1 * mixed.bytes)).toBeCloseTo(1, 6);
    expect(plan.worstNeedBytes!).toBeGreaterThan(plan.needBytes);
    expect(plan.actions!.join("\n")).toMatch(/estimate/);
    expect(plan.actions!.join("\n")).not.toMatch(/at least/);
  }, 60_000);

  repartitionCase("K9: a part with rows that the copy's scan does not find stops the run, and is not dropped", async () => {
    // Rows that expire in 30 minutes: still kept, but the check before the drop leaves out the next hour.
    await freshMonthly(() => insert(ch, "session_events", [row("expires-soon", "claude", "now64(3, 'UTC') - INTERVAL 30 DAY + INTERVAL 30 MINUTE")]));
    const blind = new Proxy(ch.client, {
      get(target, prop, receiver) {
        if (prop !== "queryJSON") return Reflect.get(target, prop, receiver);
        return async (sql: string, o?: { signal?: AbortSignal }) =>
          /_part AS part/.test(sql) && /WHERE _part = '/.test(sql) ? [] : target.queryJSON(sql, o);
      },
    });
    await expect(repartitionSessionEvents(blind, { floorBytes: 0 })).rejects.toThrow(/found none.*nothing was dropped/);
    expect(await archiveCount()).toBe(1);
    expect((await repartitionSessionEvents(ch.client, { floorBytes: 0 })).state).toBe("done");
    expect(await finalRows()).toEqual([{ path: "expires-soon", harness: "claude" }]);
  }, 60_000);

  repartitionCase("K10: a partial report lists the remaining parts in the order the next run copies them", async () => {
    await mostlyExpired(3000, 5);
    const first = await repartitionSessionEvents(ch.client, { floorBytes: 0, maxParts: 1 });
    expect(first.remaining.length).toBeGreaterThan(1);
    const rest = await repartitionSessionEvents(ch.client, { floorBytes: 0 });
    expect(rest.state).toBe("done");
    expect(first.remaining.map(p => p.part)).toEqual(rest.copied.map(p => p.part));
  }, 60_000);

  // ---- Panel review of #367 ----
  const detached = async (table: string) => (await ch.client.queryJSON<{ name: string }>(
    `SELECT name FROM system.detached_parts WHERE database = 'tokenlayer' AND table = '${table}' ORDER BY name`)).map(r => r.name);
  const partOf = async (table: string, path: string) =>
    (await ch.client.exec(`SELECT DISTINCT _part FROM tokenlayer.${table} WHERE path = '${path}'`)).trim();
  const outcomeOf = (run: Promise<repartition.RepartitionReport>) => run.then(r => `state ${r.state}`, e => String(e));

  repartitionCase("P1: a detached archive part stops a resumed run, so its kept rows are not deleted with the table", async () => {
    expect((await repartitionSessionEvents(ch.client, { floorBytes: 0, maxParts: 0 })).state).toBe("partial"); // swap only
    await ch.client.exec(`ALTER TABLE tokenlayer.session_events_monthly DETACH PART '${await partOf("session_events_monthly", "undated")}'`);
    const [name] = await detached("session_events_monthly");
    const outcome = await outcomeOf(repartitionSessionEvents(ch.client, { floorBytes: 0 }));
    // Taken together, so a run that loses the part shows it: state done, and nothing left in detached/.
    expect({ outcome, detached: await detached("session_events_monthly") }).toEqual({
      outcome: expect.stringMatching(/1 detached part of session_events_monthly.*would delete/), detached: [name],
    });
    expect((await repartitionSessionEvents(ch.client, { floorBytes: 0, dryRun: true })).refusal).toMatch(/1 detached part of session_events_monthly/);
    await ch.client.exec(`ALTER TABLE tokenlayer.session_events_monthly ATTACH PART '${name}'`);
    expect((await repartitionSessionEvents(ch.client, { floorBytes: 0 })).state).toBe("done");
    expect(await finalRows()).toEqual(expected);
  }, 60_000);

  repartitionCase("P1: a detached part of the monthly table refuses before the exchange and changes nothing", async () => {
    await ch.client.exec(`ALTER TABLE tokenlayer.session_events DETACH PART '${await partOf("session_events", "undated")}'`);
    expect((await repartitionSessionEvents(ch.client, { floorBytes: 0, dryRun: true })).refusal).toMatch(/1 detached part of session_events\b.*would delete/);
    expect(await outcomeOf(repartitionSessionEvents(ch.client, { floorBytes: 0 }))).toMatch(/1 detached part of session_events\b.*nothing changed/);
    expect(await tables()).toEqual([{ name: "session_events", partition_key: "toYYYYMM(ts)" }]);
    expect(await detached("session_events")).toHaveLength(1);
  }, 60_000);

  repartitionCase("P1: a part detached during the run keeps the archive table", async () => {
    // The last part's DROP detaches it instead, as if it had left the active set on its own while the run went on.
    const detaching = new Proxy(ch.client, {
      get(target, prop, receiver) {
        if (prop !== "exec") return Reflect.get(target, prop, receiver);
        return async (sql: string, o?: { queryId?: string; signal?: AbortSignal }) => {
          const last = / DROP PART '/.test(sql) && Number(await target.exec(
            "SELECT count() FROM system.parts WHERE database = 'tokenlayer' AND table = 'session_events_monthly' AND active AND rows > 0")) === 1;
          return target.exec(last ? sql.replace(" DROP PART ", " DETACH PART ") : sql, o);
        };
      },
    });
    const outcome = await outcomeOf(repartitionSessionEvents(detaching, { floorBytes: 0 }));
    expect({ outcome, detached: (await detached("session_events_monthly")).length }).toEqual({
      outcome: expect.stringMatching(/1 detached part of session_events_monthly.*archive table is kept/), detached: 1,
    });
  }, 60_000);

  repartitionCase("P2: a copy whose request fails on the client is killed on the server before the run throws", async () => {
    await freshMonthly(() => bulk(ch, 20_000));
    // The server's INSERT cannot end by itself; only the client's request is lost, once the server runs it.
    const cutOff = endlessCopies(10_000, async running => {
      running.catch(() => {});
      if (!await untilCopyRuns(ch)) throw new Error("the copy never ran");
      throw new Error("socket closed unexpectedly");
    });
    try {
      const outcome = await outcomeOf(repartitionSessionEvents(cutOff, { floorBytes: 0, watchMs: 100 }));
      expect({ outcome, running: await runningCopies(ch) }).toEqual({ outcome: expect.stringMatching(/socket closed unexpectedly/), running: 0 });
    } finally {
      await ch.client.exec("KILL QUERY WHERE startsWith(query_id, 'r12-') SYNC").catch(() => {}); // 26.11 throws when none runs
    }
    expect(await archiveCount()).toBe(20_000);
    expect(await liveCount()).toBeLessThan(20_000);
  }, 60_000);

  repartitionCase("P4: only the copy turns off fetch's idle timeout, which would cut off a day that copies in silence for over 5 minutes", async () => {
    const sent: { copy: boolean; timeout: unknown }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = Object.assign((input: Parameters<typeof fetch>[0], init?: BunFetchRequestInit) => {
      sent.push({ copy: String(input).includes("query_id=r12-"), timeout: init?.timeout });
      return realFetch(input, init);
    }, { preconnect: realFetch.preconnect });
    try {
      expect((await repartitionSessionEvents(ch.client, { floorBytes: 0 })).state).toBe("done");
    } finally {
      globalThis.fetch = realFetch;
    }
    const timeouts = (copy: boolean) => [...new Set(sent.filter(s => s.copy === copy).map(s => s.timeout))];
    expect({ copies: timeouts(true), others: timeouts(false) }).toEqual({ copies: [false], others: [undefined] });
  }, 60_000);

  repartitionCase("P3: a rerun after a crash between the archive's drop and the reset clears the window settings", async () => {
    expect((await repartitionSessionEvents(ch.client, { floorBytes: 0 })).state).toBe("done");
    const engine = async () => (await ch.client.exec("SELECT engine_full FROM system.tables WHERE database = 'tokenlayer' AND name = 'session_events'")).trim();
    const clean = await engine();
    await ch.client.exec("ALTER TABLE tokenlayer.session_events MODIFY SETTING old_parts_lifetime = 10, fsync_after_insert = 1, min_compressed_bytes_to_fsync_after_merge = 1");
    expect(await engine()).toMatch(/old_parts_lifetime = 10/);
    const dry = await repartitionSessionEvents(ch.client, { floorBytes: 0, dryRun: true });
    expect(dry.actions?.join("\n")).toMatch(/RESET SETTING old_parts_lifetime/);
    expect(await engine()).toMatch(/old_parts_lifetime = 10/); // the dry run changed nothing
    expect((await repartitionSessionEvents(ch.client, { floorBytes: 0 })).state).toBe("already-daily");
    expect(await engine()).toBe(clean);
  }, 60_000);

  bulkCopyCase("S6: the watchdog kills at the floor plus a margin, before the floor itself breaks", async client => {
    const floorBytes = 2 ** 40;
    const report = await repartitionSessionEvents(client, {
      floorBytes, freeBytes: lowWhileCopying(async () => floorBytes + 2 ** 30), watchMs: 100,
    });
    expect(report.state).toBe("partial");
    expect(report.stopped).toMatch(/kill margin/);
  });

  // Hold every row until the watchdog kills the copy. A delayed first check cannot miss it.
  async function watchCopy(lose: number, low: () => Promise<number>, killConfirmMs?: number) {
    await freshMonthly(() => bulk(ch, 20_000));
    const kills = { intercepted: 0, forwarded: 0 };
    const client = new Proxy(endlessCopies(0), {
      get(target, prop, receiver) {
        if (prop !== "exec") return Reflect.get(target, prop, receiver);
        return (sql: string, options?: Parameters<ClickHouse["exec"]>[1]) => {
          if (/^\s*KILL QUERY /.test(sql)) {
            if (kills.intercepted < lose) {
              kills.intercepted++;
              return Promise.resolve("");
            }
            kills.forwarded++;
          }
          return target.exec(sql, options);
        };
      },
    });
    try {
      const outcome = await repartitionSessionEvents(client, {
        floorBytes: 2 ** 40, freeBytes: lowWhileCopying(low), watchMs: 100, killConfirmMs,
      }).then(report => ({ report }), error => ({ error: String(error) }));
      // A failed INSERT can also trigger an unconfirmed kill. Losing every KILL must leave a live copy.
      expect(await runningCopies(ch)).toBe(lose === Infinity ? 1 : 0);
      return { outcome, kills };
    } finally {
      await ch.client.exec("KILL QUERY WHERE startsWith(query_id, 'r12-') SYNC").catch(() => {}); // 26.11 throws when none runs
      expect(await runningCopies(ch)).toBe(0);
    }
  }

  repartitionCase("S7: free disk that cannot be read counts as unsafe and kills the copy", async () => {
    const { outcome, kills } = await watchCopy(0, async () => { throw new Error("memory limit (total) exceeded"); });
    if ("error" in outcome) throw new Error(outcome.error);
    const { report } = outcome;
    expect(report.state).toBe("partial");
    expect(report.stopped).toMatch(/could not be read 3 times/);
    expect(kills.forwarded).toBeGreaterThan(0);
    expect(await liveCount("startsWith(path, 'bulk-')")).toBeLessThan(20000);
  }, 60_000);

  repartitionCase("S7: a KILL that did nothing is re-issued until the copy is gone", async () => {
    const { outcome, kills } = await watchCopy(1, async () => 0);
    if ("error" in outcome) throw new Error(outcome.error);
    const { report } = outcome;
    expect(report.state).toBe("partial");
    expect(kills.intercepted).toBe(1);
    expect(kills.forwarded).toBeGreaterThan(0);
    expect(await liveCount("startsWith(path, 'bulk-')")).toBeLessThan(20000);
  }, 60_000);

  repartitionCase("S7: a kill that cannot be confirmed stops the run loudly", async () => {
    const { outcome, kills } = await watchCopy(Infinity, async () => 0, 300);
    expect(outcome).toEqual({ error: expect.stringMatching(/not confirmed.*may still be writing/) });
    expect(kills.intercepted).toBeGreaterThan(0);
    expect(kills.forwarded).toBe(0);
    expect(await archiveCount("startsWith(path, 'bulk-')")).toBe(20000);
  }, 60_000);

  repartitionCase("S9: no swap while a shipper runs a client that cannot write over 100 days at once", async () => {
    const shipperCheck = async () => ["M4 (macbook-pro): old client"];
    await expect(repartition.repartitionSessionEvents(ch.client, { floorBytes: 0, shipperCheck })).rejects.toThrow(/shippers not ready.*M4.*nothing changed/);
    expect(await tables()).toEqual([{ name: "session_events", partition_key: "toYYYYMM(ts)" }]);
    const plan = await repartition.repartitionSessionEvents(ch.client, { floorBytes: 0, shipperCheck, dryRun: true });
    expect(plan.refusal).toMatch(/shipper not ready: M4/);
  }, 60_000);

  repartitionCase("S10: the back-out renames the daily table unmistakably and its copy-back restores every row", async () => {
    expect((await repartitionSessionEvents(ch.client, { floorBytes: 0, maxParts: 1 })).state).toBe("partial");
    // Shipped during the window: only the daily table has it.
    await insert(ch, "session_events", [row("window-row", "codex", "now64(3, 'UTC') - INTERVAL 1 DAY", "now64(3, 'UTC')")]);
    for (const sql of repartition.BACK_OUT_SQL) await ch.client.exec(sql);
    expect(await tables()).toEqual([
      { name: "session_events", partition_key: "toYYYYMM(ts)" },
      { name: "session_events_daily_backed_out", partition_key: "toYYYYMMDD(ts)" },
    ]);
    // Before the first day: no insert that resolved the daily table before the back-out is still running.
    expect(await ch.client.queryJSON(repartition.SESSION_INSERTS_SQL)).toEqual([]);
    const days = await ch.client.queryJSON<{ day: string; bytes: string }>(repartition.COPY_BACK_DAYS_SQL);
    expect(days.length).toBeGreaterThan(0);
    for (const { day } of days) {
      const step = repartition.copyBackSQL(day);
      await ch.client.exec(step.insert);
      expect((await ch.client.exec(step.check)).trim()).toBe("0");
      await ch.client.exec(step.drop);
    }
    expect(await ch.client.queryJSON(repartition.COPY_BACK_DAYS_SQL)).toEqual([]);
    await ch.client.exec(`DROP TABLE ${repartition.BACKED_OUT} SYNC`);
    // The restored monthly table may still hold the expired row (its TTL merge has not run yet); every kept row is back.
    expect(await finalRows()).toEqual(expect.arrayContaining([...expected, { path: "window-row", harness: "codex" }]));
    expect((await ch.client.exec("SELECT sum(raw_has_message) + countIf(raw = '') FROM tokenlayer.session_events")).trim()).toBe("0");
  }, 60_000);
});

traceFileTiming(import.meta.path);
