// The Spend page's answer on a real throwaway ClickHouse: the same totals, projects and prices as /api/spend for every
// range, and the same numbers as the invented store the page's other tests use (tests/dashboard/fixtures/spend.ts).
import { afterAll, expect } from "bun:test";
import { applySchema } from "../../src/lib/schema";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { addDays, mondayOf, spendMetaSQL } from "../../src/dashboard/spend";
import { spendAnswer, type SpendPage } from "../../src/spend/answer";
import { history, spendDashboard, usage } from "../dashboard/fixtures/spend";
import { beforeAll, test } from "../support/clickhouse-gate";

let ch: LocalClickHouse;
beforeAll(async () => { ch = await startLocalClickHouse({ prepare: applySchema }); }, 40_000);
afterAll(async () => { await ch?.stop(); });

test("one history, three readers: the real store, the invented one, and /api/spend", async () => {
  const [meta] = await ch.client.queryJSON<any>(spendMetaSQL), today: string = meta.today, now = Number(meta.now);
  // A client only one day has, so a day too many or too few in any range shows.
  const rows = [...history(today, 130), ...Array.from({ length: 130 }, (_, i) => usage(addDays(today, -i), "one-a-day", "claude-code", "claude-opus-5-5", 1))];
  await ch.client.insert("usage_daily", rows.map(({ input, output, cache_read, cache_write, ...r }) => ({ ...r, machine: "m4", sessions: 1, messages: 1, input_tokens: input, output_tokens: output,
    cache_read_tokens: cache_read, cache_creation_tokens: cache_write, reasoning_tokens: 0, source: "rollup", source_paths: 1, updated_at: `${today} 00:00:00.000` })));
  const word = (machine: string, ago: number, result = "ok") => ({ machine, ts: now - ago, ingested_at: now - ago, result, error_class: result === "ok" ? "" : "Timeout", files: 0, lines: 0, bytes: 0, duration_ms: 1 });
  const words = [word("m4", 30_000), word("m1", 3 * 3600_000), word("m1", 20_000, "error")]; // the M1 answers, and sends nothing
  await ch.client.exec(`INSERT INTO tokenlayer.ship_heartbeat (machine, ts, ingested_at, result, error_class, files, lines, bytes, duration_ms) VALUES ` +
    words.map((w) => `('${w.machine}', fromUnixTimestamp64Milli(${w.ts}), fromUnixTimestamp64Milli(${w.ingested_at}), '${w.result}', '${w.error_class}', 0, 0, 0, 1)`).join(", "));

  const real = spendAnswer(ch.client), fake = spendDashboard({ rows, now: () => now, heard: { m1: now - 3 * 3600_000, m4: now - 30_000 } });
  const old = spendDashboard({ rows, now: () => now });
  const same = ({ from, to, bucket, first_day, total, rows, models, periods, late }: SpendPage) => ({ from, to, bucket, first_day, total, rows, periods, late,
    models: [...models].sort((a, b) => a.key.localeCompare(b.key)) });
  for (const [ask, query, before] of [[() => real.span("week"), "?span=week", "week"], [() => real.span("30d"), "?span=30d", "30d"], [() => real.span("90d"), "?span=90d", "90d"], [() => real.span("all"), "?span=all", "all"],
    [() => real.week(addDays(mondayOf(today), -7)), `?week=${addDays(mondayOf(today), -7)}`, "lastweek"]] as const) {
    const { answer } = await ask(), invented = await (await fake.ask("/api/spend-page" + query)).json() as SpendPage, b = await (await old.ask("/api/spend?span=" + before)).json() as any;
    expect([query, JSON.parse(JSON.stringify(same(answer)))]).toEqual([query, same(invented)]);
    expect(answer.total).toEqual({ tokens: b.total.tokens, cost: b.total.cost, unpriced_tokens: b.total.unpriced_tokens });
    expect(answer.rows.map((r) => [r.project, r.tokens, r.cost])).toEqual(b.rows.map((r: any) => [r.project, r.tokens, r.cost]));
    const days = { week: (Date.parse(today) - Date.parse(mondayOf(today))) / 864e5 + 1, lastweek: 7, "30d": 30, "90d": 90, all: 130 }[before];
    expect([query, answer.rows.find((r) => r.project === "one-a-day")!.tokens]).toEqual([query, days]);
  }
  expect((await real.span("week")).answer.late.map((l) => l.mac)).toEqual(["m1"]);
}, 60_000);
