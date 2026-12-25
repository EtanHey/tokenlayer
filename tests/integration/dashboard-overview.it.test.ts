import { afterAll, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { applySchema } from "../../src/lib/schema";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { createHandler } from "../../src/dashboard/server";
import { agents, agentsHourlySQL, agentsNowSQL, heartbeatSQL, paceSQL, historySQL, clockSQL, spendSQL }
  from "../../src/dashboard/overview";
import { sessionsSQL } from "../../src/dashboard/advice";
import { fakeHub, state } from "../fable/fixtures";
import { beforeAll, test } from "../support/clickhouse-gate";
import { spendFullReadSQL } from "../support/spend-full-read";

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
  expect(before["X"]).toBe(100);
  expect(before["Y"]).toBe(200);
  await ch.client.insert("session_events", [event("m1", "moves", t + 20_000, "X")]);
  await ch.client.insert("proxy_usage", [request("moves", t + 21_000, 9)]);
  const after = await spendNow();
  expect(after["X"]).toBe(109);
  expect(after["Y"]).toBe(200);
});

test("early requests use earliest bounded folder; absent context stays explicit", async () => {
  const [w] = await ch.client.queryJSON<any>(`SELECT toUnixTimestamp64Milli(
    toDateTime64(toStartOfWeek(now64(3), 1, 'Asia/Jerusalem'), 3, 'Asia/Jerusalem')) AS start`);
  const t = Date.now() - 1000;
  await ch.client.insert("session_events", [event("m1", "old-context", Number(w.start) - 60_000, "old"),
    event("m1", "future-context", t + 750, "later"), event("m1", "future-context", t + 500, "earliest")]);
  await ch.client.insert("proxy_usage", [request("old-context", t, 7), request("future-context", t, 3),
    request("missing-context", t, 5)]);
  const result = await spendNow();
  expect(result.old).toBe(7);
  expect(result.earliest).toBe(3);
  expect(result["(no folder recorded)"]).toBe(5);
});

test("out-of-order X → Y → X inserts preserve exact request-time attribution", async () => {
  const t = Date.now() - 30_000;
  await ch.client.insert("session_events", [event("m1", "unordered", t + 20_000, "unordered-X"),
    event("m1", "unordered", t, "unordered-X"), event("m1", "unordered", t + 10_000, "unordered-Y")]);
  await ch.client.insert("proxy_usage", [request("unordered", t + 1000, 13),
    request("unordered", t + 11_000, 17), request("unordered", t + 21_000, 19)]);
  const rows = await ch.client.queryJSON<any>(spendSQL);
  expect(Object.fromEntries(rows.map(r => [r.project, Number(r.tokens)]))).toMatchObject({"unordered-X": 32, "unordered-Y": 17});
});

test("spend rolls root and worktree cwd into one project without exposing paths", async () => {
  const t = Date.now() - 1000;
  await ch.client.insert("session_events", [
    {...event("m1", "repo-root", t, "tokenlayer"), cwd: "/workspace/repos/tokenlayer"},
    {...event("m1", "repo-tree", t, "tokenlayer"), cwd: "/workspace/.t3/worktrees/tokenlayer/worker"},
    event("m1", "empty-project", t, ""),
  ]);
  await ch.client.insert("proxy_usage", [request("repo-root", t + 100, 23), request("repo-tree", t + 100, 29),
    request("empty-project", t + 100, 31)]);
  const result = await spendNow();
  expect(result.tokenlayer).toBe(52);
  expect(result["(other)"]).toBe(31);
  const output = JSON.stringify(result);
  expect(output).not.toContain("/" + "Users/");
  expect(output).not.toContain("/.t3/");
  for (const project of Object.keys(result)) expect(project).not.toContain("/");
});

