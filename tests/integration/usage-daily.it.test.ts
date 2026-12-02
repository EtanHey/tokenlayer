import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "../support/clickhouse-gate";
import { FIXTURE_HOME, recentDay } from "../support/recent-day";
import { applySchema } from "../../src/lib/schema";
import { startLocalClickHouse } from "../../src/lib/local-clickhouse";
import { shipOnce } from "../../src/ship/ship";
import { addDays, israelDay, israelDayStartUtcMs } from "../../src/usage-daily/types";
import { aggregateLocalRoots } from "../../src/usage-daily/aggregate";
import { rollupDaily } from "../../src/usage-daily/rollup";
import { backfillDaily } from "../../src/usage-daily/backfill";

const pickMetrics = (r: Record<string, unknown>) => ({
  day: String(r.day),
  machine: String(r.machine),
  harness: String(r.harness),
  project: String(r.project),
  model: String(r.model),
  sessions: Number(r.sessions),
  messages: Number(r.messages),
  input_tokens: Number(r.input_tokens),
  output_tokens: Number(r.output_tokens),
  cache_read_tokens: Number(r.cache_read_tokens),
  cache_creation_tokens: Number(r.cache_creation_tokens),
  reasoning_tokens: Number(r.reasoning_tokens),
  source_paths: Number(r.source_paths),
});

