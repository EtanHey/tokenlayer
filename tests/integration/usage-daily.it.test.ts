import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "../support/clickhouse-gate";
import { FIXTURE_HOME, recentDay } from "../support/recent-day";
import { applySchema } from "../../src/lib/schema";
import { ClickHouse } from "../../src/lib/clickhouse";
import { startLocalClickHouse } from "../../src/lib/local-clickhouse";
import { SESSION_RETENTION_DAYS } from "../../src/lib/session-retention";
import { shipOnce } from "../../src/ship/ship";
import { spendAll, spendMetaSQL, spendRowsSQL, type SpendMeta, type SpendQueryRow } from "../../src/dashboard/spend";
import { addDays, israelDay, israelDayStartUtcMs } from "../../src/usage-daily/types";
import { aggregateLocalRoots } from "../../src/usage-daily/aggregate";
import { rollupDaily } from "../../src/usage-daily/rollup";
import { backfillDaily } from "../../src/usage-daily/backfill";
import { readExistingDaily, writeDailyDiff } from "../../src/usage-daily/store";

const pickMetrics = (r: Record<string, unknown>) => ({
  day: String(r.day),
  machine: String(r.machine),
  harness: String(r.harness),
  client: String(r.client),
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

test("T3 Codex keeps counting after the marker partition expires", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/marker-expiry-"));
  try {
    const day = recentDay(2), next = recentDay(1), first = recentDay(25);
    const marker = (id: string, date: string) => ({ type: "session_meta", timestamp: date + "T12:00:00Z", payload: { id, originator: "T3 Code" } });
    const usage = (date: string, input_tokens: number) => ({
      type: "event_msg", timestamp: date + "T12:00:00Z", payload: { type: "token_count",
        info: { total_token_usage: { input_tokens }, last_token_usage: { input_tokens } } },
    });
    const append = (id: string, ...lines: object[]) => writeFileSync(join(dir, id + ".jsonl"),
      lines.map(line => JSON.stringify(line)).join("\n") + "\n", { flag: "a" });
    const ship = () => shipOnce({ machine: "m1", roots: [{ kind: "codex", dir }], clickhouse: ch.client,
      statePath: join(dir, "ship.json"), rateBytesPerSec: 0 });
    const run = (full = false) => rollupDaily(ch.client, { statePath: join(dir, "daily.json"), full });
    const read = () => ch.client.queryJSON("SELECT day, harness, client, input_tokens FROM tokenlayer.usage_daily FINAL WHERE messages > 0 ORDER BY day");
    const row = (day: string, input_tokens: number) => ({ day, harness: "codex", client: "t3-code", input_tokens });
    append("old", marker("old", first), usage(day, 100));
    await ship();
    await run();
    expect(await read()).toEqual([row(day, 100)]);
    await ch.client.exec(`ALTER TABLE tokenlayer.session_events DROP PARTITION ID '${first.replaceAll("-", "")}'`);
    append("old", usage(day, 400));
    append("new", marker("new", day), usage(day, 40));
    await ship();
    for (const full of [false, true]) {
      const result = await run(full);
      expect({ held: result.heldGroups, stored: await read() }).toEqual({ held: [], stored: [row(day, 540)] });
    }
    append("old", usage(next, 50));
    await ship();
    expect((await run()).heldGroups).toEqual([]);
    expect(await read()).toEqual([row(day, 540), row(next, 50)]);
  } finally {
    await ch.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);

test("T3 Codex markers survive both daily writers and Spend without counting history twice", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/t3-codex-"));
  try {
    const day = recentDay(1), missing = recentDay(2), timestamp = `${day}T12:00:00Z`;
    const cwd = `${FIXTURE_HOME}/Gits/tokenlayer`, model = "gpt-6.1-sol";
    const roots = [{ kind: "codex", dir: join(dir, "codex") }, { kind: "claude", dir: join(dir, "claude") }] as const;
    for (const root of roots) mkdirSync(root.dir);
    const write = (path: string, lines: object[]) =>
      writeFileSync(path, lines.map(line => JSON.stringify({ timestamp, ...line })).join("\n") + "\n");
    for (const [id, input_tokens, origins] of [
      ["plain", 11, ["T3 Code"]], ["unknown", 17, ["T3 Code"]], ["resume", 23, ["T3 Code", "codex-tui"]],
    ] as const) {
      const usage = { input_tokens, output_tokens: 0 };
      write(join(roots[0].dir, id + ".jsonl"), [
        ...origins.map(originator => ({ type: "session_meta", payload: { id, cwd, originator } })),
        ...(id === "unknown" ? [] : [{ type: "turn_context", payload: { model } }]),
        { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: usage, last_token_usage: usage } } },
      ]);
    }
    // The head identifies T3, but no user or assistant line identifies a launcher. Even the same model proves nothing.
    write(join(roots[1].dir, "legacy.jsonl"), [
      { type: "queue-operation", entrypoint: "sdk-ts", timestamp: recentDay(3) + "T12:00:00Z" },
      { type: "assistant", sessionId: "legacy", cwd, message: { role: "assistant", id: "m", model, usage: { input_tokens: 7 } } },
    ]);
    const opts = { machine: "m1", roots: [...roots] };
    await shipOnce({ ...opts, clickhouse: ch.client, statePath: join(dir, "ship.json"), rateBytesPerSec: 0 });
    const local = await aggregateLocalRoots(opts);
    const old = (day: string, model: string, input_tokens: number, messages: number) => ({
      day, machine: "m1", project: "tokenlayer", model, harness: "t3", client: "t3-code", input_tokens, messages,
      sessions: messages, source_paths: messages, source: "rollup", updated_at: day + " 12:00:00.000",
    });
    await ch.client.insert("usage_daily", [old(day, model, 41, 3), old(day, "", 17, 1), old(missing, "", 5, 1)]);
    const totals = () => ch.client.queryJSON("SELECT day, sum(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens) AS n FROM tokenlayer.usage_daily FINAL GROUP BY day ORDER BY day");
    const before = await totals();
    const run = (client = ch.client) => rollupDaily(client, { statePath: join(dir, "daily.json") });
    // Interrupt after the monthly INSERT but before the separate provenance write.
    class Interrupted extends ClickHouse {
      override async insert(table: string, rows: readonly unknown[], token?: string) {
        if (table === "usage_daily_runs") throw new Error("interrupted before run log");
        await super.insert(table, rows, token);
      }
    }
    await expect(run(new Interrupted(ch.client.config))).rejects.toThrow("interrupted before run log");
    const sql = await ch.client.queryJSON<SpendQueryRow>(spendRowsSQL(day, day, "day"));
    const [meta] = await ch.client.queryJSON<SpendMeta>(spendMetaSQL);
    const spend = spendAll(sql, meta!, "week");
    const marked = [
      ["codex", "t3-code", "", 17], ["codex", "t3-code", model, 34], ["t3", "t3-code", model, 7],
    ];
    expect({
      local: local.rows.map(r => [r.harness, r.client, r.model, r.input_tokens]).sort(),
      sql: sql.map(r => [r.harness, r.client, r.model, Number(r.input)]).sort(),
      locations: spend.rows[0]?.locations,
    }).toEqual({ local: marked, sql: marked, locations: { t3: 51, "t3-or-sdk": 7 } });
    expect(spend.rows[0]?.agents.codex).toBe(58);
    expect(before).toEqual([{ day: missing, n: 5 }, { day, n: 58 }]);
    expect(await totals()).toEqual(before);
    expect(await ch.client.queryJSON<SpendQueryRow>(spendRowsSQL(missing, missing, "day")))
      .toMatchObject([{ harness: "t3", client: "t3-code", input: 5 }]);
    expect(await run()).toMatchObject({ rowsWritten: 0, tombstonesWritten: 0 });
  } finally {
    await ch.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);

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

    // Late harness file: starts undecided (ships as claude / client other), then gets sdk-ts (reships as t3; rolls up as claude / client agent-sdk, launcher not recorded)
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

    // Claude headless (sdk-cli) appearing AFTER >64 KiB of padding -> both rollup & backfill classify as claude-code-scripted
    const padLine = JSON.stringify({ type: "queue-operation", timestamp: afterMidnightIso, detail: "p".repeat(4000) });
    writeFileSync(join(claudeSlug, "scripted-late-ep.jsonl"), [
      ...Array.from({ length: 18 }, () => padLine),
      JSON.stringify({
        type: "assistant", entrypoint: "sdk-cli", sessionId: "s-scripted",
        cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: afterMidnightIso,
        message: {
          id: "m-sc-1", role: "assistant", model: "claude-sonnet-5-5",
          usage: { input_tokens: 3, output_tokens: 7, cache_read_input_tokens: 20, cache_creation_input_tokens: 2 },
        },
      }),
    ].join("\n") + "\n");

    // Claude entrypoint: t3-code -> fixed parse.ts ships as harness t3; T3's own stamp rolls up as client t3-stamped
    writeFileSync(join(claudeSlug, "t3-code.jsonl"), [
      JSON.stringify({
        type: "assistant", entrypoint: "t3-code", sessionId: "s-t3c",
        cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: afterMidnightIso,
        message: {
          id: "m-t3c-1", role: "assistant", model: "claude-opus-5-5",
          usage: { input_tokens: 4, output_tokens: 8, cache_read_input_tokens: 10, cache_creation_input_tokens: 1 },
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

    // Codex originators: codex-tui -> codex-cli, codex_sdk_ts -> codex-scripted, Codex Desktop -> codex-desktop, probe -> other
    for (const [name, orig, out] of [
      ["cx-tui.jsonl", "codex-tui", 11],
      ["cx-sdk.jsonl", "codex_sdk_ts", 13],
      ["cx-desk.jsonl", "Codex Desktop", 17],
      ["cx-probe.jsonl", "brainlayer-harness-probe", 19],
    ] as const) {
      writeFileSync(join(codexRoot, name), [
        JSON.stringify({ type: "session_meta", timestamp: afterMidnightIso, payload: { id: name, originator: orig, cwd: `${FIXTURE_HOME}/Gits/golems` } }),
        JSON.stringify({ type: "turn_context", timestamp: afterMidnightIso, payload: { model: "gpt-6.1-sol" } }),
        JSON.stringify({
          type: "event_msg", timestamp: afterMidnightIso,
          payload: { type: "token_count", info: { total_token_usage: { input_tokens: 20, cached_input_tokens: 0, output_tokens: out }, last_token_usage: { input_tokens: 20, cached_input_tokens: 0, output_tokens: out } } },
        }),
      ].join("\n") + "\n");
    }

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
      "SELECT * FROM tokenlayer.usage_daily FINAL WHERE messages > 0 OR sessions > 0 ORDER BY day, machine, harness, client, project, model",
    )).map(pickMetrics);

    // Must match local aggregation of the exact same files 100%!
    const local = await aggregateLocalRoots({ machine: "m1", roots });
    const expected = local.rows.map(r => pickMetrics(r as unknown as Record<string, unknown>));
    expect(actual).toEqual(expected);

    // N2: rollup source_paths counts distinct (machine, path) across all owned rows, not the sum across buckets!
    // 12 distinct files contributed (s-main + cx each span d1 and d2, so sum(row.source_paths) = 14 > 12).
    expect(r1.sourcePaths).toBe(local.contributingPaths);
    expect(r1.sourcePaths).toBe(12);
    const [r1Run] = await ch.client.queryJSON<{ source_paths: string | number }>(
      "SELECT source_paths FROM tokenlayer.usage_daily_runs ORDER BY ran_at DESC LIMIT 1",
    );
    expect(Number(r1Run!.source_paths)).toBe(12);

    // Must equal direct deduplicated session_events totals per day x machine x harness x client!
    const fromDaily = await ch.client.queryJSON<Record<string, unknown>>(
      "SELECT day, machine, harness, client, sum(messages) AS msgs, sum(input_tokens) AS inp, sum(output_tokens) AS out, sum(cache_read_tokens) AS cr, sum(cache_creation_tokens) AS cw, sum(reasoning_tokens) AS reas FROM tokenlayer.usage_daily FINAL WHERE messages > 0 GROUP BY day, machine, harness, client ORDER BY day, machine, harness, client",
    );
    expect(fromDaily).toEqual([
      { day: d1, machine: "m1", harness: "antigravity", client: "agy", msgs: 1, inp: 120, out: 30, cr: 80, cw: 0, reas: 0 },
      { day: d1, machine: "m1", harness: "claude", client: "claude-code", msgs: 1, inp: 15, out: 25, cr: 100, cw: 20, reas: 4 },
      { day: d1, machine: "m1", harness: "codex", client: "t3-code", msgs: 1, inp: 100, out: 40, cr: 300, cw: 0, reas: 10 },
      { day: d2, machine: "m1", harness: "antigravity", client: "t3-code", msgs: 1, inp: 250, out: 60, cr: 140, cw: 0, reas: 0 },
      { day: d2, machine: "m1", harness: "claude", client: "claude-code", msgs: 2, inp: 15, out: 40, cr: 250, cw: 5, reas: 0 },
      { day: d2, machine: "m1", harness: "claude", client: "claude-code-scripted", msgs: 1, inp: 3, out: 7, cr: 20, cw: 2, reas: 0 },
      { day: d2, machine: "m1", harness: "claude", client: "other", msgs: 1, inp: 8, out: 12, cr: 40, cw: 6, reas: 0 },
      { day: d2, machine: "m1", harness: "codex", client: "codex-cli", msgs: 1, inp: 20, out: 11, cr: 0, cw: 0, reas: 0 },
      { day: d2, machine: "m1", harness: "codex", client: "codex-desktop", msgs: 1, inp: 20, out: 17, cr: 0, cw: 0, reas: 0 },
      { day: d2, machine: "m1", harness: "codex", client: "codex-scripted", msgs: 1, inp: 20, out: 13, cr: 0, cw: 0, reas: 0 },
      { day: d2, machine: "m1", harness: "codex", client: "other", msgs: 1, inp: 20, out: 19, cr: 0, cw: 0, reas: 0 },
      // Codex originator "T3 Code" keeps t3-code; the Claude file T3 stamped itself is t3-stamped (#307 R1-2).
      { day: d2, machine: "m1", harness: "codex", client: "t3-code", msgs: 1, inp: 50, out: 50, cr: 250, cw: 0, reas: 10 },
      { day: d2, machine: "m1", harness: "t3", client: "t3-stamped", msgs: 1, inp: 4, out: 8, cr: 10, cw: 1, reas: 0 },
    ]);

    // Rerun inserts NOTHING (0 rows in usage_daily and 0 new rows in usage_daily_runs)
    const countBefore = Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily")).trim());
    const runsBefore = Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily_runs")).trim());
    const r2 = await rollupDaily(ch.client, { all: true });
    expect(r2.rowsWritten).toBe(0);
    expect(Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily")).trim())).toBe(countBefore);
    expect(Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily_runs")).trim())).toBe(runsBefore);

    // Historical session_events row shipped before parse.ts fix (harness='claude', raw entrypoint='t3-code'):
    // rollup keeps harness='claude' for session_events parity AND classifies client='t3-stamped' (T3's own stamp)!
    const legacyT3Raw = JSON.stringify({
      type: "assistant", entrypoint: "t3-code", sessionId: "s-legacy-t3",
      cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: afterMidnightIso,
      message: { id: "m-legacy-t3", role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 9, output_tokens: 21 } },
    });
    await ch.client.insert("session_events", [{
      machine: "m1", harness: "claude", path: "/legacy/t3-claude.jsonl", generation: "g-legacy",
      byte_offset: 0, content_hash: "h-legacy", line_bytes: legacyT3Raw.length,
      ts: afterMidnightIso.replace("T", " ").replace("Z", ""),
      session_id: "s-legacy-t3", session_alias: "", project: "tokenlayer", cwd: `${FIXTURE_HOME}/Gits/tokenlayer`,
      type: "assistant", role: "assistant", model: "claude-opus-5-5", message_id: "m-legacy-t3",
      input_tokens: 9, output_tokens: 21, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0,
      credits: null, raw: legacyT3Raw,
    }]);
    await rollupDaily(ch.client, { days: 7 });
    const legacyRows = (await ch.client.queryJSON<Record<string, unknown>>(
      `SELECT * FROM tokenlayer.usage_daily FINAL WHERE day = '${d2}' AND harness = 'claude' AND client = 't3-stamped' AND messages > 0`,
    )).map(pickMetrics);
    expect(legacyRows).toEqual([{
      day: d2, machine: "m1", harness: "claude", client: "t3-stamped", project: "tokenlayer", model: "claude-opus-5-5",
      sessions: 1, messages: 1, input_tokens: 9, output_tokens: 21, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, source_paths: 1,
    }]);

    // Late harness update: lateFile gets entrypoint: sdk-ts -> reships as t3, rolls up as claude / agent-sdk; rollup must move it cleanly without doubling!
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
      "SELECT * FROM tokenlayer.usage_daily FINAL WHERE (messages > 0 OR sessions > 0) AND NOT (harness = 'claude' AND client = 't3-stamped') ORDER BY day, machine, harness, client, project, model",
    )).map(pickMetrics);
    const localAfterLate = (await aggregateLocalRoots({ machine: "m1", roots })).rows.map(r => pickMetrics(r as unknown as Record<string, unknown>));
    expect(afterLate).toEqual(localAfterLate);
    // The vanished (d2, m1, claude, other, tokenlayer, claude-sonnet-5-5) key must NOT survive!
    expect(afterLate.find(r => r.day === d2 && r.harness === "claude" && r.client === "other" && r.model === "claude-sonnet-5-5")).toBeUndefined();
    expect(afterLate.find(r => r.day === d2 && r.harness === "t3" && r.model === "claude-sonnet-5-5")).toBeUndefined();
    expect(afterLate.find(r => r.day === d2 && r.harness === "claude" && r.client === "agent-sdk" && r.model === "claude-sonnet-5-5")).toMatchObject({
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

    // Use the same clock and UTC interval as the server's TTL. The oldest
    // partially retained Israel day advances at its own midnight, before UTC midnight.
    const [{ expiry_ms }] = await ch.client.queryJSON<{ expiry_ms: string }>(
      `SELECT toUnixTimestamp64Milli(now64(3, 'UTC') - INTERVAL ${SESSION_RETENTION_DAYS} DAY) AS expiry_ms`,
    );
    const d30 = israelDay(Number(expiry_ms));
    const d35 = addDays(d30, -5);
    const d31 = addDays(d30, -1);
    const d29 = addDays(d30, 1);
    const d2 = recentDay(2);
    // The midnight row on Israel d30 expires with UTC d31. The early d29 row
    // keeps UTC d30 live even if the clock crosses the next cutover during the test.
    const d30EarlyIlIso = new Date(israelDayStartUtcMs(d30)).toISOString();
    const d29EarlyIlIso = new Date(israelDayStartUtcMs(d29) + 30 * 60_000).toISOString();
    expect(israelDay(Date.parse(d30EarlyIlIso))).toBe(d30);
    expect(d30EarlyIlIso.slice(0, 10)).toBe(d31);
    expect(israelDay(Date.parse(d29EarlyIlIso))).toBe(d29);
    expect(d29EarlyIlIso.slice(0, 10)).toBe(d30);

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
      claudeLine("m29", d29EarlyIlIso, 500),         // UTC d30 (still live), Israel d29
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

    // Confirm UTC d35 and d31 expired, UTC d30 remains live, and d35 antigravity survived.
    const remainingClaudeDays = (await ch.client.queryJSON<{ d: string }>(
      "SELECT DISTINCT toString(toDate(ts)) AS d FROM tokenlayer.session_events WHERE harness = 'claude' ORDER BY d",
    )).map(r => r.d);
    expect(remainingClaudeDays).not.toContain(d35);
    expect(remainingClaudeDays).not.toContain(d31);
    expect(remainingClaudeDays).toContain(d30);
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
    expect(bf1.cutoffDay).toBe(d29);
    expect(bf1.firstDay).toBe(d35);
    expect(bf1.lastDay).toBe(addDays(bf1.cutoffDay!, -1));

    // Verify ZERO gap and ZERO overlap: combined usage_daily equals full local ground truth on EVERY day!
    const allDaily = await ch.client.queryJSON<Record<string, unknown>>(
      "SELECT * FROM tokenlayer.usage_daily FINAL WHERE messages > 0 ORDER BY day, machine, harness, client, project, model",
    );
    const localTruth = await aggregateLocalRoots({ machine: "m1", roots });
    expect(allDaily.map(pickMetrics)).toEqual(localTruth.rows.map(r => pickMetrics(r as unknown as Record<string, unknown>)));

    // Specifically verify Israel d30 has BOTH m30a (300) + m30b (400) = 700 output tokens, from backfill!
    const d30Row = allDaily.find(r => r.day === d30 && r.harness === "claude");
    expect(d30Row).toMatchObject({ messages: 2, output_tokens: 700, source: "backfill", client: "claude-code" });
    // N7 overlap assertions: d29 (the exact live cutoff day) came from rollup with ZERO backfill writes, and d30 has ZERO rollup writes!
    const d29Row = allDaily.find(r => r.day === d29 && r.harness === "claude");
    expect(d29Row).toMatchObject({ messages: 1, output_tokens: 500, source: "rollup", client: "claude-code" });
    expect(Number((await ch.client.exec(`SELECT count() FROM tokenlayer.usage_daily WHERE day = '${d29}' AND source = 'backfill'`)).trim())).toBe(0);
    expect(Number((await ch.client.exec(`SELECT count() FROM tokenlayer.usage_daily WHERE day = '${d30}' AND source = 'rollup'`)).trim())).toBe(0);
    // Antigravity at d35 came from rollup (TTL-exempt, no overlap from backfill!)
    const agyRow = allDaily.find(r => r.day === d35 && r.harness === "antigravity");
    expect(agyRow).toMatchObject({ messages: 1, input_tokens: 77, output_tokens: 33, source: "rollup", client: "agy" });
    // Live days came from rollup
    const d2Row = allDaily.find(r => r.day === d2 && r.harness === "claude");
    expect(d2Row).toMatchObject({ messages: 1, output_tokens: 600, source: "rollup", client: "claude-code" });

    // Provenance recorded in usage_daily_runs
    const runs = await ch.client.queryJSON<Record<string, unknown>>(
      "SELECT kind, machine, first_day, last_day, cutoff_day, source_paths, rows_written FROM tokenlayer.usage_daily_runs ORDER BY ran_at, kind",
    );
    const bfRun = runs.find(r => r.kind === "backfill");
    expect(bfRun).toBeDefined();
    expect(Number(bfRun!.source_paths)).toBeGreaterThanOrEqual(1);
    expect(bfRun!.first_day).toBe(d35);
    expect(bfRun!.last_day).toBe(addDays(bf1.cutoffDay!, -1));

    // 3. Rerun backfill-daily --apply -> skips all existing machine-days and inserts NOTHING!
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
    expect(bf2.skippedExistingDays).toEqual([d35, d31, d30]);
    expect(Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily")).trim())).toBe(physicalBefore);
    expect(Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily_runs")).trim())).toBe(runsBefore);
  } finally {
    await ch.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);

test("N6 & N1: disjoint rewritten generation counts both generations, and per-run nonce preserves A -> B -> A transitions", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/usage-daily-n6n1-"));
  try {
    const claudeSlug = join(dir, "claude", "-Users-example-Gits-tokenlayer");
    mkdirSync(claudeSlug, { recursive: true });
    const d2 = recentDay(2);
    const targetFile = join(claudeSlug, "rewritten.jsonl");
    const makeLine = (id: string, out: number) => JSON.stringify({
      type: "assistant", entrypoint: "cli", sessionId: "s-rw",
      cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: `${d2}T12:00:00Z`,
      message: { id, role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    });

    const shipOpts = { machine: "m1", roots: [{ kind: "claude" as const, dir: join(dir, "claude") }], clickhouse: ch.client, statePath: join(dir, "state.json"), rateBytesPerSec: 0 };
    // Generation 1: content A at offset 0
    writeFileSync(targetFile, makeLine("m-gen1", 50) + "\n");
    await shipOnce(shipOpts);
    // Identical-content duplicate generation -> must collapse
    await ch.client.exec(
      "INSERT INTO tokenlayer.session_events SELECT machine, harness, path, concat(generation, '-dup'), byte_offset, content_hash, line_bytes, ts, session_id, session_alias, project, cwd, type, role, model, message_id, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, reasoning_tokens, credits, raw, ingested_at FROM tokenlayer.session_events",
    );
    // Generation 2: rewritten file with DIFFERENT content at offset 0 (disjoint content_hash) -> must count BOTH generations!
    writeFileSync(targetFile, makeLine("m-gen2", 70) + "\n");
    await shipOnce(shipOpts);

    const r = await rollupDaily(ch.client, { all: true });
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({
      day: d2, machine: "m1", harness: "claude", client: "claude-code", project: "tokenlayer", model: "claude-opus-5-5",
      messages: 2, input_tokens: 20, output_tokens: 120,
    });

    // N1: A -> B -> A round-trip on the same key must NOT have the third insert silently dropped by dedup window!
    const d5 = recentDay(5);
    const rowA = {
      day: d5, machine: "m1", harness: "claude", client: "claude-code", project: "tokenlayer", model: "claude-opus-5-5",
      sessions: 1, messages: 1, input_tokens: 10, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0,
      source: "rollup" as const, source_paths: 1,
    };
    const rowB = { ...rowA, output_tokens: 200 };
    await writeDailyDiff(ch.client, [rowA], { kind: "rollup", machine: "m1", sourcePaths: 1, existing: await readExistingDaily(ch.client, { machine: "m1", minDay: d5, maxDay: d5 }) });
    await Bun.sleep(5);
    await writeDailyDiff(ch.client, [rowB], { kind: "rollup", machine: "m1", sourcePaths: 1, existing: await readExistingDaily(ch.client, { machine: "m1", minDay: d5, maxDay: d5 }) });
    await Bun.sleep(5);
    await writeDailyDiff(ch.client, [rowA], { kind: "rollup", machine: "m1", sourcePaths: 1, existing: await readExistingDaily(ch.client, { machine: "m1", minDay: d5, maxDay: d5 }) });

    const finalD5 = await ch.client.queryJSON<{ output_tokens: string | number }>(
      `SELECT output_tokens FROM tokenlayer.usage_daily FINAL WHERE day = '${d5}' AND machine = 'm1'`,
    );
    expect(finalD5).toHaveLength(1);
    expect(Number(finalD5[0]!.output_tokens)).toBe(100);
  } finally {
    await ch.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);

test("MF1: backfill skips existing machine-days by default, --replace supersedes labels to one row, and refuses lower totals without --allow-lower", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/usage-daily-mf1-"));
  try {
    const d41 = recentDay(41);
    const d40 = recentDay(40);
    const d2 = recentDay(2);
    const claudeSlug = join(dir, "claude", "-Users-example-Gits-tokenlayer");
    mkdirSync(claudeSlug, { recursive: true });
    const line = (id: string, ts: string, ep: string, out: number) => JSON.stringify({
      type: "assistant", entrypoint: ep, sessionId: `s-${id}`, cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: ts,
      message: { id, role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    });

    // Live row so m1 has a floor (~d2)
    await ch.client.insert("session_events", [{
      machine: "m1", harness: "claude", path: "/x/live.jsonl", generation: "g", byte_offset: 0, content_hash: "h", line_bytes: 1,
      ts: `${d2} 12:00:00.000`, session_id: "s2", session_alias: "", project: "", cwd: "", type: "assistant", role: "assistant",
      model: "claude-opus-5-5", message_id: "m2", input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, credits: null, raw: "{}",
    }]);

    // 1. Reviewer's exact MF1 repro: rollup wrote d40 under harness='claude', disk now classifies as harness='t3' (t3-code)
    writeFileSync(join(claudeSlug, "s1.jsonl"), line("m40", `${d40}T12:00:00Z`, "t3-code", 100) + "\n");
    await ch.client.insert("usage_daily", [{
      day: d40, machine: "m1", harness: "claude", client: "t3-code", project: "tokenlayer", model: "claude-opus-5-5",
      sessions: 1, messages: 1, input_tokens: 10, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0,
      source: "rollup", source_paths: 1,
    }]);
    const roots = [{ kind: "claude" as const, dir: join(dir, "claude") }];

    const defRes = await backfillDaily({ machine: "m1", roots, clickhouse: ch.client, apply: true, since: recentDay(45) });
    expect(defRes.rowsWritten).toBe(0);
    expect(defRes.skippedExistingDays).toEqual([d40]);
    const afterDefault = await ch.client.queryJSON<{ harness: string; client: string; source: string; output_tokens: string | number }>(
      `SELECT harness, client, source, output_tokens FROM tokenlayer.usage_daily FINAL WHERE day = '${d40}' AND messages > 0 ORDER BY harness`,
    );
    expect(afterDefault).toHaveLength(1);
    expect(afterDefault.reduce((s, r) => s + Number(r.output_tokens), 0)).toBe(100);

    // 2. --replace after label change supersedes the old claude row and leaves exactly ONE active row (t3 / t3-code)
    await Bun.sleep(5);
    const repRes = await backfillDaily({ machine: "m1", roots, clickhouse: ch.client, apply: true, replace: true, since: recentDay(45) });
    expect(repRes.replacedDays).toEqual([d40]);
    expect(repRes.tombstonesWritten).toBe(1);
    expect(repRes.rowsWritten).toBe(2); // 1 tombstone + 1 replacement row
    const afterReplace = await ch.client.queryJSON<{ harness: string; client: string; source: string; output_tokens: string | number }>(
      `SELECT harness, client, source, output_tokens FROM tokenlayer.usage_daily FINAL WHERE day = '${d40}' AND messages > 0 ORDER BY harness`,
    );
    expect(afterReplace).toEqual([{ harness: "t3", client: "t3-stamped", source: "backfill", output_tokens: 100 }]);

    // 3. Lower total refusal: add a second harness (codex, 390 tokens) on d40 so d40 total = 500, plus d41 = 100;
    //    local files have d40 = 110 (LOWER!) and d41 = 210 (higher). Without --allow-lower, refuses atomically!
    await ch.client.insert("usage_daily", [
      {
        day: d40, machine: "m1", harness: "codex", client: "codex-cli", project: "golems", model: "gpt-6.1-sol",
        sessions: 1, messages: 1, input_tokens: 90, output_tokens: 300, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0,
        source: "rollup", source_paths: 1,
      },
      {
        day: d41, machine: "m1", harness: "claude", client: "claude-code", project: "tokenlayer", model: "claude-opus-5-5",
        sessions: 1, messages: 1, input_tokens: 10, output_tokens: 90, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0,
        source: "backfill", source_paths: 1,
      },
    ]);
    writeFileSync(join(claudeSlug, "s41.jsonl"), line("m41", `${d41}T12:00:00Z`, "cli", 200) + "\n");

    let refusedErr = "";
    try {
      await backfillDaily({ machine: "m1", roots, clickhouse: ch.client, apply: true, replace: true, since: recentDay(45) });
    } catch (err) {
      refusedErr = err instanceof Error ? err.message : String(err);
    }
    expect(refusedErr).toContain("refusing --replace");
    expect(refusedErr).toContain(d40);
    expect(refusedErr).toContain("old=500");
    expect(refusedErr).toContain("new=110");
    // Neither d40 nor d41 was modified!
    const d40Still = await ch.client.queryJSON<{ harness: string; output_tokens: string | number }>(
      `SELECT harness, output_tokens FROM tokenlayer.usage_daily FINAL WHERE day = '${d40}' AND messages > 0 ORDER BY harness`,
    );
    expect(d40Still).toEqual([{ harness: "codex", output_tokens: 300 }, { harness: "t3", output_tokens: 100 }]);
    const d41Still = await ch.client.queryJSON<{ output_tokens: string | number }>(
      `SELECT output_tokens FROM tokenlayer.usage_daily FINAL WHERE day = '${d41}' AND messages > 0`,
    );
    expect(Number(d41Still[0]!.output_tokens)).toBe(90);

    // 4. With --replace --allow-lower, both d40 (tombstoning codex!) and d41 are cleanly replaced
    await Bun.sleep(5);
    const allowRes = await backfillDaily({ machine: "m1", roots, clickhouse: ch.client, apply: true, replace: true, allowLower: true, since: recentDay(45) });
    expect(allowRes.replacedDays).toEqual([d41, d40]);
    expect(allowRes.tombstonesWritten).toBe(1); // codex on d40 tombstoned
    const d40After = await ch.client.queryJSON<{ harness: string; client: string; output_tokens: string | number }>(
      `SELECT harness, client, output_tokens FROM tokenlayer.usage_daily FINAL WHERE day = '${d40}' AND messages > 0 ORDER BY harness`,
    );
    expect(d40After).toEqual([{ harness: "t3", client: "t3-stamped", output_tokens: 100 }]);
    const d41After = await ch.client.queryJSON<{ output_tokens: string | number }>(
      `SELECT output_tokens FROM tokenlayer.usage_daily FINAL WHERE day = '${d41}' AND messages > 0`,
    );
    expect(Number(d41After[0]!.output_tokens)).toBe(200);
  } finally {
    await ch.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);

test("CLI bin/tokenlayer backfill-daily --dry-run, --apply, skip-existing, --replace, and --allow-lower work end-to-end", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/usage-daily-cli-"));
  try {
    const claudeDir = join(dir, "claude", "-Users-example-Gits-tokenlayer");
    mkdirSync(claudeDir, { recursive: true });
    const d40 = recentDay(40);
    const file = join(claudeDir, "s1.jsonl");
    const makeLine = (out: number) => JSON.stringify({
      type: "assistant", entrypoint: "cli", sessionId: "s-cli",
      cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: `${d40}T12:00:00Z`,
      message: { id: "m-cli", role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 11, output_tokens: out, cache_read_input_tokens: 33, cache_creation_input_tokens: 44 } },
    }) + "\n";
    writeFileSync(file, makeLine(22));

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
    expect(dryOut).toContain("client x month");
    expect(dryOut).toContain("claude-code");
    expect(dryOut).toContain(d40.slice(0, 7));
    expect(Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily")).trim())).toBe(0);

    const applied = Bun.spawnSync(["/bin/sh", "bin/tokenlayer", "backfill-daily", "--apply", "--since", addDays(d40, -1)], { env });
    expect(applied.exitCode).toBe(0);
    expect(Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily FINAL")).trim())).toBe(1);

    // Rerun skips existing machine-day, reports it, and writes 0 rows
    const rerun = Bun.spawnSync(["/bin/sh", "bin/tokenlayer", "backfill-daily", "--apply", "--since", addDays(d40, -1)], { env });
    expect(rerun.exitCode).toBe(0);
    const rerunOut = rerun.stdout.toString("utf8");
    expect(rerunOut).toContain("rows_written=0");
    expect(rerunOut).toContain(`skipped existing machine-days (m1): ${d40}`);

    // Lowering total with --replace is refused without --allow-lower
    writeFileSync(file, makeLine(10));
    const refused = Bun.spawnSync(["/bin/sh", "bin/tokenlayer", "backfill-daily", "--apply", "--replace", "--since", addDays(d40, -1)], { env });
    expect(refused.exitCode).not.toBe(0);
    const refusedErr = refused.stderr.toString("utf8");
    expect(refusedErr).toContain("old=110");
    expect(refusedErr).toContain("new=98");

    // Passing --allow-lower permits the replacement
    const forced = Bun.spawnSync(["/bin/sh", "bin/tokenlayer", "backfill-daily", "--apply", "--replace", "--allow-lower", "--since", addDays(d40, -1)], { env });
    expect(forced.exitCode).toBe(0);
    const [row] = await ch.client.queryJSON<{ output_tokens: string | number }>(
      `SELECT output_tokens FROM tokenlayer.usage_daily FINAL WHERE day = '${d40}' AND messages > 0`,
    );
    expect(Number(row!.output_tokens)).toBe(10);
  } finally {
    await ch.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);

test("a worktree folder (X.wt, X-wt, X-slotN) rolls up and backfills as its repo", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/usage-daily-wt-"));
  try {
    const slug = join(dir, "claude", "-Users-example-Gits-cmuxlayer-wt-feat");
    mkdirSync(slug, { recursive: true });
    const ts = new Date(israelDayStartUtcMs(recentDay(2)) + 3_600_000).toISOString();
    const line = (id: string, cwd: string) => JSON.stringify({ type: "assistant", entrypoint: "cli", sessionId: "s-" + id, cwd, timestamp: ts,
      message: { id, role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 20 } } });
    writeFileSync(join(slug, "a.jsonl"), line("wt-a", `${FIXTURE_HOME}/Gits/cmuxlayer.wt/feat`) + "\n");
    writeFileSync(join(slug, "b.jsonl"), line("wt-b", `${FIXTURE_HOME}/Gits/narrationlayer-wt`) + "\n");
    writeFileSync(join(slug, "c.jsonl"), line("wt-c", `${FIXTURE_HOME}/Gits/tokenlayer-slot2/src`) + "\n");
    const roots = [{ kind: "claude" as const, dir: join(dir, "claude") }];
    await shipOnce({ machine: "m1", roots, clickhouse: ch.client, statePath: join(dir, "state.json"), rateBytesPerSec: 0 });
    await rollupDaily(ch.client, { all: true });
    const rolled = (await ch.client.queryJSON<{ project: string }>(
      "SELECT project FROM tokenlayer.usage_daily FINAL WHERE messages > 0 ORDER BY project")).map(r => r.project);
    expect(rolled).toEqual(["cmuxlayer", "narrationlayer", "tokenlayer"]);
    const local = (await aggregateLocalRoots({ machine: "m1", roots })).rows.map(r => r.project).sort();
    expect(local).toEqual(rolled);
  } finally {
    await ch.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);

test("rows stored under `Gits` move to the repo inside T3's newer worktree, once, without the live functions", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/usage-daily-gits-"));
  try {
    const slug = join(dir, "claude", "-Users-example--t3-worktrees");
    mkdirSync(slug, { recursive: true });
    const day = recentDay(2), worktree = `${FIXTURE_HOME}/.t3/worktrees/Gits/t3-0a1b2c3d-0123456789abcdef`;
    // A session that recorded no folder, in Claude's folder for such a worktree: it was `(other)` and stays there.
    const noCwd = join(dir, "claude", "-Users-example--t3-worktrees-Gits-t3-0a1b2c3d-0123456789abcdef-brainlayer");
    mkdirSync(noCwd);
    const ship = async (id: string, cwd: string | undefined, input: number) => {
      writeFileSync(join(cwd ? slug : noCwd, `${id}.jsonl`), JSON.stringify({ type: "assistant", entrypoint: "t3-code", sessionId: `s-${id}`, cwd, timestamp: `${day}T11:00:00Z`,
        message: { id, role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: input, output_tokens: 7 } } }) + "\n");
      await shipOnce({ machine: "m1", roots: [{ kind: "claude", dir: join(dir, "claude") }], clickhouse: ch.client, statePath: join(dir, "state.json"), rateBytesPerSec: 0 });
    };
    await ship("a", `${worktree}/brainlayer/src`, 100);
    await ship("b", `${worktree}/etanheyman.com`, 50);
    await ship("c", `${FIXTURE_HOME}/Gits/brainlayer`, 5);
    await ship("d", undefined, 30);
    // What the rollup stored before the rule knew this layout.
    const stored = (project: string, sessions: number, input: number) => ({ day, machine: "m1", harness: "t3", client: "t3-stamped", project, model: "claude-opus-5-5",
      sessions, messages: sessions, input_tokens: input, output_tokens: 7 * sessions, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, source: "rollup", source_paths: sessions });
    await ch.client.insert("usage_daily", [stored("Gits", 2, 150), stored("brainlayer", 1, 5), stored("(other)", 1, 30)]);
    // The rollup runs between two installer steps too: it must not need a function that is not there yet.
    await ch.client.exec("DROP FUNCTION tokenlayer_repo_v2");
    await Bun.sleep(5);
    const active = async () => (await ch.client.queryJSON<Record<string, unknown>>(
      "SELECT project, sessions, input_tokens, output_tokens FROM tokenlayer.usage_daily FINAL WHERE messages > 0 ORDER BY project"))
      .map(r => [r.project, Number(r.sessions), Number(r.input_tokens), Number(r.output_tokens)]);
    const first = await rollupDaily(ch.client, { days: 7 });
    expect(first.heldGroups).toEqual([]);
    expect(first.tombstonesWritten).toBe(1);
    const moved = [["(other)", 1, 30, 7], ["brainlayer", 2, 105, 14], ["etanheyman.com", 1, 50, 7]];
    expect(await active()).toEqual(moved);
    expect((await rollupDaily(ch.client, { days: 7 })).rowsWritten).toBe(0);
    expect(await active()).toEqual(moved);
  } finally {
    await ch.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);

test("T3 Antigravity rows replace their legacy unlabelled rows in rollup and backfill without changing any total, and reruns write nothing", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/usage-daily-t3agy-"));
  try {
    const live = recentDay(2), old = recentDay(40);
    const t3AgyRoot = join(dir, "t3-agy");
    const transcript = (session: string, ts: string, input: number) => {
      const logs = join(t3AgyRoot, "p1", "antigravity-acp", "brain", session, ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      mkdirSync(join(t3AgyRoot, "p1", "antigravity-acp", "conversations"), { recursive: true });
      writeFileSync(join(t3AgyRoot, "p1", "antigravity-acp", "conversations", `${session}.meta`), JSON.stringify({ cwd: `${FIXTURE_HOME}/Gits/voicelayer` }));
      // Real T3 Antigravity transcripts carry no model id: the model must stay unknown.
      writeFileSync(join(logs, "transcript.jsonl"), [
        JSON.stringify({ type: "USER_INPUT", created_at: ts }),
        JSON.stringify({ type: "PLANNER_RESPONSE", created_at: ts, input_tokens: input, output_tokens: 40, cache_read_tokens: 300 }),
      ].join("\n") + "\n");
    };
    const claudeSlug = join(dir, "claude", "-Users-example-Gits-tokenlayer");
    mkdirSync(claudeSlug, { recursive: true });
    const claudeLine = (id: string, ts: string) => JSON.stringify({
      type: "assistant", entrypoint: "t3-code", sessionId: `s-${id}`, cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: ts,
      message: { id, role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    });
    const roots = [{ kind: "claude" as const, dir: join(dir, "claude") }, { kind: "t3-antigravity" as const, dir: t3AgyRoot }];

    // Live day: ship one T3 Antigravity transcript and one T3 Claude file (both harness t3 in session_events).
    transcript("agy-live", `${live}T10:00:00Z`, 1000);
    writeFileSync(join(claudeSlug, "live.jsonl"), claudeLine("m-live", `${live}T11:00:00Z`) + "\n");
    await shipOnce({ machine: "m1", roots, clickhouse: ch.client, statePath: join(dir, "state.json"), rateBytesPerSec: 0 });
    // An older transcript already gone from session_events (TTL): only backfill sees it.
    transcript("agy-old", `${old}T10:00:00Z`, 2000);

    // What the previous rollup and backfill wrote: Antigravity folded into harness t3 with no model.
    const legacy = (day: string, input: number, source: "rollup" | "backfill") => ({
      day, machine: "m1", harness: "t3", client: "t3-code", project: "voicelayer", model: "",
      sessions: 1, messages: 1, input_tokens: input, output_tokens: 40, cache_read_tokens: 300, cache_creation_tokens: 0, reasoning_tokens: 0,
      source, source_paths: 1,
    });
    await ch.client.insert("usage_daily", [legacy(live, 1000, "rollup"), legacy(old, 2000, "backfill")]);
    await rollupDaily(ch.client, { all: true });
    await Bun.sleep(5);

    const dayTotals = async () => Object.fromEntries((await ch.client.queryJSON<{ day: string; tok: string | number }>(
      "SELECT toString(day) AS day, sum(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens) AS tok FROM tokenlayer.usage_daily FINAL GROUP BY day ORDER BY day",
    )).map(r => [r.day, Number(r.tok)]));
    const active = async () => (await ch.client.queryJSON<Record<string, unknown>>(
      "SELECT * FROM tokenlayer.usage_daily FINAL WHERE messages > 0 OR sessions > 0 ORDER BY day, harness, client, project, model",
    )).map(r => ({ day: String(r.day), harness: String(r.harness), client: String(r.client), project: String(r.project), model: String(r.model), input: Number(r.input_tokens), source: String(r.source) }));
    // Antigravity input + output + cache read: 1000/2000 + 40 + 300. T3 Claude: 5 + 7.
    expect(await dayTotals()).toEqual({ [old]: 2340, [live]: 1352 });

    const back = await backfillDaily({ machine: "m1", roots, clickhouse: ch.client, apply: true, replace: true, since: recentDay(45) });
    expect(back.replacedDays).toEqual([old]);
    expect(back.lowerDays).toEqual([]);

    expect(await dayTotals()).toEqual({ [old]: 2340, [live]: 1352 });
    expect(await active()).toEqual([
      { day: old, harness: "antigravity", client: "t3-code", project: "voicelayer", model: "", input: 2000, source: "backfill" },
      { day: live, harness: "antigravity", client: "t3-code", project: "voicelayer", model: "", input: 1000, source: "rollup" },
      { day: live, harness: "t3", client: "t3-stamped", project: "tokenlayer", model: "claude-opus-5-5", input: 5, source: "rollup" },
    ]);

    // Idempotent: a second rollup and a second backfill --replace change nothing.
    const count = async () => Number((await ch.client.exec("SELECT count() FROM tokenlayer.usage_daily")).trim());
    const before = await count();
    expect((await rollupDaily(ch.client, { all: true })).rowsWritten).toBe(0);
    expect((await backfillDaily({ machine: "m1", roots, clickhouse: ch.client, apply: true, replace: true, since: recentDay(45) })).lowerDays).toEqual([]);
    expect(await dayTotals()).toEqual({ [old]: 2340, [live]: 1352 });
    expect((await active()).length).toBe(3);
    expect(before).toBeGreaterThan(0);
  } finally {
    await ch.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);
