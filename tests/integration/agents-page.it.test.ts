// The Agents page's counting on a real throwaway ClickHouse: its own SQL gives the same answer as the invented store the
// other tests use (tests/dashboard/fixtures/agents.ts), over the same rows, in a week whose clock changes. ClickHouse's
// clock stands still here: every now64(3) of the questions is replaced by one time.
import { afterAll, expect } from "bun:test";
import { agentsAnswer, type AgentsAnswer } from "../../src/agents/answer";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { applySchema } from "../../src/lib/schema";
import { agentsDashboard, CHANGES, writes } from "../dashboard/fixtures/agents";
import { beforeAll, test } from "../support/clickhouse-gate";

const MIN = 60_000, H = 60 * MIN, DAY = 24 * H;
let ch: LocalClickHouse;
beforeAll(async () => { ch = await startLocalClickHouse({ prepare: applySchema }); }, 40_000);
afterAll(async () => { await ch?.stop(); });
const sqlTime = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");

for (const [i, name] of ["spring", "autumn"].entries())
  test(`the page's own SQL counts as the invented store does, over the ${name} clock change`, async () => {
    const now = CHANGES[i]! + 9 * DAY + 37 * MIN + 12_345, rows = writes(now), first = now - 30 * DAY;
    await ch.client.exec("TRUNCATE TABLE tokenlayer.session_events");
    await ch.client.exec("TRUNCATE TABLE tokenlayer.ship_heartbeat");
    for (let k = 0; k < rows.length; k += 50_000) await ch.client.insert("session_events", rows.slice(k, k + 50_000).map((w, n) => ({ machine: w.mac, harness: "claude", path: `/s/${w.mac}/${w.id}`,
      generation: "g", byte_offset: k + n, content_hash: `h${k + n}`, line_bytes: 1, ts: sqlTime(w.t), session_id: w.id, type: "assistant", role: "assistant", raw: "{}" })));
    const words = { m1: { first, last: now - 100 * MIN, any: now - 4 * MIN }, m4: { first, last: now - 20_000 } };
    await ch.client.insert("ship_heartbeat", [["m1", first, "ok"], ["m1", words.m1.last, "ok"], ["m1", words.m1.any, "error"], ["m4", first, "ok"], ["m4", now - 6 * MIN, "ok"], ["m4", words.m4.last, "ok"]]
      .map(([machine, t, result]) => ({ machine, ts: sqlTime(t as number), ingested_at: sqlTime(t as number), result, error_class: "", files: 1, lines: 1, bytes: 1, duration_ms: 1 })));
    const store = { queryJSON: <T>(sql: string, o?: object) => ch.client.queryJSON<T>(sql.replaceAll("now64(3)", `fromUnixTimestamp64Milli(${now})`), o as any) };
    const real = await agentsAnswer(store as any)();
    const invented = await (await agentsDashboard({ now: () => now, writes: rows, words }).ask("/api/agents-page")).json() as AgentsAnswer;
    expect(real).toEqual(invented);
    expect([real.m1.late, real.m4.late, real.m4.usual! > 0, real.hours.both.filter((n) => n).length > 600, real.six.m4.filter((n) => n).length]).toEqual([true, false, true, true, 120]);
  }, 40_000);
