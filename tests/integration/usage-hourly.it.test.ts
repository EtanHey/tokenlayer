import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { test } from "../support/clickhouse-gate";
import { FIXTURE_HOME, recentDay } from "../support/recent-day";
import { startLocalClickHouse } from "../../src/lib/local-clickhouse";
import { applySchema } from "../../src/lib/schema";
import { rollupDaily } from "../../src/usage-daily/rollup";
import { backfillDaily } from "../../src/usage-daily/backfill";
import { DAILY_COUNTERS, israelDayStartUtcMs, israelDay, addDays } from "../../src/usage-daily/types";
import { spendAnswer } from "../../src/spend/answer";
import { spendDashboard } from "../dashboard/fixtures/spend";

test("hours survive growth, project moves, a stopped writer, both Israel clock changes and replacement", async () => {
  const local = await startLocalClickHouse({ prepare: applySchema }), ch = local.client;
  mkdirSync(".local", { recursive: true });
  const warnings: string[] = [];
  const dir = mkdtempSync(".local/hourly-"), run = () => rollupDaily(ch, { statePath: dir + "/state", onWarning: msg => warnings.push(msg) });
  try {
    const day = recentDay(2), today = israelDay(Date.now()), old = recentDay(12);
    let n = 0;
    const line = (ms: number, harness = "claude") => ({
      machine: "m1", harness, path: "/" + harness, generation: "g", byte_offset: ++n, content_hash: String(n),
      ts: new Date(ms).toISOString().slice(0, 23).replace("T", " "), session_id: "s", cwd: FIXTURE_HOME + "/Gits/old",
      type: "assistant", role: "assistant", model: "claude-opus-5-5", message_id: "m" + n, raw: "{}",
      input_tokens: 10, output_tokens: 5, cache_read_tokens: 4, cache_creation_tokens: 3, reasoning_tokens: 2,
    });
    const midnight = israelDayStartUtcMs(day);
    const changes = Array.from({ length: 370 }, (_, i) => addDays(today, -i - 1)).map(d => {
      const start = israelDayStartUtcMs(d);
      return { d, start, hours: (israelDayStartUtcMs(addDays(d, 1)) - start) / 3600000 };
    }).filter(c => c.hours !== 24);
    expect(new Set(changes.map(c => c.hours))).toEqual(new Set([23, 25]));
    await ch.insert("session_events", [line(midnight - 1), line(midnight), line(israelDayStartUtcMs(old)), line(Date.now()),
      ...changes.flatMap(c => Array.from({ length: c.hours }, (_, i) => line(c.start + i * 3600000, "antigravity"))) ]);
    await rollupDaily(ch, { all: true });
    await ch.exec("TRUNCATE TABLE tokenlayer.usage_hourly");
    expect((await run()).rowsWritten).toBe(0);
    const keys = "day, machine, harness, client, project, model";
    const equal = async () => {
      const sums = DAILY_COUNTERS.map(k => `sum(${k}) AS ${k}`).join(", ");
      const read = (table: string) => ch.queryJSON(`SELECT ${keys}, ${sums} FROM tokenlayer.${table} FINAL GROUP BY ${keys} HAVING input_tokens > 0 ORDER BY ${keys}`);
      expect(await read("usage_hourly")).toEqual(await read("usage_daily"));
    };
    await equal();
    const page = (d: string) => spendAnswer(ch).day(d).then(r => r.answer);
    expect((await page(day)).periods[0]!.tokens).toBe(22);
    expect((await page(addDays(day, -1))).periods[23]!.tokens).toBe(22);
    const current = (await page(today)).periods;
    const now = current.findIndex(p => p.in_progress);
    expect(now).toBeGreaterThanOrEqual(0);
    expect(current.map(p => p.future)).toEqual(current.map((_, i) => i > now));
    expect((await spendAnswer(ch).span("30d")).answer.hourly_days).toContain(old);
    for (const c of changes) {
      const p = await page(c.d);
      expect(p.periods).toHaveLength(24);
      expect(p.periods[c.hours === 25 ? 1 : 2]!.tokens).toBe(c.hours === 25 ? 44 : 0);
      expect(p.total.tokens).toBe(22 * c.hours);
      // One project is all of that day, so its own hours are the bars.
      const own = Array<number>(24).fill(0);
      for (const part of p.rows[0]!.parts) for (const [bar, tokens] of part.bars) own[bar]! += tokens;
      expect([p.rows.length, own]).toEqual([1, p.periods.map(x => x.tokens)]);
    }
    const physical = () => ch.exec("SELECT count() FROM tokenlayer.usage_hourly");
    const before = await physical();
    await run();
    expect(await physical()).toBe(before);
    await ch.insert("session_events", [line(midnight + 3600000)]);
    const insert = ch.insert.bind(ch);
    ch.insert = async (table, rows, token) => {
      if (table === "usage_hourly") throw Error("cut");
      return insert(table, rows, token);
    };
    expect(await run()).toMatchObject({ rowsWritten: 1, read: { fault: true } });
    expect(warnings.pop()).toContain("cut");
    ch.insert = insert;
    expect(await page(day)).toMatchObject({ bucket: "day", total: { tokens: 44 } });
    expect(await run()).toMatchObject({ rowsWritten: 0, read: { fault: false } });
    await equal();
    await ch.exec("DROP TABLE tokenlayer.usage_hourly");
    expect(await run()).toMatchObject({ rowsWritten: 0, read: { fault: true } });
    expect(warnings.pop()).toContain("usage_hourly");
    await applySchema(ch);
    expect((await run()).read.fault).toBe(false);
    await equal();
    await ch.exec(`ALTER TABLE tokenlayer.session_events UPDATE cwd = '${FIXTURE_HOME}/Gits/new' WHERE ts >= fromUnixTimestamp64Milli(${midnight}) AND harness='claude' SETTINGS mutations_sync=2`);
    await run();
    await equal();
    expect((await page(day)).rows[0]!.project).toBe("new");
    const historic = recentDay(45);
    for (const table of ["usage_daily", "usage_hourly"]) {
      const seed = await ch.queryJSON<object>(`SELECT * EXCEPT updated_at FROM tokenlayer.${table} FINAL WHERE day='${day}' AND input_tokens > 0`);
      await ch.insert(table, seed.map(row => ({ ...row, day: historic })));
      expect(Number(await ch.exec(`SELECT sum(input_tokens) FROM tokenlayer.${table} FINAL WHERE day='${historic}'`))).toBe(20);
    }
    expect((await page(historic)).bucket).toBe("hour");
    const root = dir + "/claude";
    mkdirSync(root + "/project", { recursive: true });
    writeFileSync(root + "/project/a.jsonl", JSON.stringify({ type: "assistant", sessionId: "s", cwd: FIXTURE_HOME + "/Gits/other",
      timestamp: historic + "T12:00:00Z", message: { id: "msg", role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 90, output_tokens: 5 } } }) + "\n");
    await backfillDaily({ machine: "m1", roots: [{ kind: "claude", dir: root }], clickhouse: ch, apply: true, replace: true, allowLower: true });
    expect(await page(historic)).toMatchObject({ bucket: "day", total: { tokens: 95 } });
    expect(Number(await ch.exec(`SELECT sum(input_tokens) FROM tokenlayer.usage_hourly FINAL WHERE day='${historic}'`))).toBe(0);
    const fake = spendDashboard({});
    for (const value of ["bad", addDays(today, 1), day + "&day=" + day, day + "&span=week"]) {
      expect((await fake.ask("/api/spend-page?day=" + value)).status).toBe(400);
    }
    expect((await fake.ask("/api/spend-page?day=" + day)).status).toBe(200);

    // Outside the daily rewrite window a partial source must not replace a complete breakdown.
    const prior = await page(old);
    expect(prior.bucket).toBe("hour");
    await ch.exec(`ALTER TABLE tokenlayer.session_events UPDATE input_tokens = 1
      WHERE ts = fromUnixTimestamp64Milli(${israelDayStartUtcMs(old)}) AND harness='claude' SETTINGS mutations_sync=2`);
    expect((await run()).read.pathsRead).toBe(1);
    expect((await page(old)).periods).toEqual(prior.periods);

    // Move the rollup clock until only the end of a machine's first Israel day survives.
    const boundary = recentDay(5), at = Date.parse(boundary + "T12:00:00Z");
    await ch.insert("session_events", [{ ...line(at), machine: "m4" }]);
    const [sample] = await ch.queryJSON<object>(`SELECT * EXCEPT updated_at FROM tokenlayer.usage_daily FINAL WHERE day='${today}' AND input_tokens > 0 AND harness='claude'`);
    await ch.insert("usage_daily", [{ ...sample, machine: "m4", day: boundary, project: "old" }]);
    expect(Number(await ch.exec(`SELECT sum(input_tokens) FROM tokenlayer.usage_daily FINAL WHERE machine='m4' AND day='${boundary}' AND project='old'`))).toBe(10);
    const exec = ch.exec.bind(ch);
    ch.exec = (sql, options) => exec(sql.replaceAll("now64(3)", `fromUnixTimestamp64Milli(${at + 30 * 86400000 - 1000})`), options);
    await run();
    expect(Number(await exec(`SELECT count() FROM tokenlayer.usage_hourly WHERE machine='m4' AND day='${boundary}'`))).toBe(0);
  } finally { await local.stop(); rmSync(dir, { recursive: true, force: true }); }
}, 60000);
