import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURE_HOME, recentDay } from "../support/recent-day";
import { repoCwds } from "../fixtures/repo-cwds";
import { KNOWN_REPOS } from "../../src/lib/repo";
import {
  addDays,
  computeLiveFloor,
  israelDay,
  israelDayStartUtcMs,
  parseIsoDay,
} from "../../src/usage-daily/types";
import { resolveProject } from "../../src/usage-daily/project";
import { aggregateLocalRoots, summarizeByHarnessMonth } from "../../src/usage-daily/aggregate";
import { parseCliArgs } from "../../src/usage-daily/main";

describe("Israel day and live floor boundary math", () => {
  test("israelDay converts UTC timestamps across midnight into Asia/Jerusalem calendar dates", () => {
    const baseDay = recentDay(10);
    const prevDay = addDays(baseDay, -1);
    const midnightMs = israelDayStartUtcMs(baseDay);
    expect(israelDay(midnightMs - 1)).toBe(prevDay);
    expect(israelDay(midnightMs)).toBe(baseDay);
    expect(israelDay(midnightMs + 3_600_000)).toBe(baseDay);
  });

  test("parseIsoDay accepts valid YYYY-MM-DD and rejects invalid dates", () => {
    const valid = recentDay(5);
    expect(parseIsoDay(valid)).toBe(valid);
    expect(parseIsoDay("not-a-date")).toBeNull();
    expect(parseIsoDay(`${valid.slice(0, 4)}-13-01`)).toBeNull();
    expect(parseIsoDay(`${valid.slice(0, 4)}-02-30`)).toBeNull();
  });

  test("computeLiveFloor advances past a TTL-truncated boundary day and keeps antigravity separate", () => {
    const todayUtc = recentDay(0);
    const nowMs = Date.parse(`${todayUtc}T12:00:00Z`);
    const ttlDay = addDays(todayUtc, -30);
    const agyDay = addDays(todayUtc, -90);

    const truncated = computeLiveFloor({
      machine: "m1",
      nonAgyRows: 100,
      minUtcDay: ttlDay,
      minIlDay: ttlDay,
      agyRows: 10,
      minAgyIlDay: agyDay,
      nowMs,
    });
    expect(truncated.nonAgyLiveStartDay).toBe(addDays(ttlDay, 1));
    expect(truncated.agyLiveStartDay).toBe(agyDay);

    const freshDay = addDays(todayUtc, -5);
    const fresh = computeLiveFloor({
      machine: "m1",
      nonAgyRows: 100,
      minUtcDay: freshDay,
      minIlDay: freshDay,
      agyRows: 0,
      minAgyIlDay: null,
      nowMs,
    });
    expect(fresh.nonAgyLiveStartDay).toBe(freshDay);
    expect(fresh.agyLiveStartDay).toBeNull();
  });
});

describe("resolveProject matches tokenlayer_repo SQL rules", () => {
  test("matches repoCwds, KNOWN_REPOS slugs, and suppresses slug fallback when any cwd was recorded", () => {
    for (const [cwd, repo] of repoCwds) {
      expect(resolveProject(cwd, "/synthetic/ship.jsonl", true)).toBe(repo);
    }
    for (const repo of KNOWN_REPOS) {
      const path = `${FIXTURE_HOME}/.claude/projects/-Users-example-Gits-${repo.toUpperCase().replace(/[^A-Z0-9-]/g, "-")}-src/id.jsonl`;
      expect(resolveProject("", path, false)).toBe(repo);
      expect(resolveProject("", path, true)).toBe("(other)");
    }
    expect(resolveProject("", `${FIXTURE_HOME}/.claude/projects/-Users-example-Gits-unknown-repo/id.jsonl`, false)).toBe("(other)");
  });
});

