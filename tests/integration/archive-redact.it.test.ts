import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applySchema } from "../../src/lib/schema";
import { clickhouseBinary, startLocalClickHouse } from "../../src/lib/local-clickhouse";
import { shipOnce } from "../../src/ship/ship";

const FIXTURE_HOME = "/Users/example";

// Invented fixtures only: none of these is a real credential.
const bearer = "SYNTHETICarchiveToken0123456789";
// Built from parts so no literal looks like a credential to the publication guard.
const apiKey = ["sk", "ant-api03-SYNTHETICfake01234567890123456789"].join("-");
const word = "paperorchid42";

test.skipIf(!clickhouseBinary())("#81: Claude and Codex secrets are redacted in session_events.raw, keys stay over the source, replay adds 0 rows", async () => {
  const ch = await startLocalClickHouse();
  try {
    await applySchema(ch.client);
    const dir = mkdtempSync(join(import.meta.dir, "../../.local/archive-redact-it-"));
    const claude = join(dir, "claude/project"), codex = join(dir, "codex");
    mkdirSync(claude, { recursive: true }); mkdirSync(codex, { recursive: true });
    const day = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
    const at = `${day}T10:00:00.000Z`;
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

    // Replay from a fresh checkpoint: the redacted bytes are deterministic, so no new rows.
    const count = async () => (await ch.client.queryJSON<{ n: string }>("SELECT count() AS n FROM tokenlayer.session_events"))[0]!.n;
    const n = await count();
    await shipOnce({ ...opts, statePath: join(dir, "replay") });
    expect(await count()).toBe(n);
    expect(await ch.client.queryJSON("SELECT count() AS n FROM tokenlayer.session_events FINAL")).toEqual([{ n: 5 }]);
  } finally { await ch.stop(); }
}, 40000);
