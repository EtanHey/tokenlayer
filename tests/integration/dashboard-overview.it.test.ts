import { afterAll, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { applySchema } from "../../src/lib/schema";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { createHandler } from "../../src/dashboard/server";
import { agents, agentsHourlySQL, agentsNowSQL, heartbeatSQL, paceSQL, historySQL, clockSQL, spendSQL }
  from "../../src/dashboard/overview";
import { fakeHub, state } from "../fable/fixtures";
import { beforeAll, test } from "../support/clickhouse-gate";

let ch: LocalClickHouse;
const dir = mkdtempSync(tmpdir() + "/dashboard-data-it-");
beforeAll(async () => { ch = await startLocalClickHouse({ queryLog: true, prepare: applySchema }); }, 40_000);
afterAll(async () => { await ch?.stop(); rmSync(dir, { recursive: true, force: true }); });
const at = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
let serial = 0;
function event(machine: string, session_id: string, ms: number, project: string) {
  return { machine, harness: "claude", path: `/s/${session_id}.jsonl`, generation: "g", byte_offset: ++serial,
    content_hash: "h" + serial, line_bytes: 1, ts: at(ms), session_id, project,
    cwd: "/workspace/" + project, type: "assistant", role: "assistant", raw: "{}" };
}
function request(session_id: string, ms: number, total_tokens: number) {
  return { ts: at(ms), execution_id: "e" + ++serial, request_id: "r" + serial, hub: "m1", credential: "c1",
    provider: "claude", model: "claude-opus-5-5", session_id, total_tokens };
}
const spendNow = async () => Object.fromEntries((await ch.client.queryJSON<any>(spendSQL))
  .map(r => [r.project, Number(r.tokens)]));

test("ASOF: X → Y → X within a minute preserves earlier attribution", async () => {
  // Keep fixtures inside the current IST week even when run just after Monday midnight.
  const [clock] = await ch.client.queryJSON<any>("SELECT toUnixTimestamp64Milli(now64(3)) AS now");
  const t = Number(clock.now) - 30_000;
  await ch.client.insert("session_events", [event("m1", "moves", t, "X"), event("m1", "moves", t + 10_000, "Y")]);
  await ch.client.insert("proxy_usage", [request("moves", t + 1000, 100), request("moves", t + 11_000, 200)]);
  const before = await spendNow();
  expect(before["/workspace/X"]).toBe(100);
  expect(before["/workspace/Y"]).toBe(200);
  await ch.client.insert("session_events", [event("m1", "moves", t + 20_000, "X")]);
  await ch.client.insert("proxy_usage", [request("moves", t + 21_000, 9)]);
  const after = await spendNow();
  expect(after["/workspace/X"]).toBe(109);
  expect(after["/workspace/Y"]).toBe(200);
});

test("ASOF never assigns a future folder, and includes context older than the week", async () => {
  const t = Date.now() - 1000;
  await ch.client.insert("session_events", [event("m1", "old-context", t - 9 * 86_400_000, "old"),
    event("m1", "future-context", t + 500, "future")]);
  await ch.client.insert("proxy_usage", [request("old-context", t, 7), request("future-context", t, 3)]);
  const result = await spendNow();
  expect(result["/workspace/old"]).toBe(7);
  expect(result["/workspace/future"]).toBeUndefined();
  expect(result["(session not shipped)"]).toBe(3);
});

test("agents count distinct sessions per Mac across 5 min, hour, day and heartbeat age", async () => {
  const now = Date.now();
  await ch.client.insert("session_events", [event("m4", "active", now - 60_000, "X"),
    event("m4", "active", now - 30_000, "X"), event("m4", "hour", now - 30 * 60_000, "X"),
    event("m4", "day", now - 3 * 3_600_000, "X")]);
  await ch.client.insert("ship_heartbeat", [{ machine: "m4", ts: at(now), ingested_at: at(now - 20_000),
    result: "ok", error_class: "", files: 1, lines: 1, bytes: 1, duration_ms: 1 }]);
  const [current, beats, hourly] = await Promise.all([agentsNowSQL, heartbeatSQL, agentsHourlySQL]
    .map(sql => ch.client.queryJSON<any>(sql)));
  const m4 = agents({ now, current, beats, hourly }).find(m => m.mac === "m4")!;
  expect([m4.running_now, m4.last_hour, m4.last_day, m4.heartbeat_age_s]).toEqual([1, 2, 3, 20]);
  expect(m4.hours).toHaveLength(168);
});

test("current week is bounded by Monday midnight in Asia/Jerusalem", async () => {
  const [w] = await ch.client.queryJSON<any>(`SELECT toUnixTimestamp64Milli(
    toDateTime64(toStartOfWeek(now64(3), 1, 'Asia/Jerusalem'), 3, 'Asia/Jerusalem')) AS start`);
  const start = Number(w.start);
  await ch.client.insert("session_events", [event("m1", "week-boundary", start - 60_000, "boundary")]);
  await ch.client.insert("proxy_usage", [request("week-boundary", start - 1, 9999), request("week-boundary", start, 11)]);
  expect((await spendNow())["/workspace/boundary"]).toBe(11);
});

test("query costs and real endpoint latency on 100k requests / 1m session events", async () => {
  await ch.client.exec(`INSERT INTO tokenlayer.session_events
    (machine, harness, path, generation, byte_offset, content_hash, ts, session_id, project, cwd, raw)
    SELECT if(number % 2 = 0, 'm1', 'm4'), 'claude', concat('/scale/', toString(number % 1000)), 'g',
      number, toString(number), now64(3) - toIntervalSecond(number % 604800),
      concat('scale-', toString(number % 1000)), 'scale', '/workspace/scale', '{}'
    FROM numbers(1000000)`);
  await ch.client.exec(`INSERT INTO tokenlayer.proxy_usage
    (ts, execution_id, credential, provider, model, session_id, total_tokens, ratelimit)
    SELECT now64(3) - toIntervalSecond(number % 604800), toString(number), 'scale', 'claude', 'claude-opus-5-5',
      concat('scale-', toString(number % 1000)), 100,
      map('anthropic-ratelimit-unified-7d-utilization', '0.5',
      'anthropic-ratelimit-unified-7d-reset', toString(toUnixTimestamp(now()) + 86400))
    FROM numbers(100000)`);
  const queries = { pace: paceSQL(), history: historySQL, agents_now: agentsNowSQL,
    agents_hourly: agentsHourlySQL, heartbeat: heartbeatSQL, clock: clockSQL, spend: spendSQL };
  for (const [name, sql] of Object.entries(queries)) {
    await ch.client.exec(sql + (sql.includes("SETTINGS") ? "," : " SETTINGS") + ` log_comment='dashboard-data-${name}'`);
  }
  await ch.client.exec("SYSTEM FLUSH LOGS");
  const metrics = await ch.client.queryJSON<any>(`SELECT log_comment, read_rows, query_duration_ms
    FROM system.query_log WHERE type = 'QueryFinish' AND startsWith(log_comment, 'dashboard-data-')
    ORDER BY log_comment`);
  console.log("DASHBOARD_QUERY_COST " + JSON.stringify(metrics));
  expect(metrics).toHaveLength(7);
  writeFileSync(dir + "/state", JSON.stringify(state()));
  const h = createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "test",
    path: dir + "/state", hub: fakeHub() as any, ch: ch.client });
  const begin = performance.now();
  const response = await h(new Request("https://dash.test/api/overview", { headers: { "Tailscale-User-Login": "owner" } }));
  const body = await response.json();
  const ms = performance.now() - begin;
  console.log("DASHBOARD_ENDPOINT_MS " + ms.toFixed(1));
  expect(response.status).toBe(200);
  expect(body.history.length).toBeGreaterThan(0);
  expect(body.spend.total).toBeGreaterThan(0);
  expect(ms).toBeLessThan(1000);
}, 60_000);
