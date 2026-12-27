// What the Spend page costs the store and the wire, before and after, on invented rows in a throwaway ClickHouse: 400 days
// of two Macs, about 120 projects, 85,000 rows or so, in as many parts as the 15-minute totals leave, and 30 days of
// status words. Every question runs under the limits of the login the dashboard has on the hub
// (config/clickhouse.xml.template). Unpack main first (see capture.ts), then: bun docs/proof/spend-page/cost.ts
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { startLocalClickHouse } from "../../../src/lib/local-clickhouse";
import { applySchema } from "../../../src/lib/schema";
import { addDays, mondayOf } from "../../../src/dashboard/spend";
import { israelDay } from "../../../src/usage-daily/types";

const local = await startLocalClickHouse({ queryLog: true, prepare: applySchema }), ch = local.client, today = israelDay(Date.now());
try {
  await ch.exec(`INSERT INTO tokenlayer.usage_daily (day, machine, harness, client, project, model, sessions, messages, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, reasoning_tokens, source, source_paths, updated_at)
    SELECT toDate('${today}') - intDiv(number, 220) AS d, if(number % 3 = 0, 'm1', 'm4'), if(k < 6, 'claude', 'codex'),
    ['claude-code', 't3-stamped', 'claude-code-scripted', 'claude-code', 't3-stamped', 'agent-sdk', 'codex-cli', 'codex-scripted', 'codex-desktop', 'codex-cli'][k + 1],
    concat('invented-', toString(least(cityHash64(number) % 120, cityHash64(number, 1) % 120))),
    ['claude-opus-5-5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-sonnet-5', 'claude-opus-5', 'claude-fable-5-1', 'gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-6.1-sol', 'gpt-reserve'][k + 1],
    1, 20, cityHash64(number, 2) % 900000, cityHash64(number, 3) % 400000, cityHash64(number, 4) % 60000000, if(k < 6, cityHash64(number, 5) % 2000000, 0), 0, 'rollup', 1, now64(3) - toIntervalDay(8)
    FROM (SELECT number, cityHash64(number, 9) % 10 AS k FROM numbers(${400 * 220})) SETTINGS max_partitions_per_insert_block = 100`);
  // The last seven days again, as the totals are made anew every 15 minutes: newer rows for the same keys, not merged yet.
  for (let i = 0; i < 12; i++) await ch.exec(`INSERT INTO tokenlayer.usage_daily SELECT * REPLACE (now64(3) AS updated_at) FROM tokenlayer.usage_daily FINAL WHERE day > toDate('${today}') - 7`);
  await ch.exec(`INSERT INTO tokenlayer.ship_heartbeat (machine, ts, ingested_at, result, error_class, files, lines, bytes, duration_ms)
    SELECT m, now64(3) - toIntervalSecond(20 + number * 60) AS t, t, 'ok', '', 1, 1, 1, 1 FROM numbers(${30 * 1440 - 5}) ARRAY JOIN ['m1', 'm4'] AS m`);
  for (const table of ["usage_daily", "ship_heartbeat"]) console.log(table, Number((await ch.exec(`SELECT count() FROM tokenlayer.${table}`)).trim()).toLocaleString("en"), "rows");

  const profile = /<reader>(.*?)<constraints>/s.exec(readFileSync("config/clickhouse.xml.template", "utf8"))![1]!;
  const limits = ["max_threads", "max_memory_usage", "max_bytes_before_external_group_by"].map((k) => `${k}=${new RegExp(`<${k}>(\\d+)<`).exec(profile)![1]}`);
  // A question as that login runs it: what it does not set itself comes from the profile.
  const limited = (sql: string) => sql + (sql.includes("SETTINGS") ? ", " : " SETTINGS ") + limits.filter((l) => !sql.includes(l.split("=")[0]!)).join(", ");
  console.log("every question under", limits.join(", "));
  let ids: string[] = [];
  const asked = { queryJSON: <T>(sql: string, o?: any) => { const queryId = "cost-" + crypto.randomUUID(); ids.push(queryId);
    return ch.exec(limited(sql) + " FORMAT JSONEachRow", { queryId, signal: o?.signal }).then((text) => text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as T)); } };
  const load = async (root: string) => {
    const { createHandler } = await import(resolve(root, "src/dashboard/server.ts")), { page } = await import(resolve(root, "src/dashboard/page.ts"));
    return (() => createHandler({ logins: ["fixture"], origin: "https://dash.test", secret: "fixture", path: "/nonexistent-spend/state.json", ch: asked, page,
      hub: { observations: async () => [] }, vendors: async () => ({ error: "none" }), t3Threads: () => null })) as () => (r: Request) => Promise<Response>;
  };
  const before = await load(".local/proof-base"), after = await load(".");
  const get = (h: ReturnType<typeof before>, path: string) => h(new Request("https://dash.test" + path, { headers: { "Tailscale-User-Login": "fixture" } }));
  const run = async (name: string, h: ReturnType<typeof before>, path: string) => {
    ids = [];
    const start = performance.now(), r = await get(h, path), body = Buffer.from(await r.arrayBuffer()), ms = performance.now() - start;
    if (r.status !== 200) throw Error(`${name}: ${r.status} ${body}`);
    if (!ids.length) return console.log(`${name}: ${ms.toFixed(1)} ms, no question to the store`);
    await ch.exec("SYSTEM FLUSH LOGS");
    const each = await ch.queryJSON<any>(`SELECT query_duration_ms AS ms, read_rows AS rows, memory_usage AS memory, ProfileEvents['OSCPUVirtualTimeMicroseconds'] / 1000 AS cpu
      FROM system.query_log WHERE type = 'QueryFinish' AND query_id IN (${ids.map((x) => `'${x}'`).join()}) ORDER BY rows DESC`);
    const sum = (k: string) => each.reduce((n: number, q: any) => n + Number(q[k]), 0), most = (k: string) => Math.max(...each.map((q: any) => Number(q[k])));
    console.log(`${name}: ${ms.toFixed(0)} ms; ${each.length} questions, longest ${most("ms")} ms, ${sum("rows").toLocaleString("en")} rows, ${sum("cpu").toFixed(0)} ms of CPU, largest ${(most("memory") / 1e6).toFixed(0)} MB; answer ${body.length} B, ${Bun.gzipSync(body).length} B gzip`);
  };
  const last = addDays(mondayOf(today), -7);
  for (const round of [1, 2, 3]) { // each round starts with nothing kept
    console.log("\nround " + round);
    const a = before(), b = after();
    for (const [name, old, now] of [["week", "?span=week", "?span=week"], ["last week", "?span=lastweek", "?week=" + last], ["30d", "?span=30d", "?span=30d"], ["90d", "?span=90d", "?span=90d"], ["all", "?span=all", "?span=all"]] as const) {
      await run(`before, ${name}`, a, "/api/spend" + old);
      await run(`after,  ${name}`, b, "/api/spend-page" + now);
    }
    await run("after,  last week again", b, "/api/spend-page?week=" + last);
  }
  console.log("\nwhat the page loads");
  for (const [name, make] of [["before", before], ["after", after]] as const) {
    const h = make(), html = await (await get(h, "/spend")).text(), files = ["/spend", ...html.matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css)[^"]*)"/g).map((m) => m[1]!)];
    let all = 0, packed = 0;
    for (const f of files) { const body = f === "/spend" ? Buffer.from(html) : Buffer.from(await (await get(h, f)).arrayBuffer()), gz = Bun.gzipSync(body).length; all += body.length; packed += gz; console.log(`  ${name} ${f.split("?")[0]} ${body.length} B, ${gz} B gzip`); }
    console.log(`${name}: ${all} B, ${packed} B gzip`);
  }
} finally { await local.stop(); }
