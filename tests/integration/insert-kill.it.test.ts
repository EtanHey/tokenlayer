import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { burnSQL as ratchetBurnSQL } from "../../ratchet/burn";
import { LIVE_QUERY_SQL, shipperLagSQL } from "../../ratchet/live-sql";
import { sessionsSQL } from "../../src/dashboard/advice";
import { agentsNowSQL, agentsSpanSQL, historySQL, paceSQL, spendSpanSQL } from "../../src/dashboard/overview";
import { burnSQL, metricsSQL } from "../../src/dashboard/server";
import { claudeUseSQL } from "../../src/dashboard/tools";
import { drainOnce } from "../../src/drain/drain";
import { mapUsageRecord } from "../../src/drain/record";
import { Spool } from "../../src/drain/spool";
import { claudeLiveSQL } from "../../src/forecast/history";
import { startLocalClickHouse } from "../../src/lib/local-clickhouse";
import { applySchema } from "../../src/lib/schema";
import { shipOnce } from "../../src/ship/ship";
import { useSql } from "../../src/usage/use";
import { buildRollupSQL } from "../../src/usage-daily/rollup";
import fixture from "../fixtures/usage-queue.json";
import { test } from "../support/clickhouse-gate";
import { startKillableClickHouse } from "../support/killable-clickhouse";

// ClickHouse writes an insert's token before it commits the part (ClickHouse issue 122275). After a kill between the two,
// a retry with that token is answered OK and stores nothing, and both writers then forget the rows.

const at = new Date(Date.now() - 10 * 60_000).toISOString();
const partition = at.slice(0, 10).replaceAll("-", "");

function sessionFolder() {
  const dir = mkdtempSync(join(tmpdir(), "tokenlayer-kill-ship-")), root = join(dir, "projects");
  mkdirSync(root);
  const turn = (id: string, output: number) => JSON.stringify({ type: "assistant", timestamp: at, sessionId: "synthetic", cwd: "/x/repo",
    entrypoint: "cli", message: { id, role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 5, output_tokens: output } } });
  writeFileSync(join(root, "session.jsonl"), `${turn("a", 7)}\n${turn("b", 11)}\n`);
  return { dir, roots: [{ kind: "claude" as const, dir: root }], statePath: join(dir, "state.json") };
}

test("ship: rows of an insert that a kill cut off before its commit are there after the retry", async () => {
  const ch = await startKillableClickHouse(), files = sessionFolder();
  const ship = () => shipOnce({ machine: "m1", roots: files.roots, statePath: files.statePath, clickhouse: ch.client, rateBytesPerSec: 0 });
  try {
    await applySchema(ch.client);
    await ch.blockCommits("session_events", partition);
    await expect(ship()).rejects.toThrow("ship failed for some files");
    await ch.killAndRestart();
    expect((await ship()).lines).toBe(2); // ClickHouse said OK and the saved position moved on
    expect((await ship()).lines).toBe(0);
    expect(await ch.client.queryJSON("SELECT message_id FROM tokenlayer.session_events ORDER BY byte_offset"))
      .toEqual([{ message_id: "a" }, { message_id: "b" }]);
  } finally { await ch.stop(); rmSync(files.dir, { recursive: true, force: true }); }
}, 60_000);

