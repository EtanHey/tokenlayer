import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURE_HOME, recentDay } from "../support/recent-day";
import { SESSION_RETENTION_DAYS } from "../../src/lib/session-retention";
import { repoCwds, repoSlugs } from "../fixtures/repo-cwds";
import { KNOWN_REPOS } from "../../src/lib/repo";
import {
  addDays,
  computeLiveFloor,
  israelDay,
  israelDayStartUtcMs,
  parseIsoDay,
  resolveClient,
  usesAgyLiveFloor,
} from "../../src/usage-daily/types";
import { foldWorktree, resolveProject } from "../../src/usage-daily/project";
import { aggregateLocalRoots, summarizeByClientMonth, summarizeByHarnessMonth } from "../../src/usage-daily/aggregate";
import { parseCliArgs } from "../../src/usage-daily/main";
import { isInBackfillScope } from "../../src/usage-daily/backfill";

test("a marked Claude prefix supplies context but earns no backfill credit", async () => {
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/fork-"));
  try {
    const day = recentDay(1);
    const line = (id: string, extra: object) => JSON.stringify({
      timestamp: day + "T12:00:00Z", type: "assistant", ...extra,
      message: { id, role: "assistant", content: "forkedFrom", forkedFrom: "nested", usage: { output_tokens: 7 } },
    });
    writeFileSync(join(dir, "fork.jsonl"), [
      line("old", { forkedFrom: null, sessionId: "fork", entrypoint: "cli", cwd: FIXTURE_HOME + "/Gits/demo" }),
      line("new", {}),
    ].join("\n") + "\n");
    const { rows } = await aggregateLocalRoots({ machine: "m1", roots: [{ kind: "claude", dir }] });
    expect(rows).toMatchObject([{ day, client: "claude-code", project: "demo", messages: 1, output_tokens: 7 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Israel day and live floor boundary math", () => {
  test("israelDay converts UTC timestamps across midnight into Asia/Jerusalem calendar dates", () => {
    const baseDay = recentDay(10);
    const prevDay = addDays(baseDay, -1);
    const midnightMs = israelDayStartUtcMs(baseDay);
    expect(israelDay(midnightMs - 1)).toBe(prevDay);
    expect(israelDay(midnightMs)).toBe(baseDay);
    expect(israelDay(midnightMs + 3_600_000)).toBe(baseDay);
  });

  test("daily coverage changes ownership at the exact TTL boundary across both clock changes", () => {
    const dayLengths = new Set<number>();
    for (let ago = 1; ago <= 400; ago++) {
      const day = recentDay(ago);
      const nextDay = recentDay(ago - 1);
      const start = israelDayStartUtcMs(day);
      const end = israelDayStartUtcMs(nextDay);
      const hours = (end - start) / 3_600_000;
      if (hours === 24) continue;

      dayLengths.add(hours);
      expect(israelDay(start - 1)).toBe(recentDay(ago + 1));
      expect(israelDay(start)).toBe(day);
      expect(israelDay(end - 1)).toBe(day);
      expect(israelDay(end)).toBe(nextDay);

      const input = { machine: "m1", nonAgyRows: 1, minUtcDay: day, minIlDay: day, agyRows: 0, minAgyIlDay: null };
      const cutoff = start + SESSION_RETENTION_DAYS * 86_400_000;
      expect(computeLiveFloor({ ...input, nowMs: cutoff - 1 }).nonAgyLiveStartDay).toBe(day);
      expect(computeLiveFloor({ ...input, nowMs: cutoff }).nonAgyLiveStartDay).toBe(nextDay);
    }
    expect(dayLengths).toEqual(new Set([23, 25]));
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

describe("T3 Antigravity follows the expiring live floor", () => {
  // Its events are stored as harness t3, so session_events' 30-day TTL applies; only standalone Antigravity is exempt.
  const liveFloor = recentDay(29), beforeFloor = recentDay(45);
  const floor = { machine: "m1", nonAgyLiveStartDay: liveFloor, agyLiveStartDay: recentDay(300), minNonAgyUtcDay: recentDay(30) };
  test("standalone Antigravity uses the exempt floor, T3 Antigravity the expiring one", () => {
    expect(usesAgyLiveFloor({ harness: "antigravity", client: "agy" })).toBe(true);
    expect(usesAgyLiveFloor({ harness: "antigravity", client: "t3-code" })).toBe(false);
    expect(usesAgyLiveFloor({ harness: "t3", client: "t3-code" })).toBe(false);
    expect(isInBackfillScope({ day: beforeFloor, harness: "antigravity", client: "t3-code" }, floor)).toBe(true);
    expect(isInBackfillScope({ day: liveFloor, harness: "antigravity", client: "t3-code" }, floor)).toBe(false);
    expect(isInBackfillScope({ day: beforeFloor, harness: "antigravity", client: "agy" }, floor)).toBe(false);
  });
});

describe("resolveProject matches the SQL repo rule", () => {
  test("with no recorded cwd, a slug of T3's newer worktrees stays (other); an older one names its repo", () => {
    expect(repoSlugs.map(([slug]) => [slug, resolveProject("", `/synthetic/projects/${slug}/id.jsonl`, false)])).toEqual(repoSlugs);
  });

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

describe("worktree folders fold into the repo they are named after", () => {
  test("X.wt, X-wt and X-slotN count as X; repo-branch siblings and real repos stay put", () => {
    expect(["cmuxlayer.wt", "brainlayer.wt", "narrationlayer-wt", "tokenlayer-slot2", "tokenlayer-slot13", "codex-in-claude.wt"].map(foldWorktree))
      .toEqual(["cmuxlayer", "brainlayer", "narrationlayer", "tokenlayer", "tokenlayer", "codex-in-claude"]);
    expect(["golems", "golems-rig", "golems-dashboard", "brainlayer-p0-datapipe", "(other)", "", ".wt", "wt-t3-ui", "awt", "slot2"].map(foldWorktree))
      .toEqual(["golems", "golems-rig", "golems-dashboard", "brainlayer-p0-datapipe", "(other)", "", ".wt", "wt-t3-ui", "awt", "slot2"]);
    expect(resolveProject(`${FIXTURE_HOME}/Gits/cmuxlayer.wt/feat-x/src`, "/synthetic/ship.jsonl", true)).toBe("cmuxlayer");
    expect(resolveProject(`${FIXTURE_HOME}/Gits/tokenlayer-slot2`, "/synthetic/ship.jsonl", true)).toBe("tokenlayer");
  });
});

describe("resolveClient mapping rules", () => {
  test("maps every documented harness/entrypoint/originator and falls back to other without guessing", () => {
    expect(resolveClient("claude", "cli", "")).toBe("claude-code");
    expect(resolveClient("claude", "sdk-cli", "")).toBe("claude-code-scripted");
    // `sdk-ts` is the Claude Agent SDK's own default: any TypeScript SDK app writes it, so it names no launcher.
    // T3 Code stamps `t3-code` itself (CLAUDE_CODE_ENTRYPOINT), and only that stamp says T3.
    expect(resolveClient("claude", "sdk-ts", "")).toBe("agent-sdk");
    // T3's own stamp gets its own client, so a daily row can say T3 was recorded rather than inferred (#307 R1-2).
    expect(resolveClient("claude", "t3-code", "")).toBe("t3-stamped");
    expect(resolveClient("claude", "", "")).toBe("other");
    expect(resolveClient("claude", "unknown-ep", "")).toBe("other");

    expect(resolveClient("codex", "", "codex-tui")).toBe("codex-cli");
    expect(resolveClient("codex", "", "codex_exec")).toBe("codex-scripted");
    expect(resolveClient("codex", "", "codex_sdk_ts")).toBe("codex-scripted");
    expect(resolveClient("codex", "", "Codex Desktop")).toBe("codex-desktop");
    expect(resolveClient("codex", "", "T3 Code")).toBe("t3-code");
    expect(resolveClient("codex", "", "brainlayer-harness-probe")).toBe("other");
    expect(resolveClient("codex", "", "")).toBe("other");

    expect(resolveClient("t3", "", "")).toBe("t3-code");
    expect(resolveClient("t3", "t3-code", "")).toBe("t3-stamped");
    // The shipper still files sdk-ts Claude transcripts under harness t3; the recorded entrypoint decides the client.
    expect(resolveClient("t3", "sdk-ts", "")).toBe("agent-sdk");
    expect(resolveClient("t3", "cli", "codex-tui")).toBe("t3-code");
    expect(resolveClient("antigravity", "", "")).toBe("agy");
    expect(resolveClient("claude-cloud", "", "")).toBe("claude-cloud");
    expect(resolveClient("kiro", "", "")).toBe("kiro");
    expect(resolveClient("cursor", "", "")).toBe("other");
  });
});

describe("aggregateLocalRoots across harnesses", () => {
  test("dedupes Claude message_id, Codex token_count, reads .zst, ignores 1970 lines, classifies clients (including >64 KiB head), and handles Antigravity/Kiro/Cursor", async () => {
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

      // Agent SDK Claude (entrypoint: sdk-ts, launcher not recorded) with slug fallback (no cwd recorded anywhere in file)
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

      // T3 Claude with entrypoint: t3-code -> harness t3, client t3-code
      writeFileSync(join(claudeDir, "t3-code.jsonl"), [
        JSON.stringify({
          type: "assistant", entrypoint: "t3-code", sessionId: "sess-t3c",
          cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: `${d1}T11:15:00Z`,
          message: {
            id: "msg-t3c-1", role: "assistant", model: "claude-opus-5-5",
            usage: { input_tokens: 3, output_tokens: 9, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        }),
      ].join("\n") + "\n");

      // Claude headless (entrypoint: sdk-cli) appearing AFTER >64 KiB of padding lines
      const padLine = JSON.stringify({ type: "queue-operation", timestamp: `${d1}T11:20:00Z`, detail: "x".repeat(4000) });
      writeFileSync(join(claudeDir, "sdk-cli-late.jsonl"), [
        ...Array.from({ length: 18 }, () => padLine), // >72 KiB before first assistant line
        JSON.stringify({
          type: "assistant", entrypoint: "sdk-cli", sessionId: "sess-scripted",
          cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: `${d1}T11:25:00Z`,
          message: {
            id: "msg-sc-1", role: "assistant", model: "claude-sonnet-5-5",
            usage: { input_tokens: 6, output_tokens: 12, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        }),
      ].join("\n") + "\n");

      // Claude missing entrypoint -> client other (never guess)
      writeFileSync(join(claudeDir, "no-ep.jsonl"), [
        JSON.stringify({
          type: "assistant", sessionId: "sess-other",
          cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, timestamp: `${d1}T11:30:00Z`,
          message: {
            id: "msg-oth-1", role: "assistant", model: "claude-sonnet-5-5",
            usage: { input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        }),
      ].join("\n") + "\n");

      // Codex probe originator -> harness codex, client other
      writeFileSync(join(codexDir, "rollout-probe.jsonl"), [
        JSON.stringify({ type: "session_meta", timestamp: `${d1}T12:10:00Z`, payload: { id: "cx-probe", originator: "brainlayer-harness-probe", cwd: `${FIXTURE_HOME}/Gits/brainlayer` } }),
        JSON.stringify({ type: "turn_context", timestamp: `${d1}T12:10:01Z`, payload: { model: "gpt-6.1-sol" } }),
        JSON.stringify({
          type: "event_msg", timestamp: `${d1}T12:10:02Z`,
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 5 },
              last_token_usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 5 },
            },
          },
        }),
      ].join("\n") + "\n");

      // Codex TUI + Desktop originators
      writeFileSync(join(codexDir, "rollout-tui.jsonl"), [
        JSON.stringify({ type: "session_meta", timestamp: `${d1}T12:20:00Z`, payload: { id: "cx-tui", originator: "codex-tui", cwd: `${FIXTURE_HOME}/Gits/golems` } }),
        JSON.stringify({ type: "turn_context", timestamp: `${d1}T12:20:01Z`, payload: { model: "gpt-6.1-sol" } }),
        JSON.stringify({
          type: "event_msg", timestamp: `${d1}T12:20:02Z`,
          payload: { type: "token_count", info: { total_token_usage: { input_tokens: 40, cached_input_tokens: 10, output_tokens: 8 }, last_token_usage: { input_tokens: 40, cached_input_tokens: 10, output_tokens: 8 } } },
        }),
      ].join("\n") + "\n");
      writeFileSync(join(codexDir, "rollout-desktop.jsonl"), [
        JSON.stringify({ type: "session_meta", timestamp: `${d2}T12:20:00Z`, payload: { id: "cx-desk", originator: "Codex Desktop", cwd: `${FIXTURE_HOME}/Gits/golems` } }),
        JSON.stringify({ type: "turn_context", timestamp: `${d2}T12:20:01Z`, payload: { model: "gpt-6.1-sol" } }),
        JSON.stringify({
          type: "event_msg", timestamp: `${d2}T12:20:02Z`,
          payload: { type: "token_count", info: { total_token_usage: { input_tokens: 60, cached_input_tokens: 20, output_tokens: 9 }, last_token_usage: { input_tokens: 60, cached_input_tokens: 20, output_tokens: 9 } } },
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

      const byKey = new Map(agg.rows.map(r => [`${r.day}|${r.harness}|${r.client}|${r.project}|${r.model}`, r]));
      expect(byKey.get(`${d1}|claude|claude-code|tokenlayer|claude-opus-5-5`)).toMatchObject({
        machine: "m1", sessions: 1, messages: 2,
        input_tokens: 14, output_tokens: 26, cache_read_tokens: 150, cache_creation_tokens: 40, reasoning_tokens: 5,
        source_paths: 2,
      });
      expect(byKey.get(`${d1}|claude|claude-code-scripted|tokenlayer|claude-sonnet-5-5`)).toMatchObject({
        sessions: 1, messages: 1, input_tokens: 6, output_tokens: 12,
      });
      expect(byKey.get(`${d1}|claude|other|tokenlayer|claude-sonnet-5-5`)).toMatchObject({
        sessions: 1, messages: 1, input_tokens: 2, output_tokens: 4,
      });
      // sdk-ts names no launcher: who ran is Claude, how is the Agent SDK; it is not counted as T3.
      expect(byKey.get(`${d1}|t3|t3-code|tokenlayer|claude-fable-5-2`)).toBeUndefined();
      expect(byKey.get(`${d1}|claude|agent-sdk|tokenlayer|claude-fable-5-2`)).toMatchObject({
        sessions: 1, messages: 1, input_tokens: 7, output_tokens: 11, cache_read_tokens: 200, cache_creation_tokens: 40,
      });
      expect(byKey.get(`${d1}|t3|t3-code|tokenlayer|claude-opus-5-5`)).toBeUndefined();
      expect(byKey.get(`${d1}|t3|t3-stamped|tokenlayer|claude-opus-5-5`)).toMatchObject({
        sessions: 1, messages: 1, input_tokens: 3, output_tokens: 9,
      });
      expect(byKey.get(`${d1}|codex|t3-code|brainlayer|gpt-6.1-sol`)).toMatchObject({
        sessions: 1, messages: 1, input_tokens: 100, output_tokens: 50, cache_read_tokens: 400, reasoning_tokens: 12,
      });
      expect(byKey.get(`${d1}|codex|other|brainlayer|gpt-6.1-sol`)).toMatchObject({
        sessions: 1, messages: 1, input_tokens: 50, output_tokens: 5,
      });
      expect(byKey.get(`${d1}|codex|codex-cli|golems|gpt-6.1-sol`)).toMatchObject({
        sessions: 1, messages: 1, input_tokens: 30, output_tokens: 8, cache_read_tokens: 10,
      });
      expect(byKey.get(`${d2}|codex|codex-desktop|golems|gpt-6.1-sol`)).toMatchObject({
        sessions: 1, messages: 1, input_tokens: 40, output_tokens: 9, cache_read_tokens: 20,
      });
      expect(byKey.get(`${d1}|antigravity|agy|(other)|gemini-4-neon-high`)).toMatchObject({
        sessions: 1, messages: 1, input_tokens: 200, output_tokens: 40, cache_read_tokens: 100,
      });
      // Who ran (Antigravity) and where (T3) stay separate; the native ACP transcript path decides, not the model.
      expect(byKey.get(`${d2}|t3|t3-code|voicelayer|gemini-4-neon-xhigh`)).toBeUndefined();
      expect(byKey.get(`${d2}|antigravity|t3-code|voicelayer|gemini-4-neon-xhigh`)).toMatchObject({
        sessions: 1, messages: 1, input_tokens: 500, output_tokens: 90, cache_read_tokens: 300,
      });
      expect(byKey.get(`${d1}|kiro|kiro|tokenlayer|auto`)).toMatchObject({
        sessions: 1, messages: 1, input_tokens: 0, output_tokens: 0,
      });
      if (Bun.which("zstd")) {
        expect(byKey.get(`${d2}|codex|codex-scripted|golems|gpt-6.1-sol`)).toMatchObject({
          sessions: 1, messages: 1, input_tokens: 100, output_tokens: 25, cache_read_tokens: 200, reasoning_tokens: 3,
        });
      }
      expect([...byKey.keys()].some(k => k.includes("|cursor|"))).toBe(false);

      const monthly = summarizeByHarnessMonth(agg.rows);
      expect(monthly.length).toBeGreaterThan(0);
      const clientMonthly = summarizeByClientMonth(agg.rows);
      expect(clientMonthly.map(r => r.client)).toContain("claude-code");
      expect(clientMonthly.map(r => r.client)).toContain("claude-code-scripted");
      expect(clientMonthly.map(r => r.client)).toContain("t3-code");
      expect(clientMonthly.map(r => r.client)).toContain("agent-sdk");
      expect(clientMonthly.map(r => r.client)).toContain("t3-stamped");
      expect(clientMonthly.map(r => r.client)).toContain("codex-cli");
      expect(clientMonthly.map(r => r.client)).toContain("codex-desktop");
      expect(clientMonthly.map(r => r.client)).toContain("agy");
      expect(clientMonthly.map(r => r.client)).toContain("kiro");
      expect(clientMonthly.map(r => r.client)).toContain("other");
      expect(agg.filesFailed).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("client input totals combine days within a month and stay separate across months", () => {
  const first = recentDay().slice(0, 7) + "-01";
  const last = addDays(first, -1);
  const row = (day: string, input_tokens: number) => ({
    day, machine: "test", harness: "codex", client: "codex-cli", project: "demo", model: "test",
    sessions: 1, messages: 1, input_tokens, output_tokens: 0, cache_read_tokens: 0,
    cache_creation_tokens: 0, reasoning_tokens: 0, source: "backfill" as const, source_paths: 1,
  });
  const totals = summarizeByClientMonth([row(addDays(last, -1), 4), row(last, 6), row(first, 11)]);
  expect(totals).toHaveLength(2);
  expect(Object.fromEntries(totals.map(r => [r.month, r.input_tokens]))).toEqual({
    [last.slice(0, 7)]: 10, [first.slice(0, 7)]: 11,
  });
});

describe("CLI flag validation", () => {
  test("rejects conflicting modes, bad --since, bad --days, bad --replace/--allow-lower, and unknown flags", () => {
    const valid = recentDay(10);
    expect(parseCliArgs(["backfill", "--dry-run", "--since", valid])).toMatchObject({ command: "backfill", apply: false, replace: false, allowLower: false, since: valid });
    expect(parseCliArgs(["backfill", "--apply", "--since", valid, "--machine", "m4"])).toMatchObject({ command: "backfill", apply: true, replace: false, allowLower: false, since: valid, machine: "m4" });
    expect(parseCliArgs(["backfill", "--apply", "--replace"])).toMatchObject({ command: "backfill", apply: true, replace: true, allowLower: false });
    expect(parseCliArgs(["backfill", "--apply", "--replace", "--allow-lower"])).toMatchObject({ command: "backfill", apply: true, replace: true, allowLower: true });
    expect(parseCliArgs(["rollup", "--days", "7"])).toMatchObject({ command: "rollup", days: 7, all: false, apply: true });
    expect(parseCliArgs(["rollup", "--all", "--dry-run"])).toMatchObject({ command: "rollup", all: true, apply: false });
    expect(parseCliArgs(["rollup", "--days", "7", "--full"])).toMatchObject({ command: "rollup", days: 7, full: true });
    expect(() => parseCliArgs(["backfill", "--full"])).toThrow("unknown option: --full");
    expect(() => parseCliArgs(["backfill", "--dry-run", "--apply"])).toThrow();
    expect(() => parseCliArgs(["backfill", "--apply", "--allow-lower"])).toThrow(/--allow-lower requires --replace/);
    expect(() => parseCliArgs(["backfill", "--offline", "--replace"])).toThrow(/--offline/);
    expect(() => parseCliArgs(["rollup", "--replace"])).toThrow();
    expect(() => parseCliArgs(["backfill", "--since", "bad"])).toThrow();
    expect(() => parseCliArgs(["rollup", "--days", "0"])).toThrow();
    expect(() => parseCliArgs(["backfill", "--bogus"])).toThrow();
  });
});
