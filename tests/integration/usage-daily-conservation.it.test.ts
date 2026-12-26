// Relabelling T3 Antigravity must never change a stored token count. Fixtures adapted from the #303 independent review
// (Spend-attribution-review-r1): a legacy backfill key inside an expanded live floor, a partial replay of a stored day,
// an equal-total project/model substitution, and a transcript appended while backfill runs.
import { expect } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "../support/clickhouse-gate";
import { FIXTURE_HOME, recentDay } from "../support/recent-day";
import { applySchema } from "../../src/lib/schema";
import { startLocalClickHouse } from "../../src/lib/local-clickhouse";
import { rollupDaily } from "../../src/usage-daily/rollup";
import { backfillDaily } from "../../src/usage-daily/backfill";
import { queryLiveFloor } from "../../src/usage-daily/store";
import { rowTotalTokens } from "../../src/usage-daily/types";

const COUNTERS = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens", "reasoning_tokens"] as const;
type Ch = Awaited<ReturnType<typeof startLocalClickHouse>>["client"];

const stored = (day: string, input: number, patch: Record<string, unknown> = {}) => ({
  day, machine: "fixture", harness: "t3", client: "t3-code", project: "tokenlayer", model: "",
  sessions: 1, messages: 1, input_tokens: input, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0,
  source: "rollup", source_paths: 1, ...patch,
});
const agyPath = (id: string) => `/fixture/profile/antigravity-acp/brain/${id}/.system_generated/logs/transcript.jsonl`;
const event = (day: string, input: number, id: string, patch: Record<string, unknown> = {}) => ({
  machine: "fixture", harness: "t3", path: agyPath(id), generation: "g1", byte_offset: 0, content_hash: id, line_bytes: 1,
  ts: `${day} 12:00:00.000`, session_id: id, session_alias: "", project: "tokenlayer", cwd: `${FIXTURE_HOME}/Gits/tokenlayer`,
  type: "PLANNER_RESPONSE", role: "", model: null, message_id: "", input_tokens: input, output_tokens: 0,
  cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, raw: "{}", ...patch,
});
/** Every counter per machine x day x project x model, across harness and client (what Spend's model/project views sum). */
const vectors = async (ch: Ch) => ch.queryJSON(
  `SELECT machine, toString(day) AS day, project, model, ${COUNTERS.map(c => `toUInt64(sum(${c})) AS ${c}`).join(", ")}
   FROM tokenlayer.usage_daily FINAL GROUP BY machine, day, project, model
   HAVING input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens + reasoning_tokens > 0
   ORDER BY machine, day, project, model`,
);
const labels = async (ch: Ch, day: string) => (await ch.queryJSON<{ harness: string; client: string; source: string }>(
  `SELECT harness, client, source FROM tokenlayer.usage_daily FINAL WHERE day = '${day}' AND messages > 0 ORDER BY harness`,
));
function transcript(root: string, id: string, day: string, input: number, cwd = "tokenlayer") {
  const logs = join(root, "profile", "antigravity-acp", "brain", id, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const meta = join(root, "profile", "antigravity-acp", "conversations");
  mkdirSync(meta, { recursive: true });
  writeFileSync(join(meta, `${id}.meta`), JSON.stringify({ cwd: `${FIXTURE_HOME}/Gits/${cwd}` }));
  const file = join(logs, "transcript.jsonl");
  writeFileSync(file, JSON.stringify({ type: "PLANNER_RESPONSE", created_at: `${day}T12:00:00Z`, input_tokens: input }) + "\n");
  return file;
}

test("a legacy backfill key inside an expanded live floor stays as stored and its native twin is not added, so nothing counts twice", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  try {
    const historical = recentDay(10), current = recentDay(1);
    await ch.client.insert("usage_daily", [stored(historical, 100, { source: "backfill" })]);
    // Recovered in-retention events move the live floor back over a day the backfill wrote.
    await ch.client.insert("session_events", [event(current, 1, "current"), event(historical, 100, "recovered")]);
    const before = (await vectors(ch.client)).filter((r: any) => r.day === historical);

    const r = await rollupDaily(ch.client, { all: true });
    expect((await vectors(ch.client)).filter((r: any) => r.day === historical)).toEqual(before);
    expect(r.heldGroups).toEqual([{ machine: "fixture", day: historical, client: "t3-code", project: "tokenlayer", model: "", reason: "unverified-source" }]);
    expect(await labels(ch.client, historical)).toEqual([{ harness: "t3", client: "t3-code", source: "backfill" }]);
    expect((await rollupDaily(ch.client, { all: true })).rowsWritten).toBe(0);
  } finally {
    await ch.stop();
  }
}, 45000);

