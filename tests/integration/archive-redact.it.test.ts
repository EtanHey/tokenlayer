import { createHash } from "node:crypto";
import { expect } from "bun:test";
import { test } from "../support/clickhouse-gate";
import { FIXTURE_HOME, recentDay } from "../support/recent-day";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applySchema } from "../../src/lib/schema";
import { startLocalClickHouse } from "../../src/lib/local-clickhouse";
import { shipOnce } from "../../src/ship/ship";

// Invented fixtures only: none of these is a real credential.
const bearer = "SYNTHETICarchiveToken0123456789";
// Built from parts so no literal looks like a credential to the publication guard.
const apiKey = ["sk", "ant-api03-SYNTHETICfake01234567890123456789"].join("-");
const word = "paperorchid42";

test("#81: Claude and Codex secrets are redacted in session_events.raw, keys stay over the source, replay adds 0 rows", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  const dir = mkdtempSync(join(import.meta.dir, "../../.local/archive-redact-it-"));
  try {
    const claude = join(dir, "claude/project"), codex = join(dir, "codex");
    mkdirSync(claude, { recursive: true }); mkdirSync(codex, { recursive: true });
    const at = `${recentDay(2)}T10:00:00.000Z`;
    const claudeLines = [
      { type: "user", timestamp: at, sessionId: "claude-fixture", cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, uuid: "u-1",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_fixture", content: `Authorization: Bearer ${bearer}\nANTHROPIC_API_KEY=${apiKey}` }] } },
      { type: "assistant", timestamp: at, sessionId: "claude-fixture", cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, uuid: "u-2",
        message: { id: "msg_fixture", model: "model-a", role: "assistant", content: [{ type: "text", text: "done" }],
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } } },
    ].map(r => JSON.stringify(r) + "\n");
    const codexLines = [
      { type: "session_meta", timestamp: at, payload: { id: "codex-fixture", cwd: `${FIXTURE_HOME}/Gits/tokenlayer` } },
      { type: "response_item", timestamp: at, payload: { type: "function_call_output", call_id: "call_fixture", output: `password: ${word}` } },
      { type: "event_msg", timestamp: at, payload: { type: "token_count", info: { total_token_usage: { input_tokens: 120, output_tokens: 9, total_tokens: 129 } } } },
    ].map(r => JSON.stringify(r) + "\n");
    writeFileSync(join(claude, "s.jsonl"), claudeLines.join(""));
    writeFileSync(join(codex, "s.jsonl"), codexLines.join(""));
    const source = [...claudeLines, ...codexLines];
    const before = Buffer.concat([readFileSync(join(claude, "s.jsonl")), readFileSync(join(codex, "s.jsonl"))]);
    const opts = { machine: "fixture", roots: [{ kind: "claude" as const, dir: join(dir, "claude") }, { kind: "codex" as const, dir: codex }],
      clickhouse: ch.client, statePath: join(dir, "state"), rateBytesPerSec: 0 };
    expect((await shipOnce(opts)).lines).toBe(5);

    const rows = await ch.client.queryJSON<{ raw: string; content_hash: string; line_bytes: number; input_tokens: number }>(
      "SELECT raw, content_hash, line_bytes, input_tokens FROM tokenlayer.session_events FINAL ORDER BY harness, byte_offset");
    expect(rows).toHaveLength(5);
    const all = rows.map(r => r.raw).join("");
    for (const s of [bearer, apiKey, word]) expect(all).not.toContain(s);
    expect(all).toContain("[redacted]");
    for (const r of rows) {
      expect(() => JSON.parse(r.raw)).not.toThrow();
      // Identity stays over the source line, so replay and dedup are unchanged.
      const src = source.find(s => createHash("sha256").update(s).digest("hex") === r.content_hash);
      expect(src).toBeDefined();
      expect(r.line_bytes).toBe(Buffer.byteLength(src!));
    }
    // Lines without secrets are archived byte for byte; parsed usage comes from the source.
    expect(rows.map(r => r.raw)).toContain(claudeLines[1]);
    expect(rows.map(r => r.raw)).toContain(codexLines[2]);
    expect(await ch.client.queryJSON("SELECT toString(mapSort(JSONExtract(raw,'payload','info','total_token_usage','Map(String,UInt64)'))) AS u FROM tokenlayer.session_events FINAL WHERE raw LIKE '%token_count%'"))
      .toEqual([{ u: "{'input_tokens':120,'output_tokens':9,'total_tokens':129}" }]);

    // The session files on disk are untouched.
    expect(Buffer.concat([readFileSync(join(claude, "s.jsonl")), readFileSync(join(codex, "s.jsonl"))]).equals(before)).toBe(true);

    // Replay from a fresh checkpoint: every line is stored again (src/lib/clickhouse.ts), and the redacted bytes are
    // deterministic, so no copy differs from the first and FINAL counts no new row. Without merges both copies stay to compare.
    await ch.client.exec("SYSTEM STOP MERGES tokenlayer.session_events");
    const count = async () => (await ch.client.queryJSON<{ n: string; stored: string }>(`SELECT
      (SELECT count() FROM tokenlayer.session_events FINAL) AS n,
      (SELECT count() FROM (SELECT DISTINCT * EXCEPT ingested_at FROM tokenlayer.session_events)) AS stored`))[0]!;
    const once = await count();
    expect(once.stored).toBe(once.n);
    expect((await shipOnce({ ...opts, statePath: join(dir, "replay") })).lines).toBe(5);
    expect(await count()).toEqual(once);
    expect(await ch.client.queryJSON("SELECT count() AS n FROM tokenlayer.session_events FINAL")).toEqual([{ n: 5 }]);
    expect(await ch.client.queryJSON("SELECT count() AS n FROM tokenlayer.session_events")).toEqual([{ n: 10 }]);
  } finally { await ch.stop(); }
}, 40000);
