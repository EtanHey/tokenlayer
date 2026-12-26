// schema/016: "spend by folder" takes most sessions' folder from a small table filled at insert. It must answer exactly
// what the full read of session_events answers, in every state the two tables can be in, and never fail an insert.
import { afterAll, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { createHandler } from "../../src/dashboard/server";
import { LIMITS, SPEND_SPANS, spendSpanSQL } from "../../src/dashboard/overview";
import type { ClickHouse } from "../../src/lib/clickhouse";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { applySchema } from "../../src/lib/schema";
import { applySessionFolders, fillSessionFolders, FOLDERS_READY_SQL } from "../../src/lib/session-folders";
import { BACKED_OUT, BACK_OUT_SQL, COPY_BACK_DAYS_SQL, copyBackSQL, repartitionSessionEvents } from "../../src/lib/session-repartition";
import { fakeHub } from "../fable/fixtures";
import { serialTest as test } from "../support/clickhouse-gate";
import { holdInsert } from "../support/held-insert";
import { spendFullReadSQL } from "../support/spend-full-read";

const running: LocalClickHouse[] = [];
afterAll(async () => { await Promise.all(running.map(c => c.stop())); });
async function server(queryLog = false): Promise<ClickHouse> {
  const local = await startLocalClickHouse({ queryLog, prepare: applySchema });
  running.push(local);
  return local.client;
}

const MIN = 60_000, H = 60 * MIN, D = 24 * H;
const at = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
let serial = 0;
function event(session_id: string, ms: number, project: string, over: Record<string, unknown> = {}) {
  return { machine: "m1", harness: "claude", path: `/s/${session_id}.jsonl`, generation: "g", byte_offset: ++serial,
    content_hash: "h" + serial, line_bytes: 1, ts: at(ms), session_id, project, cwd: project && "/work/" + project,
    type: "assistant", role: "assistant", raw: "{}", ...over };
}
function request(session_id: string, ms: number) {
  return { ts: at(ms), execution_id: "e" + ++serial, request_id: "r" + serial, hub: "m1", credential: "c1", provider: "claude",
    model: ["claude-opus-5-6", "claude-fable-5-2"][serial % 2], session_id, total_tokens: 1000 + serial };
}
const weekStart = async (ch: ClickHouse) => Number((await ch.exec(`SELECT toUnixTimestamp64Milli(
  toDateTime64(toStartOfWeek(now64(3), 1, 'Asia/Jerusalem'), 3, 'Asia/Jerusalem'))`)).trim());
const ready = async (ch: ClickHouse) => Number((await ch.exec(`SELECT ${FOLDERS_READY_SQL}`)).trim());
const folders = async (ch: ClickHouse, session: string) => (await ch.queryJSON<{ folder: string }>(
  `SELECT DISTINCT folder FROM tokenlayer.session_folder_days WHERE session_id = '${session}' ORDER BY folder`)).map(r => r.folder);
/** Both reads of every span, as rows in a fixed order. */
async function expectSame(ch: ClickHouse, what: string, asOf?: number) {
  for (const span of SPEND_SPANS) {
    const rows = async (sql: string) => (await ch.queryJSON(asOf === undefined ? sql :
      sql.replaceAll("now64(3)", `fromUnixTimestamp64Milli(${asOf})`))).map(r => JSON.stringify(r)).sort();
    const [fast, full] = [await rows(spendSpanSQL(span)), await rows(spendFullReadSQL(span))];
    expect(fast, `${what}, ${span}`).toEqual(full);
    if (asOf !== undefined && span === "week") expect(full.length, `${what} compared an empty week`).toBeGreaterThan(0);
    if (span === "30d") expect(full.length, `${what} compared nothing`).toBeGreaterThan(1);
  }
}
const spent = async (ch: ClickHouse, span: typeof SPEND_SPANS[number] = "30d") => Object.fromEntries(
  (await ch.queryJSON<{ project: string; requests: string }>(spendSpanSQL(span))).map(r => [r.project, Number(r.requests)]));

test("named cases: the same rows as the full read, before and after merges, late rows and a missing view", async () => {
  const ch = await server(), now = Date.now(), week = await weekStart(ch), day = 6 * D;
  await ch.exec("SYSTEM STOP MERGES"); // Both versions of a replaced row stay visible until the OPTIMIZE below.
  const twice = event("twice", now - 2 * D, "Old name", { ingested_at: at(now) });
  const rows = [
    event("one", now - day, "Solo"), event("one", now - day + H, "Solo"),
    event("moved", now - day, "A"), event("moved", now - day + 2 * H, "B"),
    event("shuttle", now - 3 * H, "A"), event("shuttle", now - 3 * H + 10_000, "B"), event("shuttle", now - 3 * H + 20_000, "A"),
    twice,
    event("cwd-only", now - H, "", { cwd: "/elsewhere" }), event("mixed", now - H, "", { cwd: "/elsewhere" }), event("mixed", now - H / 2, "A"),
    event("no-folder", now - H, ""), event("", now - H, "Nobody"),
    event("later", now - 5 * D, "Later"),
    // The window's edges lie inside a UTC day (Monday midnight in Israel): the same day has events on both sides.
    event("edge-start", week - 2 * D - 20 * MIN, "Before the window"), event("edge-start", week - 2 * D + 20 * MIN, "In the window"),
    event("edge-out", week - 2 * D - 20 * MIN, "Before the window"),
    event("edge-end", week - 20 * MIN, "Last week"), event("edge-end", week + 20 * MIN, "This week"),
    event("next-week", week + 20 * MIN, "This week"),
  ];
  await ch.insert("session_events", rows);
  await ch.insert("session_events", [{ ...twice, project: "New name", cwd: "/work/New name", ingested_at: at(now + 1000) }]);
  const times: [string, number[]][] = [
    ["one", [now - day - H, now - day + 2 * H]], ["moved", [now - day + H, now - day + 3 * H]],
    ["shuttle", [now - 3 * H + 5000, now - 3 * H + 15_000, now - 3 * H + 25_000]], ["twice", [now - 2 * D + 1000]],
    ["cwd-only", [now - H + 1000]], ["mixed", [now - H + 1000, now - H / 3]], ["no-folder", [now - H + 1000]], ["", [now - H]],
    ["later", [now - 5 * D - H]], ["never-seen", [now - H]], ["edge-start", [week + H, week - D]], ["edge-out", [week + H, week - D]],
    ["edge-end", [week - 10 * MIN, week + 30 * MIN]], ["next-week", [week - H, week + H]],
  ];
  await ch.insert("proxy_usage", times.flatMap(([id, list]) => list.map(ms => request(id, ms))));
  expect(await ready(ch)).toBe(1);
  await expectSame(ch, "as inserted");
  const answer = await spent(ch);
  expect(answer).toMatchObject({ Solo: 2, "New name": 1, Later: 1, "(no session id)": 1, "(other)": 2 });
  // A (moved), A B A (shuttle, within one minute), and A after "(other)" (mixed).
  expect(answer.A).toBe(4);
  expect(answer.B).toBe(2);

  await ch.insert("session_events", [event("one", now - day + 90 * MIN, "Late"), event("no-folder", now - 2 * H, "Late"),
    event("later", now - 5 * D - 2 * H, "Earlier")]);
  await expectSame(ch, "late rows");
  expect((await spent(ch)).Late).toBe(2);

  await ch.exec("SYSTEM START MERGES");
  await ch.exec("OPTIMIZE TABLE tokenlayer.session_events FINAL");
  await ch.exec("OPTIMIZE TABLE tokenlayer.session_folder_days FINAL");
  expect((await ch.exec("SELECT count() FROM tokenlayer.session_events WHERE session_id = 'twice'")).trim()).toBe("1");
  expect(await folders(ch, "twice")).toEqual(["New name", "Old name"]); // Known here for good; the events decide.
  expect(await ready(ch)).toBe(1); // The mark survives merges and the expiry they apply.
  await expectSame(ch, "merged");

  // Without its view the table falls behind. The page goes back to the full read, and forward again after a new fill.
  await ch.exec("DROP VIEW tokenlayer.mv_session_folder_days");
  await ch.insert("session_events", [event("cwd-only", now - 2 * MIN, "Unseen")]);
  await ch.insert("proxy_usage", [request("cwd-only", now - MIN)]);
  expect(await folders(ch, "cwd-only")).toEqual(["(other)"]); // One folder, as far as the table knows.
  expect(await ready(ch)).toBe(0);
  await expectSame(ch, "view dropped");
  expect((await spent(ch)).Unseen).toBe(1);
  expect(await applySessionFolders(ch)).toBe("filled");
  expect(await folders(ch, "cwd-only")).toEqual(["(other)", "Unseen"]);
  expect(await ready(ch)).toBe(1);
  await expectSame(ch, "filled again");
}, 60_000);

test("400 random sessions: the same rows as the full read, also once the oldest days have expired", async () => {
  const ch = await server(), now = Date.now();
  const prime = 2 ** 31 - 1; // Park-Miller, so a failure repeats.
  let seed = 20_161;
  const random = () => (seed = seed * 16_807 % prime) / prime;
  const pick = (n: number) => Math.floor(random() * n);
  const events: (ReturnType<typeof event> & { ingested_at?: string })[] = [];
  const requests: ReturnType<typeof request>[] = [];
  for (let s = 0; s < 400; s++) {
    // Five minutes clear of the 30 and 32 day edges, which move while the two reads run.
    const id = "s" + s, start = now - 32.9 * D + random() * 32.8 * D, length = random() < 0.2 ? 3 * D : 6 * H, moves = random() < 0.3;
    const clear = (ms: number) => ms < now - MIN && [30, 32].every(d => Math.abs(now - d * D - ms) > 5 * MIN);
    for (let i = 0; i < 12; i++) {
      const ms = Math.round(start + random() * length);
      if (!clear(ms)) continue;
      const e = event(id, ms, random() < 0.3 ? "" : "f" + (moves ? pick(3) : s % 20), random() < 0.1 ? { cwd: "/elsewhere" } : {});
      // Equal ingestion times leave argMax free to pick either folder. Keep both version orders.
      events.push({ ...e, ingested_at: at(now) });
      if (random() < 0.15) events.push({ ...e, project: random() < 0.5 ? e.project : "f" + pick(20), ingested_at: at(now + (pick(2) ? 1 : -1)) });
    }
    for (let i = 0; i < 4; i++) {
      const ms = Math.round(start - H + random() * (length + 2 * H));
      if (clear(ms)) requests.push(request(random() < 0.02 ? "" : id, ms));
    }
  }
  // Requests that outlive every event of their session: one folder, and two.
  events.push(event("gone-1", now - 31.9 * D, "Gone"), event("gone-2", now - 31.9 * D, "Gone"), event("gone-2", now - 31.8 * D, "Gone too"));
  requests.push(request("gone-1", now - 29.9 * D), request("gone-2", now - 29.9 * D));
  // The table's expiry drops whole parts in the background; here the days go when the test says so.
  await ch.exec("SYSTEM STOP MERGES tokenlayer.session_events");
  for (let i = 0; i < 6; i++) await ch.insert("session_events", events.filter((_, n) => n % 6 === i));
  await ch.insert("proxy_usage", requests);
  await expectSame(ch, "random rows");
  // What the TTL does to whole days, while the small table still knows their folders.
  const [{ gone }] = await ch.queryJSON<{ gone: string[] }>(`SELECT groupUniqArray(partition_id) AS gone FROM system.parts
    WHERE active AND database = 'tokenlayer' AND table = 'session_events' AND max_time < now() - INTERVAL 30 DAY`);
  expect(gone.length).toBeGreaterThan(0);
  const before = (await spent(ch))["(no folder recorded)"] ?? 0;
  for (const day of gone) await ch.exec(`ALTER TABLE tokenlayer.session_events DROP PARTITION ${day}`);
  await expectSame(ch, "expired days");
  expect((await spent(ch))["(no folder recorded)"] ?? 0).toBeGreaterThanOrEqual(before + 2); // The case is there.
  await ch.exec("SYSTEM START MERGES tokenlayer.session_events");
  await ch.exec("OPTIMIZE TABLE tokenlayer.session_events FINAL");
  await expectSame(ch, "expired days, merged");
}, 60_000);

test("the read goes through session_events at most once", async () => {
  const ch = await server(true), rows = 200_000;
  // 200 sessions over the last hour, one row in four without a folder; every 20th session changes folder.
  await ch.exec(`INSERT INTO tokenlayer.session_events (machine, path, generation, byte_offset, content_hash, ts, session_id, project, cwd, raw)
    SELECT 'm1', concat('/s/', toString(number % 200)), 'g', number, toString(number), now64(3) - toIntervalMillisecond(number * 18),
      concat('s', toString(number % 200)), if(number % 4 = 1, '', concat('p', toString(number % 200 % 7 + (number % 20 = 0 AND number > 100000)))), '', '{}'
    FROM numbers(${rows})`);
  const now = Date.now(), requests = Array.from({ length: 400 }, (_, i) => request("s" + i % 200, now - i * 8000));
  await ch.insert("proxy_usage", requests);
  for (const span of ["week", "30d"] as const) {
    await ch.exec(`${spendSpanSQL(span)}, log_comment='spend-${span}'`);
    await ch.exec("SYSTEM FLUSH LOGS");
    const [read] = await ch.queryJSON<{ read_rows: string }>(
      `SELECT read_rows FROM system.query_log WHERE type = 'QueryFinish' AND log_comment = 'spend-${span}'`);
    // The full read goes through them three times (600,000). Room for the requests and the small table, not for a second pass.
    expect(Number(read!.read_rows), span).toBeLessThan(rows * 1.1);
  }

  // Switched off, the read costs what the full read costs: only sessions that moved (10 of 200) are grouped event by event.
  // Event by event, all 200 would be 150,000 groups; the 10 are 7,500.
  await ch.exec("DROP VIEW tokenlayer.mv_session_folder_days");
  expect(await ready(ch)).toBe(0);
  for (const sql of [spendFullReadSQL("30d"), spendSpanSQL("30d")]) await ch.exec(`${sql}, max_rows_to_group_by=20000, group_by_overflow_mode='throw'`);
  await expectSame(ch, "switched off");
}, 60_000);

test("no row the shippers can send makes the view fail, and a retry after a failure still reaches the table", async () => {
  const ch = await server(), now = Date.now();
  const odd = ["1900-01-01 00:00:00.000", "1969-12-31 23:59:59.999", "1970-01-01 00:00:00.000", "2149-06-07 00:00:00.000", "2299-12-31 23:59:59.999"]
    .map((ts, i) => event("odd" + i, now, "Odd", { ts }));
  const long = "x".repeat(100_000);
  // Days past the expiry go at the next merge, whenever that runs. Here every row the view wrote is counted.
  await ch.exec("SYSTEM STOP MERGES tokenlayer.session_folder_days");
  await ch.insert("session_events", [...odd, event(long, now, long), event("quote'\\\n\0\u{1F600}", now, "quote'\\\n\0\u{1F600}"), event("", now, ""),
    // An Antigravity replay spans over 100 days; session_events has a partition for each.
    ...Array.from({ length: 150 }, (_, i) => event("wide", now - i * D, "Wide", { harness: "antigravity" }))]);
  expect((await ch.exec("SELECT count() FROM tokenlayer.session_folder_days WHERE session_id = 'wide'")).trim()).toBe("150");
  await expect(ch.insert("session_events", [{ ...event("x", now, "X"), ts: "not a time" }])).rejects.toThrow(); // Refused before the view, as ever.

  // The table's own part limit never refuses an insert that session_events would take.
  const limits = async (table: string) => (await ch.exec(`SELECT engine_full FROM system.tables WHERE database = 'tokenlayer' AND name = '${table}'`));
  expect(await limits("session_folder_days")).toMatch(/parts_to_delay_insert = 100000, parts_to_throw_insert = 100000/);
  expect(await limits("session_folder_days")).not.toContain("PARTITION BY");

  // The rows can be in session_events when the view's part fails (disk, a crash). The shipper sends the same batch with the
  // same token again: session_events counts the row once, the view must still get it, or a move would stay unknown.
  await ch.exec("ALTER TABLE tokenlayer.session_folder_days ADD CONSTRAINT broken CHECK session_id = ''");
  const batch = [event("retried", now, "Retried")];
  await expect(ch.insert("session_events", batch, "token")).rejects.toThrow("broken");
  expect((await ch.exec("SELECT count() FROM tokenlayer.session_events WHERE session_id = 'retried'")).trim()).toBe("1");
  await ch.exec("ALTER TABLE tokenlayer.session_folder_days DROP CONSTRAINT broken");
  await ch.insert("session_events", batch, "token");
  expect((await ch.exec("SELECT count() FROM tokenlayer.session_events FINAL WHERE session_id = 'retried'")).trim()).toBe("1");
  expect(await folders(ch, "retried")).toEqual(["Retried"]);
}, 60_000);

test("the first fill waits for inserts from before the view, runs once, and until then the page reads in full", async () => {
  // Keep the page's requests just before Monday in Jerusalem, even when the test runs later in the week.
  const ch = await server(true), now = await weekStart(ch);
  await ch.exec("DROP TABLE tokenlayer.mv_session_folder_days");
  await ch.exec("DROP TABLE tokenlayer.session_folder_days SYNC");
  await ch.insert("session_events", [event("old", now - 3 * H, "A"), event("old", now - 2 * H, "B"), event("still", now - 2 * H, "C")]);
  await ch.insert("proxy_usage", [request("old", now - 2.5 * H), request("old", now - H), request("still", now - H), request("slow", now - MIN)]);

  // A missing table is an error on the page's section, never a number.
  const hub = fakeHub() as any, path = `/nonexistent/${process.pid}`;
  const page = async () => (await (await createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "test", path, hub, ch })(
    new Request("https://dash.test/api/overview?spend=30d", { headers: { "Tailscale-User-Login": "owner" } }))).json()).spend;
  expect(Object.keys(await page())).toEqual(["error"]);

  // The view is new and an insert from before it still runs: it will not pass through the view. It ends when released below.
  const slow = await holdInsert(ch, [event("slow", now - 5 * MIN, "Slow"), event("slow", now - 4 * MIN, "Slow end")]);
  const ddl = readFileSync(new URL("../../schema/016_session_folder_days.sql", import.meta.url), "utf8").replace(/^--.*$/gm, "");
  for (const statement of ddl.split(";").map(s => s.trim()).filter(Boolean)) await ch.exec(statement);
  await expect(fillSessionFolders(ch, { waitMs: 100, pollMs: 20 })).rejects.toThrow("still run");
  expect(await ready(ch)).toBe(0);
  expect((await page()).total).toBeGreaterThan(0);
  // Only now add a Monday request. Compare both reads at the same instant even if the real week rolls over.
  await ch.insert("proxy_usage", [request("still", now + 1)]);
  await expectSame(ch, "not filled yet", now + MIN);
  const filling = fillSessionFolders(ch, { pollMs: 20 });
  expect(await Promise.race([filling, Bun.sleep(300).then(() => "still waiting")])).toBe("still waiting");
  await slow.release();
  expect(await filling).toBe("filled");
  expect(await folders(ch, "slow")).toEqual(["Slow", "Slow end"]);
  expect(await folders(ch, "old")).toEqual(["A", "B"]);
  await expectSame(ch, "filled", now + MIN);

  // Every later install finds the mark and reads no event.
  await ch.exec("SYSTEM FLUSH LOGS");
  const fills = async () => Number((await ch.exec(`SELECT count() FROM system.query_log WHERE type = 'QueryFinish'
    AND startsWith(query, 'INSERT INTO tokenlayer.session_folder_days SELECT')`)).trim());
  const first = await fills();
  expect(first).toBeGreaterThan(0);
  await applySchema(ch);
  expect(await applySessionFolders(ch)).toBe("already filled");
  await ch.exec("SYSTEM FLUSH LOGS");
  expect(await fills()).toBe(first);
}, 60_000);