test("a legacy group on a day whose earliest events may have expired is held unchanged and reported, on every retry", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  try {
    const anchor = recentDay(30), damaged = recentDay(29), healthy = recentDay(2);
    await ch.client.exec("SYSTEM STOP MERGES tokenlayer.session_events");
    // An older part survives while the part holding most of `damaged` is gone: replay sees 100 of a stored 300.
    await ch.client.insert("session_events", [event(anchor, 1, "anchor"), event(damaged, 100, "partial"), event(healthy, 50, "healthy")]);
    await ch.client.insert("usage_daily", [stored(damaged, 300), stored(healthy, 50)]);
    const before = await vectors(ch.client);

    const dry = await rollupDaily(ch.client, { all: true, apply: false });
    const r = await rollupDaily(ch.client, { all: true });
    // The damaged day is untouched (still the legacy label); the healthy day relabels with the same counters.
    expect(await vectors(ch.client)).toEqual(before);
    const heldDamaged = [{ machine: "fixture", day: damaged, client: "t3-code", project: "tokenlayer", model: "", reason: "near-expiry" as const }];
    expect(dry.heldGroups).toEqual(heldDamaged);
    expect(r.heldGroups).toEqual(heldDamaged);
    expect(await labels(ch.client, damaged)).toEqual([{ harness: "t3", client: "t3-code", source: "rollup" }]);
    expect(await labels(ch.client, healthy)).toEqual([{ harness: "antigravity", client: "t3-code", source: "rollup" }]);

    const retry = await rollupDaily(ch.client, { all: true });
    expect(retry.rowsWritten).toBe(0);
    expect(retry.heldGroups).toEqual(heldDamaged);
    expect(await vectors(ch.client)).toEqual(before);
  } finally {
    await ch.stop();
  }
}, 45000);

test("backfill keeps reasoning inside output while guarding the reasoning counter", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/usage-daily-reasoning-"));
  try {
    const day = recentDay(40), timestamp = `${day}T12:00:00Z`, model = "gpt-6.1-sol";
    const usage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 10 };
    writeFileSync(join(dir, "cx.jsonl"), [
      { type: "session_meta", payload: { id: "cx", originator: "T3 Code", cwd: `${FIXTURE_HOME}/Gits/tokenlayer` } },
      { type: "turn_context", payload: { model } },
      { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: usage, last_token_usage: usage } } },
    ].map(row => JSON.stringify({ timestamp, ...row })).join("\n") + "\n");
    const previous = stored(day, 0, {
      harness: "codex", model, source: "backfill", output_tokens: 100, reasoning_tokens: 70,
    });
    await ch.client.insert("usage_daily", [previous]);
    const dry = await backfillDaily({ machine: "fixture", roots: [{ kind: "codex", dir }],
      clickhouse: ch.client, replace: true, apply: false, since: recentDay(41) });
    expect(dry.lowerGroups).toEqual([{ day, project: "tokenlayer", model, counter: "reasoning_tokens", oldTokens: 70, newTokens: 10 }]);
    expect(dry.lowerDays).toEqual([]);
    expect(rowTotalTokens(previous)).toBe(100);
    const lower = { ...previous, reasoning_tokens: usage.reasoning_output_tokens };
    expect(rowTotalTokens(lower)).toBe(100);
  } finally {
    await ch.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);

