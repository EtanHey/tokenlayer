// What the average weeks cost the store, before (main) and after, on invented rows in a throwaway ClickHouse of the size the docs name: one Claude
// reading per 10 s for two accounts over 60 days (docs/dashboard-data.md), 11.1 M session rows over 30 days
// (docs/telemetry.md), one vendor reading a minute. From the repo root: bun docs/proof/limits-average/cost.ts
// Needs main in the git-ignored .local folder: mkdir -p .local/proof-base && git archive bbbe72bf | tar -x -C .local/proof-base
import { resolve } from "node:path";
import { createHandler } from "../../../src/dashboard/server";
import { labelHash } from "../../../src/lib/hash";
import { startLocalClickHouse } from "../../../src/lib/local-clickhouse";
import { applySchema } from "../../../src/lib/schema";

const DAY = 864e5, SESSIONS = 370_000, today = Math.floor(Date.now() / DAY) * DAY, since = (days: number) => `fromUnixTimestamp64Milli(${today - days * DAY})`;
const local = await startLocalClickHouse({ queryLog: true, prepare: applySchema }), ch = local.client;
try {
  // A week from 100% to about 20%, in whole percents; the reset is the week's end.
  const week = (at: string) => `intDiv(toUnixTimestamp64Milli(${at}), 604800000)`, used = (at: string) => `round(80 * (toUnixTimestamp64Milli(${at}) % 604800000) / 604800000)`;
  for (const id of ["a", "b"]) await ch.exec(`INSERT INTO tokenlayer.proxy_usage (ts, execution_id, hub, credential, provider, ratelimit, ingested_at)
    SELECT ${since(60)} + toIntervalSecond(number * 10) AS t, concat('${id}', toString(number)), 'it', '${labelHash(id)}', 'claude',
    map('anthropic-ratelimit-unified-7d-utilization', toString(${used("t")} / 100), 'anthropic-ratelimit-unified-7d-reset', toString((${week("t")} + 1) * 604800),
      'anthropic-ratelimit-unified-7d_oi-utilization', toString(${used("t")} / 200), 'anthropic-ratelimit-unified-7d_oi-reset', toString((${week("t")} + 1) * 604800)), t + toIntervalSecond(5)
    FROM numbers(${60 * 8640}) WHERE t < now64(3)`);
  await ch.exec(`INSERT INTO tokenlayer.vendor_usage (vendor, observed_at, pct, window, reset_at)
    SELECT vendor, ${since(29)} + toIntervalMinute(number) AS t, ${used("t")}, '7d', fromUnixTimestamp64Milli((${week("t")} + 1) * 604800000)
    FROM numbers(${30 * 1440}) ARRAY JOIN ['codex', 'cursor', 'antigravity-gemini-weekly', 'antigravity-other-weekly', 'antigravity-gemini-5h', 'antigravity-other-5h'] AS vendor WHERE t < now64(3)`);
  // One session row in thirty carries Codex's own level.
  for (let day = 29; day >= 0; day--) await ch.exec(`INSERT INTO tokenlayer.session_events (machine, harness, path, generation, byte_offset, content_hash, ts, type, role, raw)
    SELECT if(number % 2, 'one', 'two'), 'codex', concat('/invented/', toString(number % 300)), 'g', number, hex(cityHash64(number, ${day})), ${since(day)} + toIntervalMillisecond(number * ${Math.floor(DAY / SESSIONS)}) AS t,
    if(number % 30, 'message', 'event_msg'), if(number % 30, 'user', 'token_count'),
    if(number % 30, '{}', concat('{"payload":{"rate_limits":{"primary":{"window_minutes":10080,"used_percent":', toString(${used("t")}), '}}}}')) FROM numbers(${SESSIONS})`);
  for (const table of ["proxy_usage", "vendor_usage", "session_events"]) console.log(table, Number((await ch.exec(`SELECT count() FROM tokenlayer.${table}`)).trim()).toLocaleString("en"), "rows");

  let ids: string[] = [];
  const asked = { queryJSON: <T>(sql: string, o?: any) => { const queryId = "cost-" + crypto.randomUUID(); ids.push(queryId);
    return ch.exec(sql + " FORMAT JSONEachRow", { queryId, signal: o?.signal }).then((text) => text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as T)); } };
  const { createHandler: main } = await import(resolve(".local/proof-base/src/dashboard/server.ts")) as { createHandler: typeof createHandler };
  const make = (of: typeof createHandler) => of({ logins: ["fixture"], origin: "https://dash.test", secret: "fixture", path: "/nonexistent-limits/state.json", ch: asked as any,
    hub: { observations: async () => ["a", "b"].map((id) => ({ id, auth_index: id })) } as any });
  const run = async (name: string, handler: ReturnType<typeof make>, query = "") => {
    ids = [];
    const start = performance.now(), r = await handler(new Request("https://dash.test/api/limits" + query, { headers: { "Tailscale-User-Login": "fixture" } })), body = Buffer.from(await r.arrayBuffer()), ms = performance.now() - start;
    if (r.status !== 200) throw Error(`${name}: ${r.status} ${body}`);
    await tell(`${name}: ${ms.toFixed(0)} ms, answer ${body.length} B, ${Bun.gzipSync(body).length} B gzip`, ids);
  };
  const tell = async (name: string, ids: string[]) => {
    await ch.exec("SYSTEM FLUSH LOGS");
    const [q] = ids.length ? await ch.queryJSON<any>(`SELECT count() AS n, sum(read_rows) AS rows, sum(read_bytes) AS bytes, sum(result_rows) AS result, max(memory_usage) AS memory, arraySort(x -> -x.2, groupArray((extract(query, 'FROM tokenlayer\\\\.(\\\\w+)'), query_duration_ms, read_rows))) AS each
      FROM system.query_log WHERE type = 'QueryFinish' AND query_id IN (${ids.map((x) => `'${x}'`).join()})`) : [{ n: 0, rows: 0, bytes: 0, result: 0, memory: 0, each: [] }];
    console.log(`${name}: ${q.n} questions, ${Number(q.rows).toLocaleString("en")} rows read (${(q.bytes / 1e6).toFixed(0)} MB), ${Number(q.result).toLocaleString("en")} returned, largest ${(q.memory / 1e6).toFixed(0)} MB`);
    console.log("   " + q.each.map((e: any) => `${e[0]} ${e[1]} ms / ${Number(e[2]).toLocaleString("en")}`).join("; "));
  };
  for (const round of [1, 2, 3]) {
    console.log("\nround " + round); // each starts with nothing kept
    await run("main: the first answer", make(main));
    const handler = make(createHandler);
    await run("now: the first answer, before the average", handler);
    // Behind it: `ids` goes on to collect what is asked until no newer answer is on its way.
    ids = [];
    const start = performance.now();
    while ((await handler(new Request("https://dash.test/api/limits", { headers: { "Tailscale-User-Login": "fixture" } }))).headers.has("X-Tokenlayer-Pending")) await Bun.sleep(20);
    const ms = performance.now() - start, behind = ids;
    await run("now: the answer with it", handler);
    await tell(`behind the first answer, ready after ${ms.toFixed(0)} ms`, behind);
    await run("now: a step back in time after it", handler, "?before=" + (today - 2 * DAY));
  }
} finally { await local.stop(); }
