import { afterAll, expect } from "bun:test";
import { beforeAll, test } from "../support/clickhouse-gate";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { applySchema } from "../../src/lib/schema";
import { meterRequestsSQL } from "../../src/dashboard/overview";

let ch: LocalClickHouse;
beforeAll(async () => { ch = await startLocalClickHouse({prepare: applySchema}); }, 40_000);
afterAll(async () => { await ch?.stop(); });
test("one real aggregate counts each meter since its own observation, excluding other accounts and future requests", async () => {
  const now = Date.now(), old = now - 8 * 3_600_000;
  const a = "aaaaaaaaaaaaaaaa", b = "bbbbbbbbbbbbbbbb";
  const rows = [
    [a, old, "claude-fable-5-2"], // equal to observation is not since
    [a, old + 1, "claude-opus-5-5"],
    [a, old + 2, "claude-fable-5-2"],
    [a, now + 1, "claude-fable-5-2"], // beyond overview's reference clock
    [b, old + 2, "claude-sonnet-5-5"],
  ].map(([credential, ts, model], i) => ({credential, model, provider: "claude", hub: "fixture",
    ts: new Date(Number(ts)).toISOString().replace("T", " ").replace("Z", ""),
    execution_id: `held-${i}`, request_id: `held-${i}`}));
  await ch.client.insert("proxy_usage", rows);
  const sql = meterRequestsSQL([{credential:a, weekly:old, fable:old}, {credential:b, weekly:old + 2, fable:old}], now)!;
  const result = await ch.client.queryJSON<any>(sql);
  const by = Object.fromEntries(result.map(r => [r.credential, [Number(r.weekly_requests), Number(r.fable_requests)]]));
  expect(by[a]).toEqual([2, 1]);
  expect(by[b]).toEqual([0, 0]);
  expect(sql).toContain("max_execution_time=5");
  expect(meterRequestsSQL([], now)).toBeNull();
  expect(() => meterRequestsSQL([{credential:"' injected", weekly:old, fable:old}], now)).toThrow();
});
