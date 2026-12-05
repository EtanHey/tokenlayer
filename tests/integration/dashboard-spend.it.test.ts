// Spend across every app on a real throwaway ClickHouse: the rows query reads usage_daily with FINAL, so a day that a
// `--replace` backfill tombstoned (a newer all-zero row for the same key, not merged yet) never counts its old row; and
// each span takes only its own Israel days. Days are relative to ClickHouse's own clock.
import { afterAll, expect } from "bun:test";
import { applySchema } from "../../src/lib/schema";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { addDays, spendAll, spendDays, spendMetaSQL, spendRowsSQL, SPEND_BUCKET, type SpendQueryRow } from "../../src/dashboard/spend";
import { beforeAll, test } from "../support/clickhouse-gate";

let ch: LocalClickHouse;
beforeAll(async () => { ch = await startLocalClickHouse({ prepare: applySchema }); }, 40_000);
afterAll(async () => { await ch?.stop(); });

const row = (day: string, project: string, client: string, model: string, input: number, updated_at: string) => ({
  day, machine: "m1", harness: client === "codex-cli" ? "codex" : "claude", client, project, model, sessions: input ? 1 : 0,
  messages: input ? 2 : 0, input_tokens: input, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
  reasoning_tokens: 0, source: "backfill", source_paths: 1, updated_at });

test("a tombstoned day counts nothing, and each span takes only its own days", async () => {
  const [meta] = await ch.client.queryJSON<any>(spendMetaSQL);
  const today: string = meta.today;
  const old = `${addDays(today, -1)} 00:00:00.000`, newer = `${addDays(today, -1)} 01:00:00.000`;
  // Two separate INSERTs: two parts, so nothing has merged when the query runs.
  await ch.client.insert("usage_daily", [
    row(today, "tokenlayer", "t3-code", "claude-opus-5-5", 1_000_000, old),
    row(addDays(today, -1), "golems", "codex-cli", "gpt-6.1-sol", 7_000_000, old),
    row(addDays(today, -40), "brainlayer", "claude-code", "claude-opus-5", 3_000_000, old),
  ]);
  await ch.client.insert("usage_daily", [row(addDays(today, -1), "golems", "codex-cli", "gpt-6.1-sol", 0, newer)]);
  const parts = await ch.client.queryJSON<any>("SELECT count() AS n FROM system.parts WHERE active AND table = 'usage_daily' AND database = 'tokenlayer'");
  expect(Number(parts[0].n)).toBeGreaterThanOrEqual(2);

  const read = async (span: "week" | "30d" | "90d" | "all") => {
    const [m] = await ch.client.queryJSON<any>(spendMetaSQL);
    const { from, to } = spendDays(span, m.today, m.first_day || null);
    return spendAll(await ch.client.queryJSON<SpendQueryRow>(spendRowsSQL(from, to, SPEND_BUCKET[span])), m, span);
  };
  const tokens = (s: Awaited<ReturnType<typeof read>>) => Object.fromEntries(s.rows.map(r => [r.project, r.tokens]));
  const month = await read("30d");
  expect(tokens(month)).toEqual({ tokenlayer: 1_000_000 }); // golems' replaced day is gone; brainlayer is 40 days back
  expect(tokens(await read("90d"))).toEqual({ tokenlayer: 1_000_000, brainlayer: 3_000_000 });
  const all = await read("all");
  expect(all.first_day).toBe(addDays(today, -40)); // the tombstone is not a recorded day
  expect(all.total.cost).toBe(4 + 15); // Opus 5.5 at $4/M, Opus 5 at $5/M
  // The same rows without FINAL would still count the replaced day (the reason the query must keep it).
  const plain = await ch.client.queryJSON<any>(`SELECT sum(input_tokens) AS n FROM tokenlayer.usage_daily WHERE project = 'golems'`);
  expect(Number(plain[0].n)).toBe(7_000_000);
});

test("the Spend query preserves harnesses with the same T3 client, project and model", async () => {
  const [meta] = await ch.client.queryJSON<any>(spendMetaSQL);
  const today: string = meta.today;
  const updated = `${today} 00:00:00.000`;
  await ch.client.insert("usage_daily", [
    { ...row(today, "t3-fixture", "t3-code", "", 11, updated), harness: "claude" },
    { ...row(today, "t3-fixture", "t3-code", "", 17, updated), harness: "codex" },
    { ...row(today, "t3-fixture", "t3-code", "", 23, updated), harness: "t3" },
  ]);
  const rows = await ch.client.queryJSON<SpendQueryRow>(spendRowsSQL(today, today, "day"));
  const spend = spendAll(rows.filter(r => r.project === "t3-fixture"), meta, "week");
  expect(spend.rows[0]).toMatchObject({
    // Only the Codex row proves T3 (its originator); legacy Claude and agent-less t3-code rows are T3 or Agent SDK.
    tokens: 51, agents: { claude: 11, codex: 17, other: 23 }, locations: { t3: 17, "t3-or-sdk": 34 },
  });
  expect(spend.unattributed_t3_tokens).toBe(23);
});
