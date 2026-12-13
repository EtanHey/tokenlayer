import { afterAll, expect } from "bun:test";
import { historySQL, meterRequestsSQL } from "../../src/dashboard/overview";
import { routingActivity } from "../../src/fable/history";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { applySchema } from "../../src/lib/schema";
import { beforeAll, test } from "../support/clickhouse-gate";

let ch: LocalClickHouse;
let now: number;
const credential = "abcdefabcdefabcd";

beforeAll(async () => {
  ch = await startLocalClickHouse({ prepare: applySchema });
  now = Date.now();
  const request = {
    credential, ts: new Date(now - 5000).toISOString().replace("T", " ").replace("Z", ""),
    provider: "claude", model: "claude-fable-5", execution_id: "first", session_id: "bound",
  };
  // Distinct insert tokens simulate a replay after the original token expires.
  await ch.client.exec("SYSTEM STOP MERGES tokenlayer.proxy_usage");
  await ch.client.insert("proxy_usage", [
    request, { ...request, execution_id: "second", model: "claude-opus", session_id: "" },
  ], "batch");
  await ch.client.insert("proxy_usage", [request], "replay");
  const [raw] = await ch.client.queryJSON("SELECT count() AS n FROM tokenlayer.proxy_usage");
  expect(Number(raw?.n)).toBe(3);
}, 40_000);
afterAll(async () => { await ch?.stop(); });

test("meter counts retain both executions but count the replayed Fable request once", async () => {
  const cutoff = now - 10_000;
  const sql = meterRequestsSQL([{ credential, weekly: cutoff, fable: cutoff }], now)!;
  const rows = await ch.client.queryJSON(sql);
  expect(rows.map(r => [Number(r.weekly_requests), Number(r.fable_requests)])).toEqual([[2, 1]]);
});

test("hourly history counts each execution once before merges", async () => {
  const rows = await ch.client.queryJSON(historySQL);
  expect(rows.map(r => Number(r.requests))).toEqual([2]);
});

test("routing activity counts the bound request once before merges", async () => {
  // Observe the real aggregate before routingActivity reduces it to presence.
  const counts: number[] = [];
  await routingActivity({
    async queryJSON<T>(sql: string, options?: AbortSignal | { signal?: AbortSignal }) {
      const rows = await ch.client.queryJSON<T & { bound: number }>(sql, options);
      counts.push(...rows.map(r => Number(r.bound)));
      return rows;
    },
  })([]);
  expect(counts).toEqual([1]);
});