test("the view keeps working through the monthly to daily swap, its copy and a back-out", async () => {
  const ch = await server(), now = Date.now();
  const ddl = readFileSync(new URL("../../schema/004_session_events.sql", import.meta.url), "utf8");
  const monthly = ddl.replace("PARTITION BY toYYYYMMDD(ts)", "PARTITION BY toYYYYMM(ts)").replace(/,\s*ttl_only_drop_parts = 1/, "");
  expect(monthly).not.toBe(ddl);
  // The live store today: a monthly session_events, with the view already on it.
  await ch.exec("DROP TABLE tokenlayer.session_events SYNC");
  await ch.exec(monthly);
  await ch.insert("session_events", [event("before", now - D, "A"), event("before", now - 2 * D, "A")]);
  await ch.insert("proxy_usage", [request("before", now - H), request("during", now - MIN), request("after", now - MIN)]);
  expect(await folders(ch, "before")).toEqual(["A"]);
  // Swap only, then a shipper's insert into the daily table, then the copy.
  const options = { floorBytes: 0, killMarginBytes: 0, shipperCheck: async () => [] };
  expect((await repartitionSessionEvents(ch, { ...options, maxParts: 0 })).state).toBe("partial");
  await ch.insert("session_events", [event("during", now - 2 * MIN, "B"), event("before", now - 2 * MIN, "B")]);
  expect(await folders(ch, "before")).toEqual(["A", "B"]);
  await expectSame(ch, "mid-swap");
  // Back out: the monthly table is live again, the days come back through the view.
  for (const sql of BACK_OUT_SQL) await ch.exec(sql);
  await ch.insert("session_events", [event("after", now - 2 * MIN, "C")]);
  expect(await folders(ch, "after")).toEqual(["C"]);
  for (const { day } of await ch.queryJSON<{ day: string }>(COPY_BACK_DAYS_SQL)) {
    const back = copyBackSQL(day);
    await ch.exec(back.insert);
    expect((await ch.exec(back.check)).trim()).toBe("0");
    await ch.exec(back.drop);
  }
  await ch.exec(`DROP TABLE ${BACKED_OUT} SYNC`);
  await expectSame(ch, "backed out");
  expect((await repartitionSessionEvents(ch, options)).state).toBe("done");
  await ch.insert("session_events", [event("after", now - MIN, "D")]);
  expect(await folders(ch, "after")).toEqual(["C", "D"]);
  expect(await ready(ch)).toBe(1); // The same view all along: no new fill.
  await expectSame(ch, "daily");
}, 60_000);

