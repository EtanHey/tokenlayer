// What the Agents page costs the store and the wire, before and after, on invented rows in a throwaway ClickHouse of the
// size docs/telemetry.md names: 11 M session rows over 30 days, two Macs with a status word a minute. Every question runs
// under the limits of the login the dashboard has on the hub (config/clickhouse.xml.template). Unpack main first
// (see capture.ts), then from the repo root: bun docs/proof/agents-page/cost.ts
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { startLocalClickHouse } from "../../../src/lib/local-clickhouse";
import { applySchema } from "../../../src/lib/schema";

const DAY = 864e5, SESSIONS = 370, EACH = 1000, today = Math.floor(Date.now() / DAY) * DAY;
const local = await startLocalClickHouse({ queryLog: true, prepare: applySchema }), ch = local.client;
try {
  // 370 conversations a day of 1,000 rows each, one to three hours long; every third one on the M1, one in fifteen on both.
  for (let day = 30; day >= 0; day--) await ch.exec(`INSERT INTO tokenlayer.session_events (machine, harness, path, generation, byte_offset, content_hash, ts, session_id, type, role, raw)
    SELECT if(s % 3 = 0 OR (s % 15 = 1 AND number % 2), 'm1', 'm4'), 'claude', concat('/invented/${day}/', toString(s)), 'g', number, hex(cityHash64(number, ${day})),
    fromUnixTimestamp64Milli(toInt64(${today - day * DAY} + cityHash64(s, ${day}) % 86400000 + (number % ${EACH}) * (600 + cityHash64(s) % 9000))) AS t,
    lower(hex(MD5(concat('${day}-', toString(s))))), 'assistant', 'assistant', '{}'
    FROM (SELECT number, intDiv(number, ${EACH}) AS s FROM numbers(${SESSIONS * EACH})) WHERE t < now64(3) SETTINGS max_partitions_per_insert_block = 100`);
  await ch.exec(`INSERT INTO tokenlayer.ship_heartbeat (machine, ts, ingested_at, result, error_class, files, lines, bytes, duration_ms)
    SELECT m, now64(3) - toIntervalSecond(20 + number * 60) AS t, t, 'ok', '', 1, 1, 1, 1 FROM numbers(${30 * 1440 - 5}) ARRAY JOIN ['m1', 'm4'] AS m`);
  for (const table of ["session_events", "ship_heartbeat"]) console.log(table, Number((await ch.exec(`SELECT count() FROM tokenlayer.${table}`)).trim()).toLocaleString("en"), "rows");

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
    const handler = () => createHandler({ logins: ["fixture"], origin: "https://dash.test", secret: "fixture", path: "/nonexistent-agents/state.json", ch: asked, page,
      hub: { observations: async () => [] }, vendors: async () => ({ error: "none" }), t3Threads: () => null });
    return handler as () => (r: Request) => Promise<Response>;
  };
  const before = await load(".local/proof-base"), after = await load(".");
  const get = (h: ReturnType<typeof before>, path: string, headers = {}) => h(new Request("https://dash.test" + path, { headers: { "Tailscale-User-Login": "fixture", ...headers } }));
  const run = async (name: string, h: ReturnType<typeof before>, path: string, headers = {}) => {
    ids = [];
    const start = performance.now();
    let r = await get(h, path, headers), body = Buffer.from(await r.arrayBuffer());
    const ms = performance.now() - start;
    if (r.status !== 200) throw Error(`${name}: ${r.status} ${body}`);
    while (r.headers.get("X-Tokenlayer-Pending") === "1") { await Bun.sleep(5); r = await get(h, path); body = Buffer.from(await r.arrayBuffer()); }
    const whole = performance.now() - start;
    await ch.exec("SYSTEM FLUSH LOGS");
    const each = await ch.queryJSON<any>(`SELECT query_duration_ms AS ms, read_rows AS rows, memory_usage AS memory, ProfileEvents['OSCPUVirtualTimeMicroseconds'] / 1000 AS cpu
      FROM system.query_log WHERE type = 'QueryFinish' AND query_id IN (${ids.map((x) => `'${x}'`).join()}) ORDER BY rows DESC`);
    const sum = (k: string) => each.reduce((n: number, q: any) => n + Number(q[k]), 0), most = (k: string) => Math.max(...each.map((q: any) => Number(q[k])));
    console.log(`${name}: first answer ${ms.toFixed(0)} ms, all of it ${whole.toFixed(0)} ms; ${each.length} questions, longest ${most("ms")} ms, ${sum("rows").toLocaleString("en")} rows, ${sum("cpu").toFixed(0)} ms of CPU, largest ${(most("memory") / 1e6).toFixed(0)} MB; answer ${body.length} B, ${Bun.gzipSync(body).length} B gzip`);
    console.log("   the largest: " + each.slice(0, 5).map((q: any) => `${q.ms} ms / ${Number(q.rows).toLocaleString("en")} rows / ${(q.memory / 1e6).toFixed(0)} MB`).join("; "));
  };
  for (const round of [1, 2, 3]) { // each round starts with nothing kept
    console.log("\nround " + round);
    const a = before(), b = after();
    await run("before, cold, 7d", a, "/api/overview?agents=7d&section=agents");
    await run("before, then 30d", a, "/api/overview?agents=30d&section=agents");
    await run("after, a server just started", b, "/api/agents-page");
    await run("after, the next one", b, "/api/agents-page", { "X-Tokenlayer-Refresh": "1" });
  }
  console.log("\nwhat the page loads");
  for (const [name, make] of [["before", before], ["after", after]] as const) {
    const h = make(), html = await (await get(h, "/agents")).text(), files = ["/agents", ...html.matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css)[^"]*)"/g).map((m) => m[1]!)];
    let all = 0, packed = 0;
    for (const f of files) { const body = f === "/agents" ? Buffer.from(html) : Buffer.from(await (await get(h, f)).arrayBuffer()), gz = Bun.gzipSync(body).length; all += body.length; packed += gz; console.log(`  ${name} ${f.split("?")[0]} ${body.length} B, ${gz} B gzip`); }
    console.log(`${name}: ${all} B, ${packed} B gzip`);
  }
} finally { await local.stop(); }
