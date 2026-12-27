// What the Claude routing page costs the store and the wire, before and after, on invented rows in a throwaway ClickHouse:
// two accounts with a Claude reading every 10 s over 60 days (docs/dashboard-data.md) and 11 M session rows over 30 days
// (docs/telemetry.md). Every question runs under the limits of the login the dashboard has on the hub
// (config/clickhouse.xml.template). Unpack main first (see capture.ts), then: bun docs/proof/routing-page/cost.ts
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { labelHash } from "../../../src/lib/hash";
import { startLocalClickHouse } from "../../../src/lib/local-clickhouse";
import { applySchema } from "../../../src/lib/schema";
import { fillSessionFolders } from "../../../src/lib/session-folders";
import { routingDashboard } from "../../../tests/dashboard/fixtures/routing";

const DAY = 864e5, SESSIONS = 370, EACH = 1000, today = Math.floor(Date.now() / DAY) * DAY;
const local = await startLocalClickHouse({ queryLog: true, prepare: applySchema }), ch = local.client;
try {
  const session = (day: string, s: string) => `lower(hex(MD5(concat(toString(${day}), '-', toString(${s})))))`;
  for (let day = 30; day >= 0; day--) await ch.exec(`INSERT INTO tokenlayer.session_events (machine, harness, path, generation, byte_offset, content_hash, ts, session_id, type, role, project, cwd, raw)
    SELECT if(s % 3 = 0, 'm1', 'm4'), 'claude', concat('/invented/${day}/', toString(s)), 'g', number, hex(cityHash64(number, ${day})),
    fromUnixTimestamp64Milli(toInt64(${today - day * DAY} + (number % ${EACH}) * 86000)) AS t, ${session(String(day), "s")}, 'assistant', 'assistant', concat('project-', toString(s % 14)), '/invented', '{}'
    FROM (SELECT number, intDiv(number, ${EACH}) AS s FROM numbers(${SESSIONS * EACH})) WHERE t < now64(3) SETTINGS max_partitions_per_insert_block = 100`);
  await fillSessionFolders(ch);
  // A week from 100% to about 20%, in whole percents. The two take turns of 30 hours; each request is one of that day's sessions.
  const week = `intDiv(toUnixTimestamp64Milli(t), 604800000)`, used = `round(80 * (toUnixTimestamp64Milli(t) % 604800000) / 604800000)`;
  await ch.exec(`INSERT INTO tokenlayer.proxy_usage (ts, execution_id, hub, credential, provider, model, session_id, total_tokens, output_tokens, status_code, failed, ratelimit, ingested_at)
    SELECT fromUnixTimestamp64Milli(toInt64(${today - 60 * DAY} + number * 5000)) AS t, concat('e', toString(number)), 'it', if(intDiv(number, 21600) % 2 = 1, '${labelHash("a")}', '${labelHash("b")}'), 'claude',
    ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'][1 + cityHash64(number) % 4],
    ${session(`intDiv(${today} - toUnixTimestamp64Milli(t) + 86399999, 86400000)`, `cityHash64(number) % ${SESSIONS}`)}, 40000 + cityHash64(number) % 90000, 900, if(number % 5000 = 0, 429, 200), number % 5000 = 0,
    map('anthropic-ratelimit-unified-7d-utilization', toString(${used} / 100), 'anthropic-ratelimit-unified-7d-reset', toString((${week} + 1) * 604800),
      'anthropic-ratelimit-unified-7d_oi-utilization', toString(${used} / 200), 'anthropic-ratelimit-unified-7d_oi-reset', toString((${week} + 1) * 604800)), t + toIntervalSecond(5)
    FROM numbers(${61 * 17280}) WHERE t < now64(3) SETTINGS max_partitions_per_insert_block = 100`);
  for (const table of ["session_events", "session_folder_days", "proxy_usage"]) console.log(table, Number((await ch.exec(`SELECT count() FROM tokenlayer.${table}`)).trim()).toLocaleString("en"), "rows");

  const profile = /<reader>(.*?)<constraints>/s.exec(readFileSync("config/clickhouse.xml.template", "utf8"))![1]!;
  const limits = ["max_threads", "max_memory_usage", "max_bytes_before_external_group_by"].map((k) => `${k}=${new RegExp(`<${k}>(\\d+)<`).exec(profile)![1]}`);
  // A question as that login runs it: what it does not set itself comes from the profile.
  const limited = (sql: string) => sql + (/SETTINGS(?![^(]*\))/.test(sql) ? ", " : " SETTINGS ") + limits.filter((l) => !sql.includes(l.split("=")[0]!)).join(", ");
  console.log("every question under", limits.join(", "));
  let ids: string[] = [], out = 0, most = 0;
  const asked = async (sql: string, o?: any) => {
    const queryId = "cost-" + crypto.randomUUID();
    ids.push(queryId);
    most = Math.max(most, ++out);
    try { return (await ch.exec(limited(sql) + " FORMAT JSONEachRow", { queryId, signal: o?.signal })).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } finally { out--; }
  };
  // The invented hub of the tests; its store is the real one here.
  const load = async (root: string) => {
    const { createHandler } = await import(resolve(root, "src/dashboard/server.ts")), { page } = await import(resolve(root, "src/dashboard/page.ts"));
    return () => routingDashboard({ page, createHandler: ((o: any) => createHandler({ ...o, ch: { queryJSON: asked } })) as any });
  };
  const before = await load(".local/proof-main"), after = await load(".");
  type Board = ReturnType<typeof before>;
  const run = async (name: string, d: Board, paths: string[], headers = {}) => {
    ids = [];
    most = 0;
    const start = performance.now();
    let bodies = await Promise.all(paths.map(async (p) => { const r = await d.ask(p, { headers }); if (r.status !== 200) throw Error(`${name} ${p}: ${r.status} ${await r.text()}`); return { pending: r.headers.get("X-Tokenlayer-Pending") === "1", body: Buffer.from(await r.arrayBuffer()) }; }));
    const ms = performance.now() - start, first = JSON.parse(bodies[0]!.body.toString());
    while (bodies.some((b) => b.pending)) { await Bun.sleep(5); bodies = await Promise.all(paths.map(async (p) => { const r = await d.ask(p); return { pending: r.headers.get("X-Tokenlayer-Pending") === "1", body: Buffer.from(await r.arrayBuffer()) }; })); }
    const whole = performance.now() - start, failed = JSON.parse(bodies[0]!.body.toString()).failed;
    if (failed?.length) throw Error(`${name}: ${failed} could not be read`);
    await ch.exec("SYSTEM FLUSH LOGS");
    const each = await ch.queryJSON<any>(`SELECT query_duration_ms AS ms, read_rows AS rows, memory_usage AS memory, ProfileEvents['OSCPUVirtualTimeMicroseconds'] / 1000 AS cpu
      FROM system.query_log WHERE type = 'QueryFinish' AND query_id IN (${ids.map((x) => `'${x}'`).join()}) ORDER BY rows DESC`);
    const sum = (k: string) => each.reduce((n: number, q: any) => n + Number(q[k]), 0), top = (k: string) => Math.max(0, ...each.map((q: any) => Number(q[k])));
    console.log(`${name}: first answer ${ms.toFixed(0)} ms, all of it ${whole.toFixed(0)} ms; ${each.length} questions, at most ${most} at a time, longest ${top("ms")} ms, ${sum("rows").toLocaleString("en")} rows, ${sum("cpu").toFixed(0)} ms of CPU, largest ${(top("memory") / 1e6).toFixed(0)} MB; ${bodies.reduce((n, b) => n + b.body.length, 0)} B, ${bodies.reduce((n, b) => n + Bun.gzipSync(b.body).length, 0)} B gzip`);
    if (first.wait) console.log(`   in the first answer: ${first.accounts ? "who serves" : "no hub yet"}, ${first.plan_at ? "the numbers" : "no numbers yet"}; still to come: ${first.wait.join(", ") || "nothing"}`);
    console.log("   the largest: " + each.slice(0, 5).map((q: any) => `${q.ms} ms / ${Number(q.rows).toLocaleString("en")} rows / ${(q.memory / 1e6).toFixed(0)} MB`).join("; "));
  };
  for (const round of [1, 2, 3]) { // each round starts with nothing kept
    console.log("\nround " + round);
    const a = before(), b = after();
    await run("before, cold", a, ["/api/state", "/api/accounts", "/api/metrics", "/api/sessions"]);
    await run("before, cold, 30d and 24h", a, ["/api/metrics?span=30d", "/api/sessions?window=24h"]);
    await run("after, a server just started", b, ["/api/routing-page"]);
    await run("after, Refresh", b, ["/api/routing-page"], { "X-Tokenlayer-Refresh": "1" });
    await run("after, projects of 30d pressed", b, ["/api/routing-page?projects=30d"]);
    await run("after, Refresh with them on the page", b, ["/api/routing-page?projects=30d"], { "X-Tokenlayer-Refresh": "1" });
    a.close(); b.close();
  }
  console.log("\nwhat the page loads");
  for (const [name, make] of [["before", before], ["after", after]] as const) {
    const d = make(), html = await (await d.ask("/routing")).text(), files = ["/routing", ...html.matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css)[^"]*)"/g).map((m) => m[1]!)];
    let all = 0, packed = 0;
    for (const f of files) { const body = f === "/routing" ? Buffer.from(html) : Buffer.from(await (await d.ask(f)).arrayBuffer()), gz = Bun.gzipSync(body).length; all += body.length; packed += gz; console.log(`  ${name} ${f.split("?")[0]} ${body.length} B, ${gz} B gzip`); }
    console.log(`${name}: ${all} B, ${packed} B gzip`);
    d.close();
  }
} finally { await local.stop(); }
