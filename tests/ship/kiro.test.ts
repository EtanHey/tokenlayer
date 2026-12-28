import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { registryReader, type DiscoveryCache } from "../../src/ship/discovery";
import { kiroT3Sessions, parseKiro, kiroSession } from "../../src/ship/kiro";
import { sanitizeOutput } from "../../src/lib/egress";
import { newFileState } from "../../src/ship/parse";

test("Kiro refresh streams exact native IDs in first-seen order and drops failed refreshes", () => {
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(".local/kiro-");
  const path = join(dir, "registry");
  const db = new Database(path, { create: true });
  try {
    db.run("CREATE TABLE orchestration_v2_projection_provider_threads(driver TEXT, payload_json TEXT)");
    const insert = db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?)");
    const add = (id: unknown, driver = "kiro") =>
      insert.run(driver, JSON.stringify({ nativeThreadRef: { nativeId: id }, cwd: "/project/other" }));
    const ids = ["Z", "z", " Z ", "", ...Array.from({ length: 128 }, (_, i) => `native-${i}`)];
    db.transaction(() => {
      for (const id of ids) { add(id); add(id); }
      for (const id of [null, false, 1, {}, [], undefined]) add(id);
      add("other", "cursor");
    })();

    const cache: DiscoveryCache = {};
    let now = Date.now();
    const refresh = () => registryReader(cache.kiro, path, kiroT3Sessions,
      value => cache.kiro = value, () => now, new Set())("session", statSync(dir));
    let bulkRows = 0;
    let statements = 0;
    const original = Database.prototype.query;
    const query = spyOn(Database.prototype, "query").mockImplementation(new Proxy(original, {
      apply(target, self, args) {
        const statement = Reflect.apply(target, self, args);
        statements++;
        statement.all = new Proxy(statement.all, {
          apply(read, receiver, params) {
            const rows = Reflect.apply(read, receiver, params);
            if (!Array.isArray(rows)) throw new TypeError("Expected an array from Statement.all()");
            bulkRows += rows.length;
            return rows;
          },
        });
        return statement;
      },
    }));
    try {
      expect([...refresh()]).toEqual(ids);
    } finally {
      query.mockRestore();
    }
    expect(statements).toBeGreaterThan(0);
    now += 600_000;
    insert.run("kiro", "{");
    expect(refresh).toThrow(/malformed JSON/i);
    expect(cache.kiro).toBeUndefined();
    db.run("DELETE FROM orchestration_v2_projection_provider_threads");
    add("recovered");
    expect([...refresh()]).toEqual(["recovered"]);
    expect(bulkRows).toBe(0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Kiro only credits identified usage summaries with finite nonnegative credit units", () => {
  const state = newFileState("kiro", "kiro", 0);
  for (const usage of [-1, "0.25", null]) {
    const raw = JSON.stringify({ payload: { type: "usage_summary", turnId: "t", promptTurnSummaries: [{ unit: "credit", usage }] } });
    expect(parseKiro(raw, state).credits).toBeNull();
    expect(parseKiro(raw, state).raw).toBe(raw);
  }
  for (const payload of [{ type: "session_metadata", value: { usagePercentage: 20 } },
    { type: "usage_summary", promptTurnSummaries: [{ unit: "credit", usage: 1 }] },
    { type: "usage_summary", turnId: "t", promptTurnSummaries: [{ unit: "token", usage: 10 }] }]) {
    expect(parseKiro(JSON.stringify({ payload }), state).credits).toBeNull();
  }
  expect(parseKiro('{invalid', state).credits).toBeNull();
  expect(kiroSession("/sessions", "/sessions/workspace/sess-native/messages.jsonl")).toBe("sess-native");
  expect(kiroSession("/sessions", "/sessions/index.jsonl")).toBe("");
});


test("Kiro archives content like Claude/Codex while diagnostics redact synthetic secrets", () => {
  const state = newFileState("kiro", "kiro", 0);
  for (const type of ["user", "assistant", "agent_note", "tool_result"]) {
    const raw = JSON.stringify({ payload: { type, content: "Authorization: Bearer SYNTHETICarchiveToken0123456789" } });
    expect(parseKiro(raw, state).raw).toBe(raw);
    expect(sanitizeOutput(raw)).not.toContain("SYNTHETICarchiveToken0123456789");
  }
});