describe("aggregateLocalRoots across harnesses", () => {
  test("dedupes Claude message_id, Codex token_count, reads .zst, ignores 1970 lines, and handles Antigravity/Kiro/Cursor", async () => {
    mkdirSync(".local", { recursive: true });
    const dir = mkdtempSync(join(process.cwd(), ".local/usage-daily-unit-"));
    try {
      const claudeDir = join(dir, "claude", "-Users-example-Gits-tokenlayer");
      const codexDir = join(dir, "codex");
      const agyCliDir = join(dir, "agy-cli");
      const t3AgyDir = join(dir, "t3-agy");
      const kiroDir = join(dir, "kiro");
      const cursorDir = join(dir, "cursor");
      mkdirSync(join(claudeDir, "sess-1", "subagents"), { recursive: true });
      mkdirSync(codexDir, { recursive: true });
      mkdirSync(join(agyCliDir, "agy-1", ".system_generated", "logs"), { recursive: true });
      mkdirSync(join(t3AgyDir, "prov", "antigravity-acp", "brain", "tagy-1", ".system_generated", "logs"), { recursive: true });
      mkdirSync(join(t3AgyDir, "prov", "antigravity-acp", "conversations"), { recursive: true });
      mkdirSync(join(kiroDir, "ws", "kiro-1"), { recursive: true });
      mkdirSync(join(cursorDir, "enc", "agent-transcripts", "cur-1"), { recursive: true });

      const d1 = recentDay(5);
      const d2 = recentDay(4);

      // Claude main session + subagent sharing sessionId, repeated message_id, and undated 1970 line
      writeFileSync(join(claudeDir, "sess-1.jsonl"), [
        JSON.stringify({ type: "last-prompt", sessionId: "sess-1" }), // undated -> 1970 -> ignored
        JSON.stringify({
          type: "assistant", entrypoint: "cli", sessionId: "sess-1",
          cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: `${d1}T10:00:00Z`,
          message: {
            id: "msg-1", role: "assistant", model: "claude-opus-5-5",
            usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 30, output_tokens_details: { thinking_tokens: 5 } },
          },
        }),
        // Duplicate chunk for msg-1 -> must NOT be double counted
        JSON.stringify({
          type: "assistant", entrypoint: "cli", sessionId: "sess-1",
          cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: `${d1}T10:00:01Z`,
          message: {
            id: "msg-1", role: "assistant", model: "claude-opus-5-5",
            usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 30, output_tokens_details: { thinking_tokens: 5 } },
          },
        }),
      ].join("\n") + "\n");

      // Subagent in same sessionId -> distinct source_paths=2, distinct sessions=1!
      writeFileSync(join(claudeDir, "sess-1", "subagents", "agent-a.jsonl"), [
        JSON.stringify({
          type: "assistant", entrypoint: "cli", sessionId: "sess-1",
          cwd: `${FIXTURE_HOME}/.t3/worktrees/tokenlayer/t3-abc`, timestamp: `${d1}T10:05:00Z`,
          message: {
            id: "msg-sub-1", role: "assistant", model: "claude-opus-5-5",
            usage: { input_tokens: 4, output_tokens: 6, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 },
          },
        }),
      ].join("\n") + "\n");

      // T3 Claude (entrypoint: sdk-ts) with slug fallback (no cwd recorded anywhere in file)
      writeFileSync(join(claudeDir, "t3-slug.jsonl"), [
        JSON.stringify({
          type: "assistant", entrypoint: "sdk-ts", sessionId: "sess-t3",
          timestamp: `${d1}T11:00:00Z`,
          message: {
            id: "msg-t3-1", role: "assistant", model: "claude-fable-5-2",
            usage: { input_tokens: 7, output_tokens: 11, cache_read_input_tokens: 200, cache_creation_input_tokens: 40 },
          },
        }),
      ].join("\n") + "\n");

      // Codex plain + repeated token_count (must dedupe when total_token_usage unchanged)
      const codexContent = [
        JSON.stringify({ type: "session_meta", timestamp: `${d1}T12:00:00Z`, payload: { id: "cx-1", originator: "T3 Code", cwd: `${FIXTURE_HOME}/Gits/brainlayer` } }),
        JSON.stringify({ type: "turn_context", timestamp: `${d1}T12:00:01Z`, payload: { model: "gpt-6.1-sol" } }),
        JSON.stringify({
          type: "event_msg", timestamp: `${d1}T12:01:00Z`,
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 50, reasoning_output_tokens: 12 },
              last_token_usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 50, reasoning_output_tokens: 12 },
            },
          },
        }),
        // Repeated rate-limit tick with identical total_token_usage -> must NOT double count
        JSON.stringify({
          type: "event_msg", timestamp: `${d1}T12:01:05Z`,
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 50, reasoning_output_tokens: 12 },
              last_token_usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 50, reasoning_output_tokens: 12 },
            },
          },
        }),
      ].join("\n") + "\n";
      writeFileSync(join(codexDir, "rollout-1.jsonl"), codexContent);

      // Compressed Codex rollout (.jsonl.zst) if zstd is on PATH
      if (Bun.which("zstd")) {
        const zstPlain = [
          JSON.stringify({ type: "session_meta", timestamp: `${d2}T12:00:00Z`, payload: { id: "cx-zst", originator: "codex_exec", cwd: `${FIXTURE_HOME}/Gits/golems` } }),
          JSON.stringify({ type: "turn_context", timestamp: `${d2}T12:00:01Z`, payload: { model: "gpt-6.1-sol" } }),
          JSON.stringify({
            type: "event_msg", timestamp: `${d2}T12:01:00Z`,
            payload: {
              type: "token_count",
              info: {
                total_token_usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 25, reasoning_output_tokens: 3 },
                last_token_usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 25, reasoning_output_tokens: 3 },
              },
            },
          }),
        ].join("\n") + "\n";
        const compressed = Bun.spawnSync(["zstd", "-q", "-c"], { stdin: Buffer.from(zstPlain) });
        expect(compressed.exitCode).toBe(0);
        writeFileSync(join(codexDir, "rollout-zst.jsonl.zst"), compressed.stdout);
      }

      // Antigravity CLI + T3 Antigravity
      writeFileSync(join(agyCliDir, "agy-1", ".system_generated", "logs", "transcript.jsonl"), [
        JSON.stringify({ type: "USER_INPUT", created_at: `${d1}T13:00:00Z` }),
        JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 200, output_tokens: 40, cache_read_tokens: 100 }),
      ].join("\n") + "\n");
      writeFileSync(join(t3AgyDir, "prov", "antigravity-acp", "conversations", "tagy-1.meta"), JSON.stringify({ cwd: `${FIXTURE_HOME}/Gits/voicelayer` }));
      writeFileSync(join(t3AgyDir, "prov", "antigravity-acp", "brain", "tagy-1", ".system_generated", "logs", "transcript.jsonl"), [
        JSON.stringify({ type: "PLANNER_RESPONSE", created_at: `${d2}T14:00:00Z`, model: "gemini-4-neon-xhigh", input_tokens: 500, output_tokens: 90, cache_read_tokens: 300 }),
      ].join("\n") + "\n");

      // Kiro + Cursor
      writeFileSync(join(kiroDir, "ws", "kiro-1", "session.json"), JSON.stringify({ workspacePaths: [`${FIXTURE_HOME}/Gits/tokenlayer`], modelId: "auto" }));
      writeFileSync(join(kiroDir, "ws", "kiro-1", "messages.jsonl"), [
        JSON.stringify({ timestamp: `${d1}T15:00:00Z`, payload: { type: "usage_summary", turnId: "t1", promptTurnSummaries: [{ unit: "credit", usage: 0.1 }] } }),
      ].join("\n") + "\n");
      writeFileSync(join(cursorDir, "enc", "agent-transcripts", "cur-1", "cur-1.jsonl"), [
        JSON.stringify({ role: "assistant", message: { content: "hi" } }),
      ].join("\n") + "\n");

      const agg = await aggregateLocalRoots({
        machine: "m1",
        roots: [
          { kind: "claude", dir: join(dir, "claude") },
          { kind: "codex", dir: codexDir },
          { kind: "antigravity-cli", dir: agyCliDir },
          { kind: "t3-antigravity", dir: t3AgyDir },
          { kind: "kiro", dir: kiroDir },
          { kind: "cursor", dir: cursorDir },
        ],
      });

      const byKey = new Map(agg.rows.map(r => [`${r.day}|${r.harness}|${r.project}|${r.model}`, r]));
      expect(byKey.get(`${d1}|claude|tokenlayer|claude-opus-5-5`)).toMatchObject({
        machine: "m1", sessions: 1, messages: 2,
        input_tokens: 14, output_tokens: 26, cache_read_tokens: 150, cache_creation_tokens: 40, reasoning_tokens: 5,
        source_paths: 2,
      });
      expect(byKey.get(`${d1}|t3|tokenlayer|claude-fable-5-2`)).toMatchObject({
        sessions: 1, messages: 1, input_tokens: 7, output_tokens: 11, cache_read_tokens: 200, cache_creation_tokens: 40,
      });
      expect(byKey.get(`${d1}|t3|brainlayer|gpt-6.1-sol`)).toMatchObject({
        sessions: 1, messages: 1, input_tokens: 100, output_tokens: 50, cache_read_tokens: 400, reasoning_tokens: 12,
      });
      expect(byKey.get(`${d1}|antigravity|(other)|gemini-4-neon-high`)).toMatchObject({
        sessions: 1, messages: 1, input_tokens: 200, output_tokens: 40, cache_read_tokens: 100,
      });
      expect(byKey.get(`${d2}|t3|voicelayer|gemini-4-neon-xhigh`)).toMatchObject({
        sessions: 1, messages: 1, input_tokens: 500, output_tokens: 90, cache_read_tokens: 300,
      });
      expect(byKey.get(`${d1}|kiro|tokenlayer|auto`)).toMatchObject({
        sessions: 1, messages: 1, input_tokens: 0, output_tokens: 0,
      });
      if (Bun.which("zstd")) {
        expect(byKey.get(`${d2}|codex|golems|gpt-6.1-sol`)).toMatchObject({
          sessions: 1, messages: 1, input_tokens: 100, output_tokens: 25, cache_read_tokens: 200, reasoning_tokens: 3,
        });
      }
      expect([...byKey.keys()].some(k => k.includes("|cursor|"))).toBe(false);

      const monthly = summarizeByHarnessMonth(agg.rows);
      expect(monthly.length).toBeGreaterThan(0);
      expect(agg.filesFailed).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CLI flag validation", () => {
  test("rejects conflicting modes, bad --since, bad --days, and unknown flags", () => {
    const valid = recentDay(10);
    expect(parseCliArgs(["backfill", "--dry-run", "--since", valid])).toMatchObject({ command: "backfill", apply: false, since: valid });
    expect(parseCliArgs(["backfill", "--apply", "--since", valid, "--machine", "m4"])).toMatchObject({ command: "backfill", apply: true, since: valid, machine: "m4" });
    expect(parseCliArgs(["rollup", "--days", "7"])).toMatchObject({ command: "rollup", days: 7, all: false, apply: true });
    expect(parseCliArgs(["rollup", "--all", "--dry-run"])).toMatchObject({ command: "rollup", all: true, apply: false });
    expect(() => parseCliArgs(["backfill", "--dry-run", "--apply"])).toThrow();
    expect(() => parseCliArgs(["backfill", "--since", "bad"])).toThrow();
    expect(() => parseCliArgs(["rollup", "--days", "0"])).toThrow();
    expect(() => parseCliArgs(["backfill", "--bogus"])).toThrow();
  });
});
