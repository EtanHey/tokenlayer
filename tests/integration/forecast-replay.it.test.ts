import { afterAll, expect } from "bun:test";
import { claudeSQL, type ClaudeRow } from "../../src/forecast/history";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { applySchema } from "../../src/lib/schema";
import { toClickHouseTime } from "../../src/lib/time";
import { beforeAll, test } from "../support/clickhouse-gate";

let ch: LocalClickHouse;
beforeAll(async () => { ch = await startLocalClickHouse({ prepare: applySchema }); }, 40_000);
afterAll(async () => { await ch?.stop(); });

test("weekly replay keeps both Claude meters at the original cutoff after a replacement merge", async () => {
  const at = Date.now() - 120_000, first = at + 17_000, replay = at + 90_000;
  const row = {
    credential: "abcdefabcdefabcd", provider: "claude", execution_id: "a", ts: toClickHouseTime(at),
    latency_ms: 2_000, ratelimit: {
      "anthropic-ratelimit-unified-7d-utilization": "0.4",
      "anthropic-ratelimit-unified-7d_oi-utilization": "0.2",
    },
  };
  const read = async (cutoff: number) => (await ch.client.queryJSON<ClaudeRow>(claudeSQL(at, cutoff)))
    .map(r => [r.meter, Number(r.u), Number(r.available)]);
  const expected = [["fable", 0.2, first], ["weekly", 0.4, first]];
  await ch.client.exec("SYSTEM STOP MERGES tokenlayer.proxy_usage");
  await ch.client.insert("proxy_usage", [{ ...row, ingested_at: toClickHouseTime(first) }], "original");
  await ch.client.insert("proxy_usage", [{ ...row, ingested_at: toClickHouseTime(replay) }], "replay");
  const receipts = async () => (await ch.client.queryJSON(
    "SELECT toUnixTimestamp64Milli(ingested_at) AS ms FROM tokenlayer.proxy_usage ORDER BY ms"
  )).map(r => Number(r.ms));
  expect(await receipts()).toEqual([first, replay]);
  expect(await read(first - 1)).toEqual([]);
  expect(await read(first)).toEqual(expected);

  await ch.client.exec("SYSTEM START MERGES tokenlayer.proxy_usage");
  await ch.client.exec("OPTIMIZE TABLE tokenlayer.proxy_usage FINAL");
  expect(await receipts()).toEqual([replay]);
  expect(await read(first)).toEqual(expected);
  expect(await read(replay)).toEqual(expected);
  expect(await read(first - 1)).toEqual([]);
}, 40_000);
