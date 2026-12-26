import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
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
  const warnings: string[] = [];
  const opts: BackfillOptions = { machine: "m1", apply: true, clickhouse, roots: [], onWarning: msg => warnings.push(msg) };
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
    return (...records: object[]) => {
      const bytes = Buffer.from(records.map(record => JSON.stringify(record)).join("\n") + "\n");
      writeFileSync(path, name.endsWith(".zst") ? Bun.zstdCompressSync(bytes) : bytes);
    };
  }
  const write = source("claude", "one.jsonl");
  const claude = (thinking: number) => write({
    type: "assistant", timestamp, sessionId: "one", entrypoint: "cli",
    message: { role: "assistant", id: "msg", model: "example",
      usage: { output_tokens: 100, output_tokens_details: { thinking_tokens: thinking } } },
  });
  claude(60);
  return { opts, rows, writes, source, claude, warnings };
}

test("a stored T3 day stays put unless replacement moves its usage to Codex once", async () => {
  const { opts, rows, source } = fixture();
  opts.roots.length = 0;
  const usage = { input_tokens: 300, output_tokens: 0 };
  source("codex", "rollout-one.jsonl")(
    { type: "session_meta", timestamp, payload: { id: "one", originator: "T3 Code" } },
    { type: "event_msg", timestamp, payload: { type: "token_count", info: { total_token_usage: usage, last_token_usage: usage } } },
  );
  await backfillDaily(opts);
  expect(rows).toMatchObject([{ harness: "codex", client: "t3-code", input_tokens: 300 }]);
  rows[0]!.harness = "t3"; // Same bucket as stored before the relabel.
  expect(await backfillDaily(opts)).toMatchObject({ skippedExistingRows: 1, rowsWritten: 0 });
  expect(rows).toHaveLength(1);
  expect(await backfillDaily({ ...opts, replace: true })).toMatchObject({ tombstonesWritten: 1, lowerGroups: [] });
  expect(rows.slice(1)).toMatchObject([
    { harness: "codex", client: "t3-code", input_tokens: 300 },
    { harness: "t3", client: "t3-code", input_tokens: 0, messages: 0, sessions: 0 },
  ]);
});

test("repair then ordinary apply fills the entire day once", async () => {
  const { opts, rows, writes, source, warnings } = fixture();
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
  expect(warnings[0]).toContain("logs/transcript.jsonl");
  expect(retry.rowsWritten).toBe(2);
  expect((await backfillDaily(opts)).skippedExistingRows).toBe(2);
});

test("a missing decoder blocks even an explicitly lower replacement", () => {
  const { opts, source } = fixture();
  source("codex", "rollout-one.jsonl.zst")({ type: "session_meta", timestamp, payload: { id: "one" } });
  const script = `
    import { backfillDaily } from "./src/usage-daily/backfill.ts";
    const warnings = [], writes = [];
    const clickhouse = { config: { database: "tokenlayer" }, queryJSON: async () => [], insert: async table => writes.push(table) };
    const opts = { machine: "m1", roots: ${JSON.stringify(opts.roots)}, clickhouse, onWarning: msg => warnings.push(msg) };
    const dry = await backfillDaily({ ...opts, apply: false });
    const error = await backfillDaily({ ...opts, apply: true, replace: true, allowLower: true }).catch(e => e.message);
    console.log(JSON.stringify({ decoder: Bun.which("zstd"), dry, error, warnings, writes }));
  `;
  const child = Bun.spawnSync([process.execPath, "--eval", script], { env: { PATH: "" } });
  expect(child.exitCode).toBe(0);
  const result = JSON.parse(child.stdout.toString());
  expect(result.decoder).toBeNull();
  expect(result.dry).toMatchObject({ filesFailed: 1, failuresByKind: { "codex.zst": 1 }, plannedRows: 1 });
  expect(result.error).toContain("codex.zst=1");
  expect(result.writes).toEqual([]);
  expect(result.warnings[0]).toContain("rollout-one.jsonl.zst");
});

test.skipIf(process.getuid?.() === 0)("a listable folder without search permission fails file stat", async () => {
  const { opts, source, warnings, writes } = fixture();
  source("codex", "blocked.jsonl")({});
  const dir = opts.roots[1]!.dir;
  chmodSync(dir, 0o400);
  try {
    await expect(backfillDaily(opts)).rejects.toThrow("codex=1");
    expect(writes).toEqual([]);
    expect(warnings[0]).toContain("blocked.jsonl");
  } finally {
    chmodSync(dir, 0o700);
  }
});

test("an unlistable folder blocks apply but a missing root is empty", async () => {
  const { opts, source, warnings, writes } = fixture();
  source("codex", "nested/session.jsonl")({});
  const dir = join(opts.roots[1]!.dir, "nested");
  opts.roots.push({ kind: "kiro", dir: join(dir, "missing") });
  expect((await backfillDaily({ ...opts, apply: false })).filesFailed).toBe(0);
  if (process.getuid?.() === 0) return;
  chmodSync(dir, 0o100);
  try {
    await expect(backfillDaily(opts)).rejects.toThrow("codex.folder=1");
    expect(writes).toEqual([]);
    expect(warnings[0]).toContain("codex/nested");
    const args = parseCliArgs(["backfill", "--apply", "--allow-partial"]);
    if (args.command !== "backfill") throw new Error("expected backfill");
    expect((await backfillDaily({ ...opts, allowPartial: args.allowPartial })).rowsWritten).toBe(1);
    expect(() => parseCliArgs(["backfill", "--allow-partial"])).toThrow("requires --apply");
  } finally {
    chmodSync(dir, 0o700);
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
