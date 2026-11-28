import { recentDay } from "../support/recent-day";
import { expect } from "bun:test";
import { test } from "../support/clickhouse-gate";
import { applySchema } from "../../src/lib/schema";
import { startLocalClickHouse } from "../../src/lib/local-clickhouse";
import { parseLine } from "../../src/ship/parse";

test("comparison keeps UTC-day credits separate from rolling quota gauges and deduplicates Kiro turns", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  try {
    const put = async (path: string, harness: string, raw: unknown, extras = {}) => ch.client.insert("session_events", [{
      ...parseLine(JSON.stringify(raw)), machine: "fixture", path, harness, generation: "g1", byte_offset: 0,
      content_hash: "v1", line_bytes: 1, ingested_at: `${recentDay(6)} 04:00:00.000`, ...extras,
    }]);
    await put("kiro/messages.jsonl", "t3", {}, { ts: `${recentDay(6)} 03:00:00.000`, session_id: "native", type: "kiro:usage_summary", message_id: "turn-1", credits: 0.125 });
    // Same native turn in a later retained revision: choose its latest value, never add both.
    await put("kiro/messages.jsonl", "t3", {}, { ts: `${recentDay(6)} 03:00:00.000`, session_id: "native", type: "kiro:usage_summary", message_id: "turn-1", credits: 0.25, generation: "g2", ingested_at: `${recentDay(6)} 05:00:00.000` });
    await put("claude.jsonl", "t3", { timestamp: `${recentDay(6)}T03:00:00Z`, type: "assistant", sessionId: "claude", message: { id: "msg", role: "assistant", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 20 } } });
    await put("codex.jsonl", "t3", { timestamp: `${recentDay(6)}T03:00:00Z`, type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: 12, window_minutes: 300 }, secondary: { used_percent: 30, window_minutes: 10080 } }, info: { last_token_usage: { input_tokens: 30, cached_input_tokens: 20, output_tokens: 5 } } } });
    await put("agy.jsonl", "t3", { created_at: `${recentDay(6)}T03:00:00Z` }, { ts: `${recentDay(6)} 03:00:00.000`, input_tokens: 7, output_tokens: 3 });
    // Claude quota gauges come from the hub's per-response rate-limit headers (proxy_usage.ratelimit).
    // A reading for another provider, an out-of-range value and a non-number never count.
    const served = (n: number, provider: string, ratelimit: Record<string, string>) => ({
      ts: `${recentDay(6)} 0` + n + ":00:00.000", execution_id: "e" + n + provider, hub: "m1", credential: "fixture", provider, ratelimit,
    });
    await ch.client.insert("proxy_usage", [
      served(1, "claude", { "anthropic-ratelimit-unified-5h-utilization": "0.25", "anthropic-ratelimit-unified-7d-utilization": "0.4" }),
      served(2, "claude", { "anthropic-ratelimit-unified-7d-utilization": "0.5", "anthropic-ratelimit-unified-7d_oi-utilization": "0.9" }),
      served(3, "claude", { "anthropic-ratelimit-unified-5h-utilization": "7", "anthropic-ratelimit-unified-7d-utilization": "n/a" }),
      served(4, "codex", { "anthropic-ratelimit-unified-7d-utilization": "0.99" }),
    ]);
    const rows = await ch.client.queryJSON("SELECT provider, tokens, credits_used, daily_allowance_used_pct, peak_5h_used_pct, peak_weekly_used_pct, tokens_per_1pct_allowance FROM tokenlayer.v_provider_usage_compare ORDER BY provider");
    expect(rows).toEqual([
      { provider: "antigravity", tokens: 10, credits_used: null, daily_allowance_used_pct: null, peak_5h_used_pct: null, peak_weekly_used_pct: null, tokens_per_1pct_allowance: null },
      { provider: "claude", tokens: 35, credits_used: null, daily_allowance_used_pct: null, peak_5h_used_pct: 25, peak_weekly_used_pct: 50, tokens_per_1pct_allowance: null },
      { provider: "codex", tokens: 35, credits_used: null, daily_allowance_used_pct: null, peak_5h_used_pct: 12, peak_weekly_used_pct: 30, tokens_per_1pct_allowance: null },
      { provider: "kiro", tokens: null, credits_used: 0.25, daily_allowance_used_pct: 0.5, peak_5h_used_pct: null, peak_weekly_used_pct: null, tokens_per_1pct_allowance: null },
      { provider: "typesafe", tokens: null, credits_used: null, daily_allowance_used_pct: null, peak_5h_used_pct: null, peak_weekly_used_pct: null, tokens_per_1pct_allowance: null },
    ]);
    await put("kiro/unknown.jsonl", "kiro", {}, { ts: `${recentDay(6)} 03:00:00.000`, session_id: "cancelled", type: "kiro:usage_summary", message_id: "cancelled", credits: null });
    await put("kiro/only-unknown.jsonl", "kiro", {}, { ts: `${recentDay(5)} 03:00:00.000`, session_id: "only-unknown", type: "kiro:usage_summary", message_id: "cancelled", credits: null });
    expect(await ch.client.queryJSON("SELECT day, credits_used, daily_allowance_used_pct, unknown_kiro_turns FROM tokenlayer.v_provider_usage_compare WHERE provider = 'kiro' ORDER BY day")).toEqual([
      { day: `${recentDay(6)}`, credits_used: 0.25, daily_allowance_used_pct: 0.5, unknown_kiro_turns: 1 },
      { day: `${recentDay(5)}`, credits_used: null, daily_allowance_used_pct: null, unknown_kiro_turns: 1 },
    ]);
    expect(await ch.client.queryJSON("SELECT count() AS n FROM tokenlayer.v_provider_usage_compare WHERE note = ''")).toEqual([{ n: 0 }]);
  } finally { await ch.stop(); }
}, 40000);

test("comparison sums known nullable counters while all-unknown stays NULL and measured zero stays zero", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  try {
    const counters = { input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_creation_tokens: null, reasoning_tokens: null };
    await ch.client.insert("session_events", [
      { ...counters, ts: `${recentDay(3)} 00:00:00.000`, output_tokens: 7 },
      { ...counters, ts: `${recentDay(3)} 00:00:01.000`, input_tokens: 3, cache_read_tokens: 2, cache_creation_tokens: 1 },
      { ...counters, ts: `${recentDay(2)} 00:00:00.000` },
      { ...counters, ts: `${recentDay(1)} 00:00:00.000`, output_tokens: 0 },
    ].map((row, i) => ({ ...row, machine: "fixture", harness: "claude", path: "/nullable.jsonl", generation: "g1",
      byte_offset: i, content_hash: `nullable-${i}`, type: "assistant", role: "assistant", message_id: `msg-${i}`, raw: "{}" })));
    expect(await ch.client.queryJSON("SELECT day, tokens FROM tokenlayer.v_provider_usage_compare WHERE provider = 'claude' ORDER BY day"))
      .toEqual([{ day: `${recentDay(3)}`, tokens: 13 }, { day: `${recentDay(2)}`, tokens: null }, { day: `${recentDay(1)}`, tokens: 0 }]);
  } finally { await ch.stop(); }
}, 40000);
