// The two reads behind the daily list of long Codex threads, on a real local ClickHouse.
import { afterAll, expect } from "bun:test";
import { sha256Hex } from "../../src/lib/hash";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { applySchema } from "../../src/lib/schema";
import { toClickHouseTime } from "../../src/lib/time";
import { longThreads, readCodexThreads } from "../../src/modelcheck/codex-long";
import { parseLine } from "../../src/ship/parse";
import { beforeAll, test } from "../support/clickhouse-gate";
import { FIXTURE_HOME, recentDay } from "../support/recent-day";

const MIN = 60_000, now = new Date(`${recentDay(1)}T05:30:00Z`);
let ch: LocalClickHouse;
beforeAll(async () => { ch = await startLocalClickHouse({ prepare: applySchema }); }, 40000);
afterAll(async () => { await ch?.stop(); });

type Line = { ago: number; type: string; payload: Record<string, unknown> };
const turn = (ago: number, n: number): Line => ({ ago, type: "event_msg", payload: { type: "task_started", turn_id: `turn-${n}` } });
const call = (ago: number): Line => ({ ago, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: ago } } } });
const context = (ago: number, model: string, effort: string): Line =>
  ({ ago, type: "turn_context", payload: { cwd: `${FIXTURE_HOME}/Gits/golems`, model, effort } });

/** Rows as the shipper writes them: columns from its own parser, one key per source line. */
async function ship(machine: string, name: string, lines: Line[], generation = "g1") {
  await ch.client.insert("session_events", lines.map((l, i) => {
    const raw = JSON.stringify({ timestamp: new Date(now.getTime() - l.ago * MIN).toISOString(), type: l.type, payload: l.payload });
    return { machine, harness: "t3", path: `${FIXTURE_HOME}/.codex/sessions/rollout-x-${name}-0000-7000-8000-000000000000.jsonl`,
      generation, byte_offset: i, content_hash: sha256Hex(raw), line_bytes: raw.length, ...parseLine(raw) };
  }));
}

test("whole life of active threads, each line once, with the latest model and effort", async () => {
  // 41 turns, 20 of them two days ago: only the whole life passes the limit.
  const long = [context(2 * 1440, "gpt-6.1-terra", "low"), ...Array.from({ length: 41 }, (_, i) => turn(i < 20 ? 2 * 1440 - i : 90 - i, i)),
    call(2 * 1440 - 5), call(2 * 1440 - 10), context(60, "gpt-6.3-astra", "high"), call(40), call(20)];
  await ship("m4", "aaaaaaaa", long);
  await ship("m4", "aaaaaaaa", long, "g2"); // a rewritten file ships its lines again
  await ship("m1", "bbbbbbbb", [context(60, "gpt-6.3-astra", "medium"), ...Array.from({ length: 40 }, (_, i) => turn(50 - i, i)), call(45), call(5)]);
  await ship("m1", "bbbbbbbb", [...Array.from({ length: 40 }, (_, i) => turn(50 - i, i))], "g2");
  await ship("m1", "cccccccc", [...Array.from({ length: 60 }, (_, i) => turn(1600 - i, i)), call(25 * 60)]);
  // Lines dated after now (a Mac's clock ahead) are not part of any thread's life yet.
  await ship("m4", "aaaaaaaa", [turn(-10, 41), call(-10), context(-10, "future-model", "low")], "g3");
  await ship("m1", "bbbbbbbb", [turn(-10, 40), call(-10)], "g3");
  const beat = (machine: string, ago: number, result: string) => ({ machine, ts: toClickHouseTime(0), ingested_at: toClickHouseTime(now.getTime() - ago * MIN), result,
    error_class: result === "ok" ? "" : "other", files: 1, lines: 1, bytes: 1, duration_ms: 1 });
  await ch.client.insert("ship_heartbeat", [beat("m1", 1, "ok"), beat("m4", 200, "ok"), beat("m4", 1, "error")]);

  const { threads, beats } = await readCodexThreads(sql => ch.client.queryJSON(sql), now);
  expect(threads.map(t => [t.path.slice(-42, -34), t.machine, t.turns, t.calls.length]).sort()).toEqual([["aaaaaaaa", "m4", 41, 4], ["bbbbbbbb", "m1", 40, 2]]);
  expect(longThreads(threads, now)).toMatchObject([{ machine: "m4", cwd: `${FIXTURE_HOME}/Gits/golems`, model: "gpt-6.3-astra", effort: "high", workMs: 25 * MIN }]);
  // A pass that failed is not fresh data.
  expect(beats.sort((a, b) => a.machine.localeCompare(b.machine))).toEqual([{ machine: "m1", last_ok: now.getTime() - MIN }, { machine: "m4", last_ok: now.getTime() - 200 * MIN }]);
}, 40000);

test("only new usage keeps a thread active or bridges an idle gap", async () => {
  const count = (ago: number, info: unknown): Line => ({ ago, type: "event_msg", payload: { type: "token_count", info } });
  const turns = Array.from({ length: 41 }, (_, i) => turn(1600 - i, i));
  const last_token_usage = { output_tokens: 2 };
  const first = { total_token_usage: { input_tokens: 10, output_tokens: 2 }, last_token_usage };
  const repeated = { total_token_usage: { output_tokens: 2, input_tokens: 10 }, last_token_usage };
  const next = { total_token_usage: { input_tokens: 20, output_tokens: 4 }, last_token_usage };
  const idle = [...turns, count(25 * 60, first)];
  await ship("m4", "dddddddd", [...idle, count(60, null)]);
  await ship("m4", "eeeeeeee", [...idle, count(60, next)]);
  await ship("m4", "ffffffff", [...idle, count(60, repeated)]);
  // The same path on another Mac has its own totals. A refresh cannot split 50 idle minutes into two 25s.
  await ship("m1", "ffffffff", [...turns, count(60, first), count(35, repeated), count(10, next)]);
  // Older lines reported only the last call, with a missing or null cumulative total.
  await ship("m4", "11111111", [...turns, count(40, { last_token_usage }),
    count(30, { last_token_usage, total_token_usage: null }), count(20, { total_token_usage: {} })]);

  const { threads } = await readCodexThreads(sql => ch.client.queryJSON(sql), now);
  const listed = longThreads(threads, now).filter(t => ["dddddddd", "eeeeeeee", "ffffffff", "11111111"].includes(t.path.slice(-42, -34)));
  expect(listed.map(t => [t.machine, t.path.slice(-42, -34), t.turns,
    t.calls.map(ms => (now.getTime() - ms) / MIN), t.workMs / MIN]).sort())
    .toEqual([["m1", "ffffffff", 41, [60, 10], 0], ["m4", "11111111", 41, [40, 30], 10], ["m4", "eeeeeeee", 41, [1500, 60], 0]]);
}, 40000);
