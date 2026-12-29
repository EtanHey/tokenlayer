// Spend across every app on a real throwaway ClickHouse: the rows query reads usage_daily with FINAL, so a day that a
// `--replace` backfill tombstoned (a newer all-zero row for the same key, not merged yet) never counts its old row; and
// each span takes only its own Israel days. Days are relative to ClickHouse's own clock.
import { afterAll, expect } from "bun:test";
import { applySchema } from "../../src/lib/schema";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { addDays, CLIENT_GROUPS, COVERED_AGENTS, spendAll, spendDays, spendMetaSQL, spendRowsSQL, SPEND_BUCKET,
  type SpendQueryRow } from "../../src/dashboard/spend";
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

// Spend takes "No Claude records before <day>" from one query and Claude's tokens from another. Each client below starts
// its agent's history on Tuesday, two days before a client both have always known. Both must name Tuesday, or a bar with
// that agent's tokens says the agent was not recorded yet.
const KNOWN = { claude: "claude-code", codex: "codex-cli", antigravity: "agy", other: "kiro" } as const;
const CASES: { client: string; agent: keyof typeof KNOWN; harness: string; model: string }[] = [
  ...Object.entries(CLIENT_GROUPS).map(([client, [agent]]) => ({ client, agent, harness: agent, model: "" })),
  // Older generic T3 rows name their agent by harness, or by model id where the harness is only "t3".
  { client: "t3-code", agent: "claude", harness: "claude", model: "" },
  { client: "t3-code", agent: "claude", harness: "t3", model: "claude-opus-5-5" },
  { client: "t3-code", agent: "codex", harness: "codex", model: "" },
  { client: "t3-code", agent: "codex", harness: "t3", model: "gpt-6.1-sol" },
  { client: "t3-code", agent: "codex", harness: "t3", model: "GPT-6.1-SOL" }, // the names are read without regard to case, on both sides
  { client: "t3-code", agent: "claude", harness: "t3", model: "Claude-Opus-5-5" },
  { client: "t3-code", agent: "antigravity", harness: "antigravity", model: "" },
  { client: "t3-code", agent: "other", harness: "t3", model: "" },
];
for (const c of CASES) test(`first recorded day and token total agree: ${[c.client, c.harness, c.model].filter(Boolean).join(", ")}`, async () => {
  await ch.client.exec("TRUNCATE TABLE tokenlayer.usage_daily"); // This file's own throwaway store.
  const [clock] = await ch.client.queryJSON<any>(spendMetaSQL);
  const today: string = clock.today, { from, to } = spendDays("lastweek", today, null);
  const first = addDays(from, 1), later = addDays(from, 3), at = `${today} 00:00:00.000`;
  await ch.client.insert("usage_daily", [
    { ...row(from, "p", "other", "", 5, at), harness: "other" }, // The history starts on Monday, without the agent.
    { ...row(first, "p", c.client, c.model, 50, at), harness: c.harness },
    { ...row(later, "p", KNOWN[c.agent], "", 50, at), harness: c.agent },
  ]);
  const [read] = await ch.client.queryJSON<any>(spendMetaSQL);
  const spend = spendAll(await ch.client.queryJSON<SpendQueryRow>(spendRowsSQL(from, to, "day")), { ...read, today }, "lastweek");
  expect(spend.periods.find(p => p.start === first)!.agents).toEqual({ [c.agent]: 50 });
  const firstByTokens = COVERED_AGENTS.map(a => spend.periods.find(p => p.agents[a])?.start ?? "");
  expect(String(read.agent_first).split("|")).toEqual(firstByTokens);
  // Only Monday lacks the agent; no bar that holds its tokens says so.
  expect(spend.periods.filter(p => p.uncovered.length).map(p => [p.start, ...p.uncovered]))
    .toEqual(c.agent === "other" ? [] : [[from, c.agent]]);
});