test("backfill --replace refuses an equal-total day that would move tokens to another project or model", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/usage-daily-conserve-vector-"));
  try {
    const old = recentDay(40), root = join(dir, "agy");
    transcript(root, "old", old, 100, "voicelayer");
    await ch.client.insert("usage_daily", [stored(old, 100, { model: "claude-opus-5-5", source: "backfill" })]);
    const before = await vectors(ch.client);
    const opts = { machine: "fixture", roots: [{ kind: "t3-antigravity" as const, dir: root }], clickhouse: ch.client, replace: true, since: recentDay(41) };

    const dry = await backfillDaily({ ...opts, apply: false });
    let refused = "";
    try { await backfillDaily({ ...opts, apply: true }); } catch (err) { refused = err instanceof Error ? err.message : String(err); }
    expect(await vectors(ch.client)).toEqual(before);
    expect(dry.lowerDays).toEqual([]);
    expect(dry.lowerGroups).toEqual([{ day: old, project: "tokenlayer", model: "claude-opus-5-5", counter: "input_tokens", oldTokens: 100, newTokens: 0 }]);
    expect(refused).toContain("refusing --replace");
    expect(refused).toContain(`${old} project=tokenlayer model=claude-opus-5-5 input_tokens: old=100 new=0`);
    expect(await vectors(ch.client)).toEqual(before);
  } finally {
    await ch.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);

test("a transcript appended while backfill --replace runs stays out of it; relabelling keeps every counter and reruns write nothing", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/usage-daily-conserve-append-"));
  try {
    const boundary = recentDay(30), live = recentDay(1), root = join(dir, "agy");
    // One transcript spans an expired boundary day and a live day.
    const file = transcript(root, "boundary", boundary, 1000);
    appendFileSync(file, JSON.stringify({ type: "PLANNER_RESPONSE", created_at: `${live}T12:00:00Z`, input_tokens: 500 }) + "\n");
    await ch.client.insert("session_events", [
      event(boundary, 100, "boundary"), event(live, 500, "boundary", { byte_offset: 100, content_hash: "live" }),
      event(recentDay(40), 9, "standalone", { harness: "antigravity", path: "/fixture/standalone/.system_generated/logs/transcript.jsonl" }),
    ]);
    await ch.client.insert("usage_daily", [stored(boundary, 1000), stored(live, 500, { harness: "antigravity" }),
      stored(recentDay(40), 9, { harness: "antigravity", client: "agy" })]);
    const initial = await vectors(ch.client);
    expect((await queryLiveFloor(ch.client)).byMachine.get("fixture")!.nonAgyLiveStartDay! > boundary).toBe(true);

    await rollupDaily(ch.client, { all: true });
    expect(await vectors(ch.client)).toEqual(initial);
    // Append to the live day between the backfill's file scan and its read of stored rows.
    const original = ch.client.queryJSON.bind(ch.client);
    let appended = false;
    ch.client.queryJSON = (async (sql: string, o?: unknown) => {
      if (sql.includes("FROM tokenlayer.usage_daily AS u FINAL") && !appended) {
        appended = true;
        appendFileSync(file, JSON.stringify({ type: "PLANNER_RESPONSE", created_at: `${live}T13:00:00Z`, input_tokens: 700 }) + "\n");
      }
      return original(sql, o as never);
    }) as typeof ch.client.queryJSON;
    const opts = { machine: "fixture", roots: [{ kind: "t3-antigravity" as const, dir: root }], clickhouse: ch.client, apply: true, replace: true, since: recentDay(31) };
    const b = await backfillDaily(opts);
    expect(appended).toBe(true);
    expect(await vectors(ch.client)).toEqual(initial);
    expect(b).toMatchObject({ replacedDays: [boundary], lowerDays: [], lowerGroups: [] });
    expect(await labels(ch.client, boundary)).toEqual([{ harness: "antigravity", client: "t3-code", source: "backfill" }]);
    expect((await backfillDaily(opts)).rowsWritten).toBe(0);
    expect(await vectors(ch.client)).toEqual(initial);
  } finally {
    await ch.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);

// Review R2: the scheduled seven-day rollup on a recent day. Counters are (n, n, n, n, n) so each is checked on its own.
const vec = (n: number) => ({ input_tokens: n, output_tokens: n, cache_read_tokens: n, cache_creation_tokens: n, reasoning_tokens: n });
const claudeEvent = (day: string, n: number, id: string) => event(day, n, id, {
  ...vec(n), harness: "claude", path: `/fixture/claude/${id}.jsonl`, type: "assistant", role: "assistant",
  model: "claude-opus-5-5", message_id: id, cwd: `${FIXTURE_HOME}/Gits/voicelayer`, raw: '{"entrypoint":"cli"}',
});
const group = (rows: any[], day: string, project: string) => rows.find((r: any) => r.day === day && r.project === project);

test("R2-1: new usage in another project or model cannot fund a loss in a stored legacy group", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  try {
    const d = recentDay(2);
    await ch.client.insert("usage_daily", [stored(d, 300, { ...vec(300), source: "backfill" })]);
    await ch.client.insert("session_events", [event(recentDay(3), 1, "anchor"), event(d, 100, "partial", vec(100)), claudeEvent(d, 200, "ordinary")]);
    const before = await vectors(ch.client);
    const r = await rollupDaily(ch.client, { days: 7 });
    const after = await vectors(ch.client);
    expect(group(after, d, "tokenlayer")).toEqual(group(before, d, "tokenlayer"));
    expect(group(after, d, "voicelayer")).toMatchObject({ model: "claude-opus-5-5", ...vec(200) });
    expect(r.heldGroups.map(h => h.reason)).toEqual(["unverified-source"]);
    expect((await rollupDaily(ch.client, { days: 7 })).rowsWritten).toBe(0);
    expect(await vectors(ch.client)).toEqual(after);
  } finally {
    await ch.stop();
  }
}, 45000);

test("R2-2: an equal-total mixed backfill row (native plus a vanished generic part) is not erased by a native recompute", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  try {
    const d = recentDay(2);
    await ch.client.insert("usage_daily", [stored(d, 300, { ...vec(300), source: "backfill" })]);
    await ch.client.insert("session_events", [event(recentDay(3), 1, "anchor"), event(d, 200, "mixed", vec(200)),
      event(d, 100, "mixed", { ...vec(100), byte_offset: 100, content_hash: "new-append" })]);
    const before = await ch.client.queryJSON(`SELECT * FROM tokenlayer.usage_daily FINAL WHERE day = '${d}' AND messages > 0`);
    await rollupDaily(ch.client, { days: 7 });
    await rollupDaily(ch.client, { days: 7 });
    expect(await ch.client.queryJSON(`SELECT * FROM tokenlayer.usage_daily FINAL WHERE day = '${d}' AND messages > 0`)).toEqual(before);
  } finally {
    await ch.stop();
  }
}, 45000);

test("R2-3: a held legacy group does not stall unrelated usage on the same day, across scheduled retries", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  try {
    const d = recentDay(2);
    await ch.client.insert("usage_daily", [stored(d, 300, vec(300))]);
    await ch.client.insert("session_events", [event(recentDay(3), 1, "anchor"), event(d, 100, "partial", vec(100)), claudeEvent(d, 50, "unrelated")]);
    const before = await vectors(ch.client);
    for (let retry = 0; retry < 3; retry++) {
      const r = await rollupDaily(ch.client, { days: 7 });
      expect(r.heldGroups).toEqual([{ machine: "fixture", day: d, client: "t3-code", project: "tokenlayer", model: "", reason: "would-lower" }]);
    }
    const after = await vectors(ch.client);
    expect(group(after, d, "tokenlayer")).toEqual(group(before, d, "tokenlayer"));
    expect(group(after, d, "voicelayer")).toMatchObject({ model: "claude-opus-5-5", ...vec(50) });
  } finally {
    await ch.stop();
  }
}, 45000);