test("usage_daily rollup matches session_events and local backfill across harnesses, replays, late harness, and reruns", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/usage-daily-it-"));
  try {
    const claudeRoot = join(dir, "claude");
    const claudeSlug = join(claudeRoot, "-Users-example-Gits-tokenlayer");
    const codexRoot = join(dir, "codex");
    const agyCliRoot = join(dir, "agy-cli");
    const t3AgyRoot = join(dir, "t3-agy");
    mkdirSync(join(claudeSlug, "s-main", "subagents"), { recursive: true });
    mkdirSync(codexRoot, { recursive: true });
    mkdirSync(join(agyCliRoot, "agy-s1", ".system_generated", "logs"), { recursive: true });
    mkdirSync(join(t3AgyRoot, "p1", "antigravity-acp", "brain", "tagy-s1", ".system_generated", "logs"), { recursive: true });
    mkdirSync(join(t3AgyRoot, "p1", "antigravity-acp", "conversations"), { recursive: true });

    const d1 = recentDay(3);
    const d2 = recentDay(2);
    // Test Israel midnight crossing: 30 min before and 30 min after Israel midnight of d2
    const d2Start = israelDayStartUtcMs(d2);
    const beforeMidnightIso = new Date(d2Start - 1_800_000).toISOString(); // Israel day d1
    const afterMidnightIso = new Date(d2Start + 1_800_000).toISOString();  // Israel day d2

    writeFileSync(join(claudeSlug, "s-main.jsonl"), [
      JSON.stringify({ type: "last-prompt", sessionId: "s-main" }), // 1970 metadata line
      JSON.stringify({
        type: "assistant", entrypoint: "cli", sessionId: "s-main",
        cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: beforeMidnightIso,
        message: {
          id: "m1", role: "assistant", model: "claude-opus-5-5",
          usage: { input_tokens: 15, output_tokens: 25, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens_details: { thinking_tokens: 4 } },
        },
      }),
      // Duplicate content block for m1 -> must credit once
      JSON.stringify({
        type: "assistant", entrypoint: "cli", sessionId: "s-main",
        cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: beforeMidnightIso,
        message: {
          id: "m1", role: "assistant", model: "claude-opus-5-5",
          usage: { input_tokens: 15, output_tokens: 25, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens_details: { thinking_tokens: 4 } },
        },
      }),
      JSON.stringify({
        type: "assistant", entrypoint: "cli", sessionId: "s-main",
        cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: afterMidnightIso,
        message: {
          id: "m2", role: "assistant", model: "claude-opus-5-5",
          usage: { input_tokens: 10, output_tokens: 30, cache_read_input_tokens: 200, cache_creation_input_tokens: 5 },
        },
      }),
    ].join("\n") + "\n");

    // Subagent sharing s-main sessionId
    writeFileSync(join(claudeSlug, "s-main", "subagents", "agent-1.jsonl"), [
      JSON.stringify({
        type: "assistant", entrypoint: "cli", sessionId: "s-main",
        cwd: `${FIXTURE_HOME}/.t3/worktrees/tokenlayer/t3-w1`, timestamp: afterMidnightIso,
        message: {
          id: "m-sub", role: "assistant", model: "claude-opus-5-5",
          usage: { input_tokens: 5, output_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 },
        },
      }),
    ].join("\n") + "\n");

    // Late harness file: starts undecided (ships as claude), then gets sdk-ts (reships as t3)
    const lateFile = join(claudeSlug, "late.jsonl");
    writeFileSync(lateFile, [
      JSON.stringify({
        type: "assistant", sessionId: "s-late", timestamp: afterMidnightIso,
        message: {
          id: "m-late-1", role: "assistant", model: "claude-sonnet-5-5",
          usage: { input_tokens: 8, output_tokens: 12, cache_read_input_tokens: 40, cache_creation_input_tokens: 6 },
        },
      }),
    ].join("\n") + "\n");

    // Codex session spanning d1 -> d2 (session_meta on d1, token_count on d2!)
    writeFileSync(join(codexRoot, "cx.jsonl"), [
      JSON.stringify({ type: "session_meta", timestamp: beforeMidnightIso, payload: { id: "cx-1", originator: "T3 Code", cwd: `${FIXTURE_HOME}/Gits/brainlayer` } }),
      JSON.stringify({ type: "turn_context", timestamp: beforeMidnightIso, payload: { model: "gpt-6.1-sol" } }),
      JSON.stringify({
        type: "event_msg", timestamp: beforeMidnightIso,
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 400, cached_input_tokens: 300, output_tokens: 40, reasoning_output_tokens: 10 },
            last_token_usage: { input_tokens: 400, cached_input_tokens: 300, output_tokens: 40, reasoning_output_tokens: 10 },
          },
        },
      }),
      // Duplicate rate-limit refresh (same total_token_usage)
      JSON.stringify({
        type: "event_msg", timestamp: beforeMidnightIso,
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 400, cached_input_tokens: 300, output_tokens: 40, reasoning_output_tokens: 10 },
            last_token_usage: { input_tokens: 400, cached_input_tokens: 300, output_tokens: 40, reasoning_output_tokens: 10 },
          },
        },
      }),
      // Next day turn inherits session_id, cwd, and model from d1!
      JSON.stringify({
        type: "event_msg", timestamp: afterMidnightIso,
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 700, cached_input_tokens: 550, output_tokens: 90, reasoning_output_tokens: 20 },
            last_token_usage: { input_tokens: 300, cached_input_tokens: 250, output_tokens: 50, reasoning_output_tokens: 10 },
          },
        },
      }),
    ].join("\n") + "\n");

    // Antigravity CLI + T3 Antigravity
    writeFileSync(join(agyCliRoot, "agy-s1", ".system_generated", "logs", "transcript.jsonl"), [
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: beforeMidnightIso, model: "gemini-4-neon-high", input_tokens: 120, output_tokens: 30, cache_read_tokens: 80 }),
    ].join("\n") + "\n");
    writeFileSync(join(t3AgyRoot, "p1", "antigravity-acp", "conversations", "tagy-s1.meta"), JSON.stringify({ cwd: `${FIXTURE_HOME}/Gits/voicelayer` }));
    writeFileSync(join(t3AgyRoot, "p1", "antigravity-acp", "brain", "tagy-s1", ".system_generated", "logs", "transcript.jsonl"), [
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: afterMidnightIso, model: "gemini-4-neon-xhigh", input_tokens: 250, output_tokens: 60, cache_read_tokens: 140 }),
    ].join("\n") + "\n");

    const roots = [
      { kind: "claude" as const, dir: claudeRoot },
      { kind: "codex" as const, dir: codexRoot },
      { kind: "antigravity-cli" as const, dir: agyCliRoot },
      { kind: "t3-antigravity" as const, dir: t3AgyRoot },
    ];
    const shipOpts = { machine: "m1", roots, clickhouse: ch.client, statePath: join(dir, "state.json"), rateBytesPerSec: 0 };
    await shipOnce(shipOpts);
    // Simulate unmerged ReplacingMergeTree duplicate + second generation replay!
    await shipOnce({ ...shipOpts, statePath: join(dir, "replay-state.json") });
    await ch.client.exec(
      "INSERT INTO tokenlayer.session_events SELECT machine, harness, path, concat(generation, '-dup'), byte_offset, content_hash, line_bytes, ts, session_id, session_alias, project, cwd, type, role, model, message_id, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, reasoning_tokens, credits, raw, ingested_at FROM tokenlayer.session_events",
    );

    const r1 = await rollupDaily(ch.client, { all: true });
    expect(r1.rowsWritten).toBeGreaterThan(0);

    const actual = (await ch.client.queryJSON<Record<string, unknown>>(
      "SELECT * FROM tokenlayer.usage_daily FINAL WHERE messages > 0 OR sessions > 0 ORDER BY day, machine, harness, project, model",
    )).map(pickMetrics);

    // Must match local aggregation of the exact same files 100%!
    const local = await aggregateLocalRoots({ machine: "m1", roots });
    const expected = local.rows.map(r => pickMetrics(r as unknown as Record<string, unknown>));
    expect(actual).toEqual(expected);

    // Must also equal direct deduplicated session_events totals per day x machine x harness!
    const fromDaily = await ch.client.queryJSON<Record<string, unknown>>(
      "SELECT day, machine, harness, sum(messages) AS msgs, sum(input_tokens) AS inp, sum(output_tokens) AS out, sum(cache_read_tokens) AS cr, sum(cache_creation_tokens) AS cw, sum(reasoning_tokens) AS reas FROM tokenlayer.usage_daily FINAL WHERE messages > 0 GROUP BY day, machine, harness ORDER BY day, machine, harness",
    );
    expect(fromDaily).toEqual([
      { day: d1, machine: "m1", harness: "antigravity", msgs: 1, inp: 120, out: 30, cr: 80, cw: 0, reas: 0 },
      { day: d1, machine: "m1", harness: "claude", msgs: 1, inp: 15, out: 25, cr: 100, cw: 20, reas: 4 },
      { day: d1, machine: "m1", harness: "t3", msgs: 1, inp: 100, out: 40, cr: 300, cw: 0, reas: 10 },
      { day: d2, machine: "m1", harness: "claude", msgs: 3, inp: 23, out: 52, cr: 290, cw: 11, reas: 0 },
      { day: d2, machine: "m1", harness: "t3", msgs: 2, inp: 300, out: 110, cr: 390, cw: 0, reas: 10 },
    ]);

    // Rerun inserts NOTHING (0 rows in usage_daily and 0 new rows in usage_daily_runs)
    const countBefore = Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily")).trim());
    const runsBefore = Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily_runs")).trim());
    const r2 = await rollupDaily(ch.client, { all: true });
    expect(r2.rowsWritten).toBe(0);
    expect(Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily")).trim())).toBe(countBefore);
    expect(Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily_runs")).trim())).toBe(runsBefore);

    // Late harness update: lateFile gets entrypoint: sdk-ts -> reships as t3; rollup must move it cleanly without doubling!
    writeFileSync(lateFile, [
      JSON.stringify({
        type: "assistant", sessionId: "s-late", timestamp: afterMidnightIso,
        message: {
          id: "m-late-1", role: "assistant", model: "claude-sonnet-5-5",
          usage: { input_tokens: 8, output_tokens: 12, cache_read_input_tokens: 40, cache_creation_input_tokens: 6 },
        },
      }),
      JSON.stringify({
        type: "assistant", entrypoint: "sdk-ts", sessionId: "s-late", timestamp: afterMidnightIso,
        message: {
          id: "m-late-2", role: "assistant", model: "claude-sonnet-5-5",
          usage: { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 10, cache_creation_input_tokens: 1 },
        },
      }),
    ].join("\n") + "\n");
    await shipOnce(shipOpts);
    const r3 = await rollupDaily(ch.client, { days: 7 });
    expect(r3.rowsWritten).toBeGreaterThan(0);

    const afterLate = (await ch.client.queryJSON<Record<string, unknown>>(
      "SELECT * FROM tokenlayer.usage_daily FINAL WHERE messages > 0 OR sessions > 0 ORDER BY day, machine, harness, project, model",
    )).map(pickMetrics);
    const localAfterLate = (await aggregateLocalRoots({ machine: "m1", roots })).rows.map(r => pickMetrics(r as unknown as Record<string, unknown>));
    expect(afterLate).toEqual(localAfterLate);
    // The vanished (d2, m1, claude, tokenlayer, claude-sonnet-5-5) key must NOT survive!
    expect(afterLate.find(r => r.day === d2 && r.harness === "claude" && r.model === "claude-sonnet-5-5")).toBeUndefined();
    expect(afterLate.find(r => r.day === d2 && r.harness === "t3" && r.model === "claude-sonnet-5-5")).toMatchObject({
      messages: 2, input_tokens: 10, output_tokens: 15, cache_read_tokens: 50, cache_creation_tokens: 7,
    });
  } finally {
    await ch.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);

test("30-day TTL boundary: backfill + rollup have zero gap, zero overlap (including UTC-vs-Israel midnight), and rerun inserts nothing", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/usage-daily-boundary-"));
  try {
    const claudeDir = join(dir, "claude", "-Users-example-Gits-tokenlayer");
    const agyDir = join(dir, "agy-cli");
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(join(agyDir, "agy-old", ".system_generated", "logs"), { recursive: true });

    const d35 = recentDay(35);
    const d31 = recentDay(31);
    const d30 = recentDay(30);
    const d29 = recentDay(29);
    const d2 = recentDay(2);
    // Israel midnight boundary of d30: 30 min after Israel midnight of d30 falls on UTC day d31 (EXPIRED by UTC TTL!),
    // while 12:00Z on d30 falls on UTC day d30 (SURVIVES in session_events until end of today UTC).
    const d30EarlyIlIso = new Date(israelDayStartUtcMs(d30) + 1_800_000).toISOString();
    expect(israelDay(Date.parse(d30EarlyIlIso))).toBe(d30);
    expect(d30EarlyIlIso.slice(0, 10)).toBe(d31);

    const claudeLine = (id: string, ts: string, out: number) => JSON.stringify({
      type: "assistant", entrypoint: "cli", sessionId: `s-${id}`,
      cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: ts,
      message: { id, role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    });

    writeFileSync(join(claudeDir, "history.jsonl"), [
      claudeLine("m35", `${d35}T12:00:00Z`, 100),
      claudeLine("m31", `${d31}T12:00:00Z`, 200),
      claudeLine("m30a", d30EarlyIlIso, 300),        // UTC d31 (TTL drops!), Israel d30
      claudeLine("m30b", `${d30}T12:00:00Z`, 400),   // UTC d30, Israel d30
      claudeLine("m29", `${d29}T12:00:00Z`, 500),    // UTC d29 (always alive), Israel d29
      claudeLine("m2", `${d2}T12:00:00Z`, 600),      // UTC d2 (always alive), Israel d2
    ].join("\n") + "\n");

    // Antigravity at d35 is TTL-exempt in session_events!
    writeFileSync(join(agyDir, "agy-old", ".system_generated", "logs", "transcript.jsonl"), [
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: `${d35}T12:00:00Z`, model: "gemini-4-neon-high", input_tokens: 77, output_tokens: 33, cache_read_tokens: 0 }),
    ].join("\n") + "\n");

    const roots = [
      { kind: "claude" as const, dir: join(dir, "claude") },
      { kind: "antigravity-cli" as const, dir: agyDir },
    ];
    await shipOnce({ machine: "m1", roots, clickhouse: ch.client, statePath: join(dir, "state.json"), rateBytesPerSec: 0 });
    // Force TTL evaluation so expired partitions (d35, d31) are actually dropped by ClickHouse!
    await ch.client.exec("OPTIMIZE TABLE tokenlayer.session_events FINAL");

    // Confirm d35 and d31 claude rows expired while d35 antigravity survived
    const remainingClaudeDays = (await ch.client.queryJSON<{ d: string }>(
      "SELECT DISTINCT toString(toDate(ts)) AS d FROM tokenlayer.session_events WHERE harness = 'claude' ORDER BY d",
    )).map(r => r.d);
    expect(remainingClaudeDays).not.toContain(d35);
    expect(remainingClaudeDays).not.toContain(d31);
    expect(remainingClaudeDays).toContain(d29);
    expect(remainingClaudeDays).toContain(d2);

    const agyCount = Number((await ch.client.exec("SELECT count() FROM tokenlayer.session_events WHERE harness = 'antigravity'")).trim());
    expect(agyCount).toBe(1);

    // 1. Run rollup-daily --all (fills live days >= liveStartDay + TTL-exempt antigravity)
    await rollupDaily(ch.client, { all: true });

    // 2. Run backfill-daily --apply (fills strictly < liveStartDay, no overlap!)
    const bf1 = await backfillDaily({
      machine: "m1",
      roots,
      clickhouse: ch.client,
      apply: true,
      since: addDays(d35, -5),
    });
    expect(bf1.rowsWritten).toBeGreaterThan(0);
    expect(bf1.cutoffDay).not.toBeNull();
    expect(bf1.firstDay).toBe(d35);
    expect(bf1.lastDay).toBe(addDays(bf1.cutoffDay!, -1));

    // Verify ZERO gap and ZERO overlap: combined usage_daily equals full local ground truth on EVERY day!
    const allDaily = await ch.client.queryJSON<Record<string, unknown>>(
      "SELECT * FROM tokenlayer.usage_daily FINAL WHERE messages > 0 ORDER BY day, machine, harness, project, model",
    );
    const localTruth = await aggregateLocalRoots({ machine: "m1", roots });
    expect(allDaily.map(pickMetrics)).toEqual(localTruth.rows.map(r => pickMetrics(r as unknown as Record<string, unknown>)));

    // Specifically verify Israel d30 has BOTH m30a (300) + m30b (400) = 700 output tokens, from backfill!
    const d30Row = allDaily.find(r => r.day === d30 && r.harness === "claude");
    expect(d30Row).toMatchObject({ messages: 2, output_tokens: 700, source: "backfill" });
    // Antigravity at d35 came from rollup (TTL-exempt, no overlap from backfill!)
    const agyRow = allDaily.find(r => r.day === d35 && r.harness === "antigravity");
    expect(agyRow).toMatchObject({ messages: 1, input_tokens: 77, output_tokens: 33, source: "rollup" });
    // Live days came from rollup
    const d2Row = allDaily.find(r => r.day === d2 && r.harness === "claude");
    expect(d2Row).toMatchObject({ messages: 1, output_tokens: 600, source: "rollup" });

    // Provenance recorded in usage_daily_runs
    const runs = await ch.client.queryJSON<Record<string, unknown>>(
      "SELECT kind, machine, first_day, last_day, cutoff_day, source_paths, rows_written FROM tokenlayer.usage_daily_runs ORDER BY ran_at, kind",
    );
    const bfRun = runs.find(r => r.kind === "backfill");
    expect(bfRun).toBeDefined();
    expect(Number(bfRun!.source_paths)).toBeGreaterThanOrEqual(1);
    expect(bfRun!.first_day).toBe(d35);
    expect(bfRun!.last_day).toBe(addDays(bf1.cutoffDay!, -1));

    // 3. Rerun backfill-daily --apply -> inserts NOTHING!
    const physicalBefore = Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily")).trim());
    const runsBefore = Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily_runs")).trim());
    const bf2 = await backfillDaily({
      machine: "m1",
      roots,
      clickhouse: ch.client,
      apply: true,
      since: addDays(d35, -5),
    });
    expect(bf2.rowsWritten).toBe(0);
    expect(Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily")).trim())).toBe(physicalBefore);
    expect(Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily_runs")).trim())).toBe(runsBefore);
  } finally {
    await ch.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);

test("CLI bin/tokenlayer backfill-daily --dry-run and --apply work end-to-end against throwaway ClickHouse", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/usage-daily-cli-"));
  try {
    const claudeDir = join(dir, "claude", "-Users-example-Gits-tokenlayer");
    mkdirSync(claudeDir, { recursive: true });
    const d40 = recentDay(40);
    writeFileSync(join(claudeDir, "s1.jsonl"), JSON.stringify({
      type: "assistant", entrypoint: "cli", sessionId: "s-cli",
      cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: `${d40}T12:00:00Z`,
      message: { id: "m-cli", role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 33, cache_creation_input_tokens: 44 } },
    }) + "\n");

    const env = {
      ...process.env,
      TOKENLAYER_ENV_FILES: join(dir, "nonexistent.env"),
      TOKENLAYER_MACHINE: "m1",
      TOKENLAYER_CLAUDE_DIR: join(dir, "claude"),
      TOKENLAYER_CODEX_DIR: join(dir, "empty-codex"),
      TOKENLAYER_ANTIGRAVITY_CLI_DIR: join(dir, "empty-agy"),
      TOKENLAYER_T3_ANTIGRAVITY_DIR: join(dir, "empty-t3-agy"),
      TOKENLAYER_KIRO_DIR: join(dir, "empty-kiro"),
      TOKENLAYER_CURSOR_DIR: join(dir, "empty-cursor"),
      CLICKHOUSE_URL: ch.client.config.url,
      CLICKHOUSE_USER: ch.client.config.user,
      CLICKHOUSE_PASSWORD: ch.client.config.password,
      CLICKHOUSE_DB: ch.client.config.database,
    };

    const dry = Bun.spawnSync(["/bin/sh", "bin/tokenlayer", "backfill-daily", "--dry-run", "--since", addDays(d40, -1)], { env });
    expect(dry.exitCode).toBe(0);
    const dryOut = dry.stdout.toString("utf8");
    expect(dryOut).toContain("dry-run");
    expect(dryOut).toContain("claude");
    expect(dryOut).toContain(d40.slice(0, 7));
    expect(Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily")).trim())).toBe(0);

    const applied = Bun.spawnSync(["/bin/sh", "bin/tokenlayer", "backfill-daily", "--apply", "--since", addDays(d40, -1)], { env });
    expect(applied.exitCode).toBe(0);
    expect(Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily FINAL")).trim())).toBe(1);

    // Rerun writes 0 rows
    const rerun = Bun.spawnSync(["/bin/sh", "bin/tokenlayer", "backfill-daily", "--apply", "--since", addDays(d40, -1)], { env });
    expect(rerun.exitCode).toBe(0);
    expect(rerun.stdout.toString("utf8")).toContain("rows_written=0");
  } finally {
    await ch.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);