test("Top threads and Spend count tokens by Claude family with the hourly chart's model rules", async () => {
  const t = Date.now() - 100;
  const id = "family-bars";
  await ch.client.insert("session_events", [event("m1", id, t, id)]);
  const cases = [
    ["claude-fable-5-2", 100], ["claude-5-fable", 9], ["claude-fablelike", 6],
    ["CLAUDE-OPUS-4-8", 60], ["claude-3.5-sonnet", 30], ["claude-3-5-haiku-20241022", 15],
    ["my-opus-finetune", 11],
  ] as const;
  await ch.client.insert("proxy_usage", cases.map(([model, tokens]) => ({ ...request(id, t, tokens), model })));
  const familyTotals = { family_fable_tokens: 109, opus_tokens: 60, sonnet_tokens: 30, haiku_tokens: 15, other_tokens: 17 };
  for (const [sql, key, legacy] of [[sessionsSQL(3), "session_id", 106], [spendSQL, "project", 100]] as const) {
    const rows = await ch.client.queryJSON<Record<string, unknown>>(sql);
    const row = rows.find(r => r[key] === id);
    expect(row).toBeDefined();
    const totals = Object.fromEntries(Object.keys(familyTotals).map(k => [k, Number(row?.[k])]));
    expect(totals).toEqual(familyTotals);
    expect(Number(row?.tokens)).toBe(231);
    expect(Number(row?.fable_tokens)).toBe(legacy);
  }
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
  expect((await spendNow())["boundary"]).toBe(11);
});

test("bounded query costs and endpoint latency on 100k requests / 3m events / 300k beats", async () => {
  await ch.client.exec(`INSERT INTO tokenlayer.session_events
    (machine, harness, path, generation, byte_offset, content_hash, ts, session_id, project, cwd, raw)
    SELECT if(number % 2 = 0, 'm1', 'm4'), 'claude', concat('/scale/', toString(number % 6000)), 'g',
      number, toString(number), now64(3) - toIntervalSecond(number % 2592000),
      concat('scale-', toString(number % 6000)), 'scale', '/workspace/scale', '{}'
    FROM numbers(3000000)`);
  await ch.client.exec(`INSERT INTO tokenlayer.proxy_usage
    (ts, execution_id, credential, provider, model, session_id, total_tokens, ratelimit)
    SELECT now64(3) - toIntervalSecond(number % 3600), toString(number), 'scale', 'claude', 'claude-opus-5-5',
      concat('scale-', toString(number % 200)), 100,
      map('anthropic-ratelimit-unified-7d-utilization', '0.5',
      'anthropic-ratelimit-unified-7d-reset', toString(toUnixTimestamp(now()) + 86400))
    FROM numbers(100000)`);
  await ch.client.exec(`INSERT INTO tokenlayer.ship_heartbeat (machine, ts, ingested_at, result)
    SELECT if(number % 2 = 0, 'm1', 'm4'), now64(3) - toIntervalSecond(number * 9),
      now64(3) - toIntervalSecond(number * 9), 'ok' FROM numbers(300000)`);
  // Same synthetic dataset and attribution logic, with only the bounds removed for the before measurement.
  const heartbeatBound = `ingested_at >= now64(3) - INTERVAL 1 DAY AND `;
  const queries = { spend_full: spendFullReadSQL("week"),
    heartbeat_unbounded: heartbeatSQL.replace(heartbeatBound, ""), pace: paceSQL(), history: historySQL, agents_now: agentsNowSQL,
    agents_hourly: agentsHourlySQL, heartbeat: heartbeatSQL, clock: clockSQL, spend: spendSQL };
  for (const [name, sql] of Object.entries(queries)) {
    await ch.client.exec(sql + (sql.includes("SETTINGS") ? "," : " SETTINGS") + ` log_comment='dashboard-data-${name}'`);
  }
  await ch.client.exec("SYSTEM FLUSH LOGS");
  const metrics = await ch.client.queryJSON<any>(`SELECT log_comment, read_rows, query_duration_ms
    FROM system.query_log WHERE type = 'QueryFinish' AND startsWith(log_comment, 'dashboard-data-')
    ORDER BY log_comment`);
  console.log("DASHBOARD_QUERY_COST " + JSON.stringify(metrics));
  expect(metrics).toHaveLength(9);
  const reads = Object.fromEntries(metrics.map(r => [r.log_comment.replace("dashboard-data-", ""), Number(r.read_rows)]));
  // Almost no session here moves, so the read hardly touches session_events (its time bounds: dashboard/spans.test.ts).
  expect(reads.spend).toBeLessThan(reads.spend_full * 0.5);
  expect(reads.heartbeat).toBeLessThan(reads.heartbeat_unbounded * 0.5);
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