test("drain: rows of an insert that a kill cut off before its commit are there after the retry", async () => {
  const ch = await startKillableClickHouse(), dir = mkdtempSync(join(tmpdir(), "tokenlayer-kill-drain-"));
  const pages = [[{ ...fixture[0], timestamp: at, execution_id: "first" }, { ...fixture[0], timestamp: at, execution_id: "second" }]];
  const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(pages.shift() ?? []) });
  const spool = new Spool(dir), errors: unknown[] = [];
  const drain = () => drainOnce({ hubUrl: `http://127.0.0.1:${hub.port}`, mgmtKey: "k", hub: "m1", clickhouse: ch.client, spool, onInsertError: e => errors.push(e) });
  try {
    await applySchema(ch.client);
    await ch.blockCommits("proxy_usage", partition.slice(0, 6));
    expect(await drain()).toMatchObject({ drained: 2, inserted: 0, spooled: 2 });
    expect(errors).toHaveLength(1);
    await ch.killAndRestart();
    expect(await drain()).toMatchObject({ inserted: 2, spooled: 0 }); // ClickHouse said OK and the spool let go
    expect(await ch.client.queryJSON("SELECT execution_id FROM tokenlayer.proxy_usage ORDER BY execution_id"))
      .toEqual([{ execution_id: "first" }, { execution_id: "second" }]);
  } finally { hub.stop(true); await ch.stop(); rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

test("a batch stored twice changes no reader before a merge", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  // Straddle two UTC partitions, keeping both inside the first-ingest view's real 24h window.
  const clock = new Date();
  const now = clock.setUTCHours(24, 5, 0, 0);
  const atMidnight = (sql: string) => sql.replaceAll("now64(3)", `fromUnixTimestamp64Milli(${now}, 'UTC')`)
    .replaceAll("now()", `toDateTime(${now / 1000}, 'UTC')`);
  try {
    for (const table of ["session_events", "proxy_usage", "session_first_ingest"]) await ch.client.exec(`SYSTEM STOP MERGES tokenlayer.${table}`);
    const headers = { "Anthropic-Ratelimit-Unified-7d-Utilization": ["0.42"], "Anthropic-Ratelimit-Unified-5h-Utilization": ["0.1"],
      "Anthropic-Ratelimit-Unified-7d-Reset": [String(Math.trunc(now / 1000) + 86_400)] };
    const requests = [1, 2, 3].map(i => ({ ...mapUsageRecord({ ...fixture[0], execution_id: `e${i}`, session_id: "synthetic",
      timestamp: new Date(now - i * 60_000).toISOString(), response_headers: headers }, { hub: "m1" }) }));
    const event = (i: number, more: { harness?: string; [key: string]: unknown }) => ({ machine: "m1", harness: "claude", path: "/synthetic/.codex/sessions/s.jsonl", generation: "g", byte_offset: i,
      content_hash: `h${i}`, line_bytes: 10, ts: new Date(now - (10 - i) * 60_000).toISOString().replace("T", " ").replace("Z", ""),
      session_id: more.harness ?? "synthetic", project: "repo", cwd: "/x/repo", model: "claude-opus-5-5", ...more });
    const total = (n: number) => JSON.stringify({ payload: { info: { total_token_usage: { output_tokens: n }, last_token_usage: { output_tokens: n } } } });
    const events = [
      event(1, { type: "user", role: "user", raw: '{"message":1}' }),
      event(2, { type: "assistant", role: "assistant", message_id: "a", input_tokens: 5, output_tokens: 7, raw: '{"message":1}' }),
      event(3, { type: "assistant", role: "assistant", message_id: "a", input_tokens: 5, output_tokens: 7, raw: '{"message":1}' }),
      event(4, { harness: "codex", type: "event_msg", role: "token_count", output_tokens: 9, raw: total(9) }),
      event(5, { harness: "codex", type: "event_msg", role: "token_count", output_tokens: 11, raw: total(20) }),
      event(6, { harness: "kiro", type: "kiro:usage_summary", role: "", credits: 1.5, raw: "{}" }),
    ];
    // One harness and folder per session here; which one sessionsSQL picks from several is checked at the end.
    for (const id of new Set(events.map(e => e.session_id))) {
      expect(new Set(events.filter(e => e.session_id === id).map(e => [e.harness, e.project, e.cwd].join("|"))).size).toBe(1);
    }
    // Every view, and the queries that count, sum or take a level from the two tables. Those that add up need FINAL.
    const readers: Record<string, string> = {
      requests: "SELECT * EXCEPT ingested_at FROM tokenlayer.v_requests ORDER BY execution_id",
      meta: "SELECT * EXCEPT ingested_at FROM tokenlayer.v_session_events_meta ORDER BY byte_offset",
      context: "SELECT * EXCEPT ingested_at FROM tokenlayer.v_session_events_context ORDER BY byte_offset",
      daily: "SELECT * FROM tokenlayer.v_sessions_daily ORDER BY ALL",
      compare: "SELECT * FROM tokenlayer.v_provider_usage_compare ORDER BY ALL",
      firstIngest: "SELECT machine, ts, content_hash, min(first_ingested_at) AS first FROM tokenlayer.session_first_ingest GROUP BY ALL ORDER BY ALL",
      rollup: buildRollupSQL(), use: `SELECT * FROM (${useSql(now)}) ORDER BY v`,
      liveQuery: LIVE_QUERY_SQL, shipperLag: shipperLagSQL(), ratchetBurn: ratchetBurnSQL(Math.trunc(now / 1000)).replace(/\s*FORMAT JSONEachRow\s*$/, ""),
      sessions: sessionsSQL(3), agentsNow: agentsNowSQL, agents: agentsSpanSQL("7d"), spend: spendSpanSQL("30d"),
      pace: paceSQL(3), paceWeek: paceSQL(168), history: historySQL, burn: burnSQL, metrics: metricsSQL("48h"), claudeUse: claudeUseSQL,
      forecast: claudeLiveSQL(now - 86_400_000, now + 60_000),
    };
    const store = async () => { await ch.client.insert("proxy_usage", requests, "same"); await ch.client.insert("session_events", events, "same"); };
    const copies = async () => (await ch.client.queryJSON("SELECT (SELECT count() FROM tokenlayer.proxy_usage) AS requests, (SELECT count() FROM tokenlayer.session_events) AS events"))[0];
    // As sorted text: not every reader has an ORDER BY.
    const read = async (): Promise<Record<string, string[]>> => Object.fromEntries(await Promise.all(Object.entries(readers).map(async ([name, sql]) =>
      [name, (await ch.client.queryJSON(atMidnight(sql))).map(row => JSON.stringify(row)).sort()] as const)));
    await store();
    const once = await read();
    expect(Object.entries(once).filter(([, rows]) => !rows.length).map(([name]) => name)).toEqual([]);
    expect(await copies()).toEqual({ requests: 3, events: 6 });
    await store();
    expect(await copies()).toEqual({ requests: 6, events: 12 });
    expect(await read()).toEqual(once);
    expect(JSON.parse(once.sessions[0])).toMatchObject({ machine: "m1", harness: "claude", project: "repo", cwd: "/x/repo" });
    // One session on both Macs: equal timestamps, with the latest populated project and cwd on different rows.
    await ch.client.insert("session_events", [
      event(7, { project: "new", cwd: "" }),
      event(8, { machine: "m4", harness: "codex", session_id: "synthetic", project: "", cwd: "/new" }),
      event(8, { machine: "m1", harness: "kiro", session_id: "synthetic", project: "", cwd: "/other" }),
    ]);
    // Force both partition orders, even when the scheduler happens to return the same part first.
    for (const order of ["ASC", "DESC"]) {
      const sql = readers.sessions.replace("FROM tokenlayer.session_events",
        `FROM (SELECT * FROM tokenlayer.session_events ORDER BY ts ${order}, machine ${order})`);
      const rows = await ch.client.queryJSON(atMidnight(sql));
      expect(rows).toMatchObject([{ machine: "m4", harness: "codex", project: "new", cwd: "/new" }]);
    }
  } finally { await ch.stop(); }
}, 60_000);
