// The Agents page's counting on a real throwaway ClickHouse: its own SQL gives the same answer as the invented store the
// other tests use (tests/dashboard/fixtures/agents.ts), over the same rows, in a week whose clock changes. ClickHouse's
// clock stands still here: every now64(3) of the questions is replaced by one time. The server runs on the hub's own
// config/clickhouse.xml.template, rendered, and the questions go through the login the dashboard has there: what that
// login may not have is refused here too.
import { afterAll, expect } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { temporaryHome } from "../support/temporary-home";
import { join } from "node:path";
import { configureClient } from "../../scripts/deploy/deploy";
import { agentsAnswer } from "../../src/agents/answer";
import { ClickHouse } from "../../src/lib/clickhouse";
import { parseEnv } from "../../src/lib/env";
import { applySchema } from "../../src/lib/schema";
import { agentsDashboard, CHANGES, writes } from "../dashboard/fixtures/agents";
import { beforeAll, test } from "../support/clickhouse-gate";
import { deployServer } from "../support/deploy-server";

const MIN = 60_000, H = 60 * MIN, DAY = 24 * H;
let server: Awaited<ReturnType<typeof deployServer>> | undefined, reader: ClickHouse, writer: ClickHouse;
let home: ReturnType<typeof temporaryHome> | undefined;
beforeAll(async () => {
  home = temporaryHome();
  const root = home.path;
  for (const dir of ["Library/Application Support/tokenlayer/clickhouse", "Library/Logs/tokenlayer"]) mkdirSync(join(root, dir), { recursive: true });
  configureClient("m1", "http://127.0.0.1:8123", root);
  server = await deployServer(root);
  reader = new ClickHouse({ ...server.reader.config, database: "tokenlayer" });
  const login = parseEnv(readFileSync(join(root, ".config/tokenlayer/clickhouse-writer.env"), "utf8")); // made by configureClient just now
  writer = new ClickHouse({ ...reader.config, user: login.CLICKHOUSE_USER!, password: login.CLICKHOUSE_PASSWORD! });
  await applySchema(writer);
}, 40_000);
afterAll(async () => {
  try { server?.proc.kill("SIGKILL"); await server?.proc.exited; }
  finally { home?.[Symbol.dispose](); }
});
const sqlTime = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
/** The answer once every stretch of days was read. */
async function whole(queryJSON: unknown) {
  const read = agentsAnswer({ queryJSON } as any);
  let a = await read();
  while (read.working()) { await Bun.sleep(1); a = await read(); }
  return a;
}

for (const [i, name] of ["spring", "autumn"].entries())
  test(`the page's own SQL counts as the invented store does, through the hub's reader login, over the ${name} clock change`, async () => {
    const now = CHANGES[i]! + 9 * DAY + 37 * MIN + 12_345, rows = writes(now), first = now - 30 * DAY;
    await writer.exec("TRUNCATE TABLE tokenlayer.session_events");
    await writer.exec("TRUNCATE TABLE tokenlayer.ship_heartbeat");
    for (let k = 0; k < rows.length; k += 50_000) await writer.insert("session_events", rows.slice(k, k + 50_000).map((w, n) => ({ machine: w.mac, harness: "claude", path: `/s/${w.mac}/${w.id}`,
      generation: "g", byte_offset: k + n, content_hash: `h${k + n}`, line_bytes: 1, ts: sqlTime(w.t), session_id: w.id, type: "assistant", role: "assistant", raw: "{}" })));
    const words = { m1: { first, last: now - 100 * MIN, any: now - 4 * MIN }, m4: { first, last: now - 20_000 } };
    await writer.insert("ship_heartbeat", [["m1", first, "ok"], ["m1", words.m1.last, "ok"], ["m1", words.m1.any, "error"], ["m4", first, "ok"], ["m4", now - 6 * MIN, "ok"], ["m4", words.m4.last, "ok"]]
      .map(([machine, t, result]) => ({ machine, ts: sqlTime(t as number), ingested_at: sqlTime(t as number), result, error_class: "", files: 1, lines: 1, bytes: 1, duration_ms: 1 })));
    const real = await whole((sql: string, o?: object) => reader.queryJSON(sql.replaceAll("now64(3)", `fromUnixTimestamp64Milli(${now})`), o as any));
    expect(real).toEqual(await whole(agentsDashboard({ now: () => now, writes: rows, words }).queryJSON));
    expect([real.m1.late, real.m4.late, real.m4.usual! > 0, real.hours.both.filter((n) => n).length > 600, real.six.m4.filter((n) => n).length]).toEqual([true, false, true, true, 120]);
  }, 40_000);
