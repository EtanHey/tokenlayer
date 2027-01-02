import { Database } from "bun:sqlite";
import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cutThreads, outcome, stoppedThreads } from "../../src/wake/threads";
import { cut, shown, t3State } from "./t3-state";

const dir = mkdtempSync(join(tmpdir(), "wake-plan-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const now = Date.now(), since = now - 60_000;
const failed = { status: "failed", at: now, ...shown[429]() };
for (const schema of ["before", "after"] as const) {
  const path = join(dir, schema);
  for (const analyze of [false, true]) test(`bound index searches ${schema} migration, ANALYZE=${analyze}`, () => {
    const runs = [...Array(78).fill({ status: "completed", at: now }), failed, cut(now)];
    t3State(path, Array.from({ length: 20 }, (_, i) => ({ id: String(i), settled: true, runs })), schema);
    using db = new Database(path);
    if (analyze) db.exec("ANALYZE");
    const capture = spyOn(Database.prototype, "query");
    let statements: string[];
    try {
      for (const only of [undefined, "1"]) {
        stoppedThreads(path, since, only);
        cutThreads(path, since, now, only);
      }
      outcome(path, "1", 80);
      statements = [...new Set(capture.mock.calls.map(([sql]) => sql))];
    } finally { capture.mockRestore(); }
    const bad: string[] = [];
    expect(statements.length).toBeGreaterThanOrEqual(7);
    for (const sql of statements) {
      const plan = db.query<{ detail: string }, []>("EXPLAIN QUERY PLAN " + sql).all();
      if (schema === "after" && sql.includes("AS message")) {
        for (const { detail } of plan) if (detail.includes("TEMP B-TREE")) bad.push(detail);
      }
      const aliases = new Set([...sql.matchAll(/projection_runs(?: (\w+))?/g)].map(m => m[1] ?? "orchestration_v2_projection_runs"));
      const runSteps = plan.filter(p => aliases.has(p.detail.split(" ")[1]!));
      for (const { detail } of runSteps) if (!detail.startsWith("SEARCH ")) bad.push(detail);
      if (sql.includes("WITH f AS")) {
        if (!runSteps[0]?.detail.includes("(thread_id=? AND status=?")) bad.push(runSteps[0]?.detail ?? "missing runs search");
        if (!runSteps.some(p => p.detail.includes("completed_at>?"))) bad.push("missing time bound");
        if (plan.some(p => p.detail.startsWith("SCAN k ") && !p.detail.includes("COVERING"))) bad.push("thread table scan");
      }
      if (sql.includes("orchestration_command_receipts")) {
        expect(plan[0]?.detail).toContain("idx_orch_command_receipts_aggregate (aggregate_kind=? AND aggregate_id=?)");
        expect(plan.some(p => p.detail.includes("idx_orch_command_receipts_sequence"))).toBe(false);
      }
      for (const [, table, alias] of sql.matchAll(/projection_(turn_items|provider_turns|run_attempts|subagents) (\w+)/g)) {
        const steps = plan.filter(p => p.detail.split(" ")[1] === alias);
        expect(steps.length).toBeGreaterThan(0);
        for (const { detail } of steps) {
          if (table === "turn_items" && !detail.includes("run_id=?")) bad.push(detail);
          const index = /^SEARCH \w+ USING (?:COVERING )?INDEX (\w+) /.exec(detail)?.[1];
          const first = index && db.query<{ name: string }, [string]>("SELECT name FROM pragma_index_info(?) WHERE seqno=0").get(index)?.name;
          if (!first || !detail.includes("(" + first + "=?")) bad.push(detail);
        }
      }
    }
    expect([...new Set(bad)]).toEqual([]);
  });

  test(`the greater item id wins equal message ordinals ${schema} migration`, () => {
    t3State(path, [{ id: "one", runs: [failed] }], schema);
    using db = new Database(path);
    db.exec(`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, payload_json, inline_work_output)
      VALUES ('z', 'one', 'one:1', 1002, 'assistant_message', 'completed', '{"text":"ok"}', 1)`);
    expect(stoppedThreads(path, since)).toHaveLength(0);
    db.exec("UPDATE orchestration_v2_projection_turn_items SET turn_item_id = 'a' WHERE turn_item_id = 'z'");
    expect(stoppedThreads(path, since)).toHaveLength(1);
  });

  test(`three reads over 200k items ${schema} migration`, () => {
    t3State(path, Array.from({ length: 200 }, (_, i) => ({ id: String(i), runs: [failed, cut(now)] })), schema);
    using db = new Database(path);
    db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 500)
      INSERT INTO orchestration_v2_projection_turn_items(turn_item_id, thread_id, run_id, ordinal, type, status, payload_json)
      SELECT run_id || ':extra:' || x, thread_id, run_id, ordinal*1000+x+10, 'reasoning', 'completed', '{}'
      FROM orchestration_v2_projection_runs CROSS JOIN n`);
    const start = performance.now();
    expect(stoppedThreads(path, since)).toHaveLength(200);
    expect(cutThreads(path, since, now)).toHaveLength(200);
    expect(outcome(path, "1", 1)).toBe("continued");
    const ms = performance.now() - start;
    console.info(schema, "three reads (ms)", ms);
    expect(ms).toBeLessThan(2000);
  }, 90_000);
}