test("no fill while the monthly archive holds rows: a back-out would bring back folders the table never saw", async () => {
  const ch = await server(), now = Date.now();
  const ddl = readFileSync(new URL("../../schema/004_session_events.sql", import.meta.url), "utf8");
  await ch.exec("DROP TABLE tokenlayer.session_events SYNC");
  await ch.exec(ddl.replace("PARTITION BY toYYYYMMDD(ts)", "PARTITION BY toYYYYMM(ts)").replace(/,\s*ttl_only_drop_parts = 1/, ""));
  // A store from before 016: neither the table nor its view.
  await ch.exec("DROP VIEW tokenlayer.mv_session_folder_days");
  await ch.exec("DROP TABLE tokenlayer.session_folder_days SYNC");
  await ch.insert("session_events", [event("back", now - 2 * D, "A")]);
  await ch.insert("proxy_usage", [request("back", now - D), request("back", now - MIN), request("other", now - MIN)]);

  // The swap starts after the fill's first look: the fill reads the daily table only, so it must not count as complete.
  const swap = () => repartitionSessionEvents(ch, { floorBytes: 0, killMarginBytes: 0, shipperCheck: async () => [], maxParts: 0 });
  const racing: ClickHouse = Object.create(ch, { exec: { value: async (...args: Parameters<ClickHouse["exec"]>) => {
    if (args[0].startsWith("INSERT INTO tokenlayer.session_folder_days SELECT")) expect((await swap()).state).toBe("partial");
    return ch.exec(...args);
  } } });
  await expect(applySessionFolders(racing)).rejects.toThrow("session_events_monthly");
  expect(await ready(ch)).toBe(0);

  await ch.insert("session_events", [event("back", now - 2 * MIN, "B")]);
  await expect(applySessionFolders(ch)).rejects.toThrow("session_events_monthly");
  // A run that died between the exchange and the rename leaves the archive under its first name.
  await ch.exec("RENAME TABLE tokenlayer.session_events_monthly TO tokenlayer.session_events_daily_next");
  await expect(applySchema(ch)).rejects.toThrow("session_events_daily_next");
  await ch.exec("RENAME TABLE tokenlayer.session_events_daily_next TO tokenlayer.session_events_monthly");
  expect(await ready(ch)).toBe(0);

  for (const sql of BACK_OUT_SQL) await ch.exec(sql);
  await expectSame(ch, "backed out");
  expect(await applySessionFolders(ch)).toBe("filled");
  // The daily table's days pass through the view as they are copied back.
  for (const { day } of await ch.queryJSON<{ day: string }>(COPY_BACK_DAYS_SQL)) await ch.exec(copyBackSQL(day).insert);
  expect(await folders(ch, "back")).toEqual(["A", "B"]);
  await expectSame(ch, "backed out and filled");
  expect(await spent(ch)).toMatchObject({ A: 1, B: 1 });
}, 60_000);

test("the small table outlives the longest look-back, whatever the server's time zone", () => {
  const ddl = readFileSync(new URL("../../schema/016_session_folder_days.sql", import.meta.url), "utf8");
  const kept = Number(/TTL day \+ INTERVAL (\d+) DAY DELETE WHERE session_id != ''/.exec(ddl)?.[1]);
  // The window can start inside a day, and a Date expires at midnight in the server's zone.
  expect(kept).toBeGreaterThanOrEqual(30 + LIMITS.spendContextLookbackDays + 2);
  expect(spendSpanSQL("30d")).toContain(`INTERVAL ${30 + LIMITS.spendContextLookbackDays} DAY`);
});
