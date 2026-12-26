import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ClickHouse } from "../../src/lib/clickhouse";
import { backfillDaily, type BackfillOptions } from "../../src/usage-daily/backfill";
import { parseCliArgs } from "../../src/usage-daily/main";
import type { UsageDailyRow } from "../../src/usage-daily/types";
import { recentDay } from "../support/recent-day";

const timestamp = recentDay(45) + "T12:00:00Z";
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const remove of cleanup.splice(0).reverse()) remove();
});

function fixture() {
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(".local/backfill-");
  cleanup.push(() => rmdirSync(dir));
  const rows: UsageDailyRow[] = [];
  const writes: string[] = [];
  const clickhouse = {
    config: { database: "tokenlayer" },
    async queryJSON(sql: string) {
      if (sql.includes("FROM system.tables")) return [{ n: 1 }];
      return sql.includes("FROM tokenlayer.usage_daily") ? rows : [];
    },
    async insert(table: string, batch: UsageDailyRow[]) {
      writes.push(table);
      if (table === "usage_daily") rows.push(...batch);
    },
  } as unknown as ClickHouse;
  const opts: BackfillOptions = { machine: "m1", apply: true, clickhouse, roots: [] };
  function source(kind: "claude" | "antigravity-cli" | "codex", name: string) {
    const root = join(dir, kind);
    opts.roots.push({ kind, dir: root });
    const path = join(root, name);
    let folder = dir;
    for (const part of [kind, ...name.split("/").slice(0, -1)]) {
      const current = join(folder, part);
      mkdirSync(current);
      cleanup.push(() => rmdirSync(current));
      folder = current;
    }
    cleanup.push(() => unlinkSync(path));
    return (record: object) => writeFileSync(path, JSON.stringify(record) + "\n");
  }
  const write = source("claude", "one.jsonl");
  const claude = (thinking: number) => write({
    type: "assistant", timestamp, sessionId: "one", entrypoint: "cli",
    message: { role: "assistant", id: "msg", model: "example",
      usage: { output_tokens: 100, output_tokens_details: { thinking_tokens: thinking } } },
  });
  claude(60);
  return { opts, rows, writes, source, claude };
}

test("repair then ordinary apply fills the entire day once", async () => {
  const { opts, rows, writes, source } = fixture();
  const write = source("antigravity-cli", "two/.system_generated/logs/transcript.jsonl");
  const record = { type: "PLANNER_RESPONSE", model: "example", output_tokens: 100 };
  write(record);
  expect(await backfillDaily({ ...opts, apply: false })).toMatchObject({ filesFailed: 1, plannedRows: 1 });
  const failure = await backfillDaily(opts).catch((err: Error) => err.message);
  const initial = writes.slice();
  write({ ...record, created_at: timestamp });
  const retry = await backfillDaily(opts);
  expect(rows.reduce((sum, r) => sum + r.output_tokens, 0)).toBe(200);
  expect(initial).toEqual([]);
  expect(failure).toContain("antigravity-cli=1");
  expect(failure).toContain("--allow-partial");
  expect(retry.rowsWritten).toBe(2);
  expect((await backfillDaily(opts)).skippedExistingRows).toBe(2);
});

test("a missing decoder blocks even an explicitly lower replacement", async () => {
  const { opts, source, writes } = fixture();
  source("codex", "rollout-one.jsonl.zst")({});
  const path = process.env.PATH;
  try {
    process.env.PATH = "/nonexistent";
    expect(await backfillDaily({ ...opts, apply: false })).toMatchObject({
      filesFailed: 1, failuresByKind: { "codex.zst": 1 }, plannedRows: 1,
    });
    await expect(backfillDaily({ ...opts, replace: true, allowLower: true })).rejects.toThrow("codex.zst=1");
    expect(writes).toEqual([]);
    const args = parseCliArgs(["backfill", "--apply", "--allow-partial"]);
    if (args.command !== "backfill") throw new Error("expected backfill");
    expect((await backfillDaily({ ...opts, allowPartial: args.allowPartial })).rowsWritten).toBe(1);
    expect(() => parseCliArgs(["backfill", "--allow-partial"])).toThrow("requires --apply");
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
});

test("less reasoning lowers only the reasoning counter", async () => {
  const { opts, claude, rows } = fixture();
  await backfillDaily(opts);
  expect(rows[0]?.reasoning_tokens).toBe(60);
  claude(0);
  const dry = await backfillDaily({ ...opts, apply: false, replace: true });
  expect(dry.lowerDays).toEqual([]);
  expect(dry.lowerGroups).toMatchObject([{ counter: "reasoning_tokens", oldTokens: 60, newTokens: 0 }]);
  await expect(backfillDaily({ ...opts, replace: true, allowPartial: true })).rejects.toThrow("reasoning_tokens");
});
