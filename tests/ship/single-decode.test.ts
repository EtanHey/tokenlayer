import { expect, test } from "bun:test";
import { parseAntigravity } from "../../src/ship/antigravity";
import { parseKiro } from "../../src/ship/kiro";
import { newFileState } from "../../src/ship/parse";

function decodeOnce<T>(parse: () => T): T {
  const original = JSON.parse;
  let calls = 0;
  try {
    JSON.parse = (...args: Parameters<typeof JSON.parse>) => {
      calls++;
      return original(...args);
    };
    const row = parse();
    expect(calls).toBe(1);
    return row;
  } finally {
    JSON.parse = original;
  }
}

test("Kiro decodes once and preserves credit, metadata and original bytes", () => {
  const state = { ...newFileState("kiro", "kiro", 0), sessionId: "s", cwd: "/work/demo", model: "m" };
  const before = structuredClone(state);
  const raw = '  {"payload":{"type":"usage_summary","executionId":"é","promptTurnSummaries":[{"unit":"credit","usage":0.25},{"unit":"credit","usage":2}]}}\r';
  expect(decodeOnce(() => parseKiro(raw, state))).toMatchObject({
    raw, session_id: "s", cwd: "/work/demo", model: "m", message_id: "é", type: "kiro:usage_summary", credits: 2.25,
  });
  expect(state).toEqual(before);
});

test("Antigravity decodes once and carries only valid timestamps", () => {
  const state = newFileState("antigravity-cli", "antigravity", 0);
  const seconds = Math.floor(Date.now() / 1000);
  const raw = ` {"created_at":${seconds},"model":"λ","input_tokens":4.8,"output_tokens":2,"cache_read_tokens":1} `;
  const ts = new Date(seconds * 1000).toISOString().replace("T", " ").slice(0, -1);
  expect(decodeOnce(() => parseAntigravity(raw, state))).toMatchObject({
    raw, ts, model: "λ", input_tokens: 4, output_tokens: 2, cache_read_tokens: 1,
  });
  expect(parseAntigravity('{"created_at":"bad"}', state).ts).toBe(ts);
  expect(state.lastTsMs).toBe(seconds * 1000);
});

test("invalid rows ignore provider fields even when the sentinel is valid JSON", () => {
  const kiro = newFileState("kiro", "kiro", 0);
  const anti = newFileState("antigravity-cli", "antigravity", 0);
  const sentinel = '{"type":"invalid","created_at":42,"input_tokens":7,"model":"ignored","payload":{"type":"usage_summary","turnId":"t","promptTurnSummaries":[{"unit":"credit","usage":1}]}}';
  for (const raw of [sentinel, "null", "42", "false", '"text"', "[]", "{"]) {
    expect(parseKiro(raw, kiro)).toMatchObject({ raw, type: "kiro:invalid", credits: null, message_id: "" });
    expect(() => parseAntigravity(raw, anti)).toThrow("no preceding timestamp");
    const carried = { ...anti, lastTsMs: 1000 };
    expect(parseAntigravity(raw, carried)).toMatchObject({
      raw, type: "invalid", ts: "1970-01-01 00:00:01.000", input_tokens: 0, model: "",
    });
    expect(carried.lastTsMs).toBe(1000);
  }
});
