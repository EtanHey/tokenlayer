import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { clickhouseBinary, startLocalClickHouse } from "../../src/lib/local-clickhouse";
import { applySchema } from "../../src/lib/schema";

const ddl = "SHOW CREATE TABLE tokenlayer.session_events";

for (const read of [1, 2]) {
  test.skipIf(!clickhouseBinary())(`sorting-key read ${read} fails without exchanging a healthy session table`, async () => {
    const local = await startLocalClickHouse({ prepare: applySchema });
    try {
      const ch = local.client;
      const before = await ch.exec(ddl);
      expect(before).toContain("TTL toDateTime(ts)");
      const failure = new Error("lost connection reading sorting key");
      const query = ch.queryJSON.bind(ch);
      let reads = 0;
      ch.queryJSON = async <T>(sql: string) => {
        if (sql.startsWith("SELECT sorting_key") && ++reads === read) throw failure;
        return query<T>(sql);
      };
      const exec = ch.exec.bind(ch);
      let exchanges = 0;
      ch.exec = async (sql) => {
        if (sql.startsWith("EXCHANGE TABLES tokenlayer.session_events ")) exchanges++;
        return exec(sql);
      };
      const result = await applySchema(ch).catch(error => error);
      expect({ exchanges, unchanged: await ch.exec(ddl) === before }).toEqual({ exchanges: 0, unchanged: true });
      expect(result).toBe(failure);
    } finally { await local.stop(); }
  }, 40_000);
}

test.skipIf(!clickhouseBinary())("a legacy session table gets retention after exchange", async () => {
  const local = await startLocalClickHouse();
  try {
    const ch = local.client;
    await ch.exec("CREATE DATABASE tokenlayer");
    const sql = readFileSync(new URL("../../schema/004_session_events.sql", import.meta.url), "utf8");
    await ch.exec(sql.replaceAll("byte_offset, content_hash)", "byte_offset)"));
    await applySchema(ch);
    expect((await ch.exec("EXISTS TABLE tokenlayer.session_events_pre_content_hash")).trim()).toBe("1");
    expect(await ch.exec(ddl)).toContain("TTL toDateTime(ts)");
  } finally { await local.stop(); }
}, 40_000);
