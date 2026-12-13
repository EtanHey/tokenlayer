import { afterAll, expect } from "bun:test";
import { claudeLiveSQL, claudeSQL, type ClaudeRow } from "../../src/forecast/history";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { applySchema } from "../../src/lib/schema";
import { toClickHouseTime } from "../../src/lib/time";
import { beforeAll, test } from "../support/clickhouse-gate";

let ch: LocalClickHouse;
beforeAll(async () => { ch = await startLocalClickHouse({ prepare: applySchema }); }, 40_000);
afterAll(async () => { await ch?.stop(); });

test("weekly replay never dates either Claude meter before its first receipt across a replacement merge", async () => {
  const at = Date.now() - 120_000, first = at + 60_000, replay = at + 90_000;
  const row = {
    credential: "abcdefabcdefabcd", provider: "claude", execution_id: "a", ts: toClickHouseTime(at),
    latency_ms: 2_000, ratelimit: {
      "anthropic-ratelimit-unified-7d-utilization": "0.4",
      "anthropic-ratelimit-unified-7d_oi-utilization": "0.2",
    },
  };
  const read = async (cutoff: number) => (await ch.client.queryJSON<ClaudeRow>(claudeSQL(at, cutoff)))
    .map(r => [r.meter, Number(r.u), Number(r.available)]);
  const expected = (ms: number) => [["fable", 0.2, ms], ["weekly", 0.4, ms]];
  await ch.client.exec("SYSTEM STOP MERGES tokenlayer.proxy_usage");
  await ch.client.insert("proxy_usage", [{ ...row, ingested_at: toClickHouseTime(first) }], "original");
  await ch.client.insert("proxy_usage", [{ ...row, ingested_at: toClickHouseTime(replay) }], "replay");
  const receipts = async () => (await ch.client.queryJSON(
    "SELECT toUnixTimestamp64Milli(ingested_at) AS ms FROM tokenlayer.proxy_usage WHERE execution_id = 'a' ORDER BY ms"
  )).map(r => Number(r.ms));
  expect(await receipts()).toEqual([first, replay]);
  expect(await read(first - 1)).toEqual([]);
  expect(await read(first)).toEqual(expected(first));

  await ch.client.exec("SYSTEM START MERGES tokenlayer.proxy_usage");
  await ch.client.exec("OPTIMIZE TABLE tokenlayer.proxy_usage FINAL");
  expect(await receipts()).toEqual([replay]);
  expect(await read(first - 1)).toEqual([]);
  expect(await read(first)).toEqual([]);
  expect(await read(replay - 1)).toEqual([]);
  expect(await read(replay)).toEqual(expected(replay));
}, 40_000);

test("a Claude reading delayed ten minutes is absent at the five-minute origin", async () => {
  const at = Date.now() - 20 * 60_000, origin = at + 5 * 60_000, arrival = at + 10 * 60_000;
  await ch.client.insert("proxy_usage", [{
    credential: "abcdefabcdefabcd", provider: "claude", execution_id: "late", ts: toClickHouseTime(at),
    latency_ms: 2_000, ingested_at: toClickHouseTime(arrival),
    ratelimit: { "anthropic-ratelimit-unified-7d-utilization": "0.4" },
  }], "late");
  const read = async (sql: string) => (await ch.client.queryJSON<ClaudeRow>(sql))
    .map(r => Number(r.available) - at);
  expect(await read(claudeLiveSQL(at, origin))).toEqual([]);
  expect(await read(claudeSQL(at, origin))).toEqual([]);
  expect(await read(claudeSQL(at, arrival - 1))).toEqual([]);
  expect(await read(claudeSQL(at, arrival))).toEqual([arrival - at]);
  expect(await read(claudeLiveSQL(at, arrival + 1))).toEqual([arrival - at]);
}, 40_000);
