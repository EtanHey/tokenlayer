// The Spend page without a browser: its answer (src/spend/answer.ts) and the page's own reading of it (src/dashboard/spend.js).
// The page in Chrome is tested in tools-render.test.ts, the SQL on a real ClickHouse in tests/integration/spend-page.it.test.ts.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { addDays, mondayOf } from "../../src/dashboard/spend";
import { spendAnswer, type SpendPage } from "../../src/spend/answer";
import { israelDay, israelDayStartUtcMs } from "../../src/usage-daily/types";
import { CHANGES } from "./fixtures/agents";
import { history, LONG_NAME, SATURDAY, spendDashboard, usage, type Options } from "./fixtures/spend";

const MIN = 60_000, H = 60 * MIN, DAY = 24 * H, NOW = SATURDAY + 37 * MIN, TODAY = israelDay(NOW), MONDAY = mondayOf(TODAY), YEAR = +TODAY.slice(0, 4), M = 1e6;
const context: any = createContext({ Intl });
runInContext(readFileSync("src/dashboard/spend.js", "utf8"), context);
const TL = context.TLSpend;
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const again = { headers: { "X-Tokenlayer-Refresh": "1" } };
/** A dashboard whose own clock and store clock are one, and can be moved on. */
function dashboard(o: Options = {}, at = NOW) {
  const time = { now: at }, d = spendDashboard({ now: () => time.now, ...o });
  setSystemTime(new Date(at));
  return { ...d, later(ms: number) { time.now += ms; setSystemTime(new Date(time.now)); },
    async get(query = "", init?: RequestInit) { const r = await d.ask("/api/spend-page" + query, init); return { status: r.status, old: r.headers.get("X-Tokenlayer-Old") === "1", a: await r.json() as SpendPage }; } };
}
afterEach(() => { setSystemTime(); });
const week = (back: number, from = MONDAY) => addDays(from, -7 * back);

// ---------- the answer ----------
test("the same totals, projects, models and prices as /api/spend for every range", async () => {
  const d = dashboard();
  for (const [query, old] of [["", "week"], ["?span=week", "week"], ["?span=30d", "30d"], ["?span=90d", "90d"], ["?span=all", "all"], [`?week=${week(1)}`, "lastweek"]] as const) {
    const { a, status } = await d.get(query), b = await (await d.ask("/api/spend?span=" + old)).json() as any;
    expect([query, status, a.from, a.to, a.first_day]).toEqual([query, 200, b.from, b.to, b.first_day]);
    expect(a.total.tokens).toBeGreaterThan(1000 * M);
    expect(a.total).toEqual({ tokens: b.total.tokens, cost: b.total.cost, unpriced_tokens: b.total.unpriced_tokens });
    expect(a.rows.map(({ parts, costs, ...row }) => row)).toEqual(b.rows.map(({ project, tokens, cost, unpriced_tokens, agents, locations, families }: any) => ({ project, tokens, cost, unpriced_tokens, agents, locations, families })));
    expect(a.models).toEqual(b.models.map(({ key, family, tokens, cost, unpriced_tokens }: any) => ({ key, family, tokens, cost, unpriced_tokens })));
    expect(a.prices).toEqual(b.prices);
    // Its bars add up to its total, however wide they are.
    expect(a.periods.reduce((n, p) => n + p.tokens, 0)).toBe(b.total.tokens);
    if (old !== "30d") expect(a.periods.map((p) => [p.start, p.tokens])).toEqual(b.periods.map((p: any) => [p.start, p.tokens]));
  }
});

test("a chosen project's bars, agents, places, models and prices each add up to its row, and all projects together to the page", async () => {
  const d = dashboard(), sum = (o: object) => Object.values(o).reduce((n, x) => n + x, 0);
  for (const query of ["", "?span=30d", "?span=90d", "?span=all", `?week=${week(1)}`]) {
    const { a } = await d.get(query), page = plain(TL.usable(a)), before = JSON.stringify(page), bars = a.periods.map(() => 0);
    for (const row of page.rows) {
      const one = plain(TL.scope(page, { project: row.project })), total = (key: string) => one.periods.reduce((all: any, p: any) => { for (const [k, n] of Object.entries(p[key])) all[k] = (all[k] ?? 0) + Number(n); return all; }, {});
      expect([query, row.project, one.periods.reduce((n: number, p: any) => n + p.tokens, 0), one.total]).toEqual([query, row.project, row.tokens, { tokens: row.tokens, cost: row.cost, unpriced_tokens: row.unpriced_tokens }]);
      expect([total("agents"), total("locations")]).toEqual([row.agents, row.locations]);
      const families: Record<string, number> = {};
      for (const m of one.models) families[m.family] = (families[m.family] ?? 0) + m.tokens;
      expect([families, one.models.reduce((n: number, m: any) => n + m.tokens, 0)]).toEqual([row.families, row.tokens]);
      expect(Object.fromEntries(one.models.map((m: any) => [m.key, m.tokens]))).toEqual(total("models"));
      expect(Math.abs(one.models.reduce((n: number, m: any) => n + (m.cost ?? 0), 0) - (row.cost ?? 0))).toBeLessThan(0.05); // each is rounded to its cent
      expect(one.models.reduce((n: number, m: any) => n + m.unpriced_tokens, 0)).toBe(row.unpriced_tokens);
      for (const p of one.periods) expect([sum(p.agents), sum(p.locations), sum(p.models)]).toEqual([p.tokens, p.tokens, p.tokens]);
      one.periods.forEach((p: any, i: number) => { bars[i]! += p.tokens; });
      expect(one.rows).toEqual(page.rows);
    }
    expect(bars).toEqual(a.periods.map((p) => p.tokens));
    // Choosing and leaving changes nothing of the page's own answer.
    expect([JSON.stringify(page), TL.scope(page, { project: null }) !== undefined]).toEqual([before, true]);
  }
});

test("copies of one project, a name with a slash or a quote, and a project that is not in these days", async () => {
  const odd = `a/b "c" 'd' & <e>`, rows = [usage(MONDAY, "golems", "claude-code", "claude-opus-5-5", 100), usage(MONDAY, "golems.wt", "codex-cli", "gpt-6.1-sol", 20), usage(TODAY, "golems-slot2", "claude-code", "claude-opus-5-5", 3), usage(TODAY, odd, "claude-code", "", 7)];
  const a = plain(TL.usable((await dashboard({ rows }).get()).a)), one = (project: string) => plain(TL.scope(a, { project }));
  expect([one("golems").total.tokens, one("golems").periods.map((p: any) => p.tokens).filter(Boolean), one("golems").periods[0].agents]).toEqual([123, [120, 3], { claude: 100, codex: 20 }]);
  expect([one(odd).total, one(odd).models]).toEqual([{ tokens: 7, cost: null, unpriced_tokens: 7 }, [{ key: "", family: "other", tokens: 7, cost: null, unpriced_tokens: 7 }]]);
  expect([one("nowhere").total, TL.facts(one("nowhere"), false)].map(plain)).toMatchObject([{ tokens: 0, cost: null, unpriced_tokens: 0 }, { big: "", unit: "", none: true, cost: "" }]); // the chart says it
});

test("30 days are 30 calendar days in Israel, today included, one bar each; 90 are 90, by week", async () => {
  const d = dashboard(), month = (await d.get("?span=30d")).a, quarter = (await d.get("?span=90d")).a, all = (await d.get("?span=all")).a;
  expect([month.bucket, month.from, month.to]).toEqual(["day", addDays(TODAY, -29), TODAY]);
  expect(month.periods.map((p) => p.start)).toEqual(Array.from({ length: 30 }, (_, i) => addDays(TODAY, i - 29)));
  expect(month.periods.filter((p) => p.in_progress).map((p) => p.start)).toEqual([TODAY]);
  expect([quarter.bucket, quarter.from, quarter.to, quarter.periods[0]!.from]).toEqual(["week", addDays(TODAY, -89), TODAY, addDays(TODAY, -89)]);
  expect([all.bucket, all.from]).toEqual(["month", all.first_day!]);
});

for (const [name, change] of [["spring", CHANGES[0]], ["autumn", CHANGES[1]]] as const)
  test(`the week of the ${name} clock change has its seven days, and 30 days over it are 30`, async () => {
    const day = israelDay(change), monday = mondayOf(day), rows = Array.from({ length: 40 }, (_, i) => usage(addDays(monday, i - 5), "p", "claude-code", "claude-opus-5-5", 1000 + i));
    // At the first and the last minute of a day: neither says another one.
    for (const at of [israelDayStartUtcMs(addDays(monday, 8)), israelDayStartUtcMs(addDays(monday, 9)) - MIN]) {
      const d = dashboard({ rows }, at), closed = (await d.get("?week=" + monday)).a, month = (await d.get("?span=30d")).a;
      expect(closed.periods.map((p) => [p.start, p.tokens])).toEqual(Array.from({ length: 7 }, (_, i) => [addDays(monday, i), 1005 + i]));
      expect([month.periods.length, month.periods.at(-1)!.start, month.periods.at(-1)!.tokens]).toEqual([30, addDays(monday, 8), 1013]);
      expect((await d.get("?span=week")).a.from).toBe(addDays(monday, 7));
    }
  });

test("only what the page draws leaves the server: no counts of messages, no sessions, no client", async () => {
  const { a } = await dashboard().get();
  expect(Object.keys(a).sort()).toEqual(["at", "bucket", "first_day", "from", "hourly_days", "late", "models", "periods", "prices", "rows", "to", "total", "unchanged"]);
  expect(Object.keys(a.rows[0]!).sort()).toEqual(["agents", "cost", "costs", "families", "locations", "parts", "project", "tokens", "unpriced_tokens"]);
  expect(JSON.stringify(a)).not.toMatch(/messages|session|t3-stamped|codex-cli|machine/);
});

test("a question it does not know is refused before the store is asked", async () => {
  const d = dashboard();
  for (const query of ["?span=lastweek", "?span=48h", "?span=toString", "?span=week&span=all", `?span=week&week=${week(1)}`, "?week=", `?week=${MONDAY}`, `?week=${addDays(week(1), 1)}`, `?week=${week(-1)}`, `?week=${YEAR}-02-30`, `?week=${week(1500)}`, "?x=1"])
    expect([query, (await d.get(query)).status]).toEqual([query, 400]);
  expect(d.state.asked).toEqual([]);
  expect((await d.ask("/api/spend-page", {}, "nobody")).status).toBe(403);
});

test("day clicks share a read, retry missing hours promptly and refresh on request", async () => {
  const d = dashboard(), query = "?day=" + week(1), reads = () => d.state.asked.splice(0).length;
  await Promise.all([d.get(query), d.get(query)]);
  expect(reads()).toBe(3);
  await d.get(query);
  expect(reads()).toBe(0);
  d.later(20_000);
  await d.get(query);
  expect(reads()).toBe(3);
  await d.get(query, again);
  expect(reads()).toBe(3);
});

test("days with hours expire at midnight, after twenty seconds today or on the closed-day schedule", async () => {
  const d = dashboard({}, israelDayStartUtcMs(addDays(TODAY, 1)) - 25_000);
  const answer = spendAnswer({ async queryJSON<T>(sql: string) {
    const rows = await d.queryJSON<T>(sql);
    if (sql.includes("usage_hourly")) {
      const day = sql.match(/toDate\('([^']+)'\)/)![1];
      return [...rows, { period: "available:" + day } as T];
    }
    return rows;
  } });
  const reads = async (day: string) => {
    expect((await answer.day(day)).answer.bucket).toBe("hour");
    return d.state.asked.splice(0).length;
  };
  expect(await reads(TODAY)).toBe(3);
  d.later(20_000);
  expect(await reads(TODAY)).toBe(3);
  d.later(5000);
  expect(await reads(TODAY)).toBe(3);
  d.later(9 * MIN);
  expect(await reads(TODAY)).toBe(0);
  d.later(MIN);
  expect(await reads(TODAY)).toBe(3);
});

/** A project's bars from its parts, and its tokens by agent, place and model. */
function partsOf(row: SpendPage["rows"][number], bars: number) {
  const tall = Array<number>(bars).fill(0), agents: Record<string, number> = {}, locations: Record<string, number> = {}, models: Record<string, number> = {};
  for (const p of row.parts) for (const [i, n] of p.bars) {
    tall[i]! += n;
    for (const [all, k] of [[agents, p.agent], [locations, p.location], [models, p.model]] as const) all[k] = (all[k] ?? 0) + n;
  }
  return { tall, agents, locations, models };
}
for (const [name, day, count] of [["an ordinary day", addDays(TODAY, -3), 24], ["the day the clocks go forward", israelDay(CHANGES[0]), 23], ["the day they go back", israelDay(CHANGES[1]), 25]] as const)
  test(`${name} by hour: a project's hours add up to its row, and in each hour all projects to the bar`, async () => {
    const midnight = israelDayStartUtcMs(day), wall = new Intl.DateTimeFormat("en", { timeZone: "Asia/Jerusalem", hourCycle: "h23", hour: "2-digit" });
    const labels = Array.from({ length: (israelDayStartUtcMs(addDays(day, 1)) - midnight) / H }, (_, i) => Number(wall.format(midnight + i * H)));
    expect(labels).toHaveLength(count);
    const d = dashboard({ rows: history(day, 3, 1) }, israelDayStartUtcMs(addDays(day, 2)) + 9 * H);
    /** The same tokens as the day's, in hours: more the later it is, the rest in the last one, and each project absent in one hour. */
    const split = (r: Record<string, unknown>, nth: number) => labels.map((hour, i) => {
      const part = (k: string) => { const n = Number(r[k]), each = (at: number) => at === nth % 20 ? 0 : Math.floor(n * (at + 1) / 1000); return i < labels.length - 1 ? each(i) : n - labels.slice(0, -1).reduce((m, _, at) => m + each(at), 0); };
      return { ...r, period: "hour:" + hour, input: part("input"), output: part("output"), cache_read: part("cache_read"), cache_write: part("cache_write") };
    });
    const store = (hours: boolean) => spendAnswer({ async queryJSON<T>(sql: string) {
      const rows = await d.queryJSON<T>(sql);
      if (!sql.includes("usage_hourly") || !hours) return rows;
      const of = [...new Set((rows as { project: string }[]).map((r) => r.project))];
      return [...rows, { period: "available:" + day } as T, ...rows.flatMap((r) => split(r as Record<string, unknown>, of.indexOf((r as { project: string }).project)) as T[])];
    } });
    const { answer: a } = await store(true).day(day), { answer: whole } = await store(false).day(day), sums = Array<number>(24).fill(0);
    expect([a.bucket, a.periods.length, whole.bucket, whole.periods.length, a.rows.length > 8]).toEqual(["hour", 24, "day", 1, true]);
    for (const row of a.rows) {
      const { tall, ...split } = partsOf(row, 24);
      expect([row.project, tall.reduce((n, x) => n + x, 0), split.agents, split.locations]).toEqual([row.project, row.tokens, row.agents, row.locations]);
      expect(tall.filter(Boolean).length).toBeGreaterThan(20);
      tall.forEach((n, i) => { sums[i]! += n; });
    }
    expect(sums).toEqual(a.periods.map((p) => p.tokens));
    if (count === 23) expect([sums[2], sums[3]! > 0]).toEqual([0, true]);
    if (count === 25) expect(sums[1]).toBeGreaterThan(sums[2]!); // the hour that comes twice
    // The same projects, prices and parts without hours: one bar, and that bar is the row.
    for (const row of whole.rows) expect([row.project, partsOf(row, 1).tall]).toEqual([row.project, [row.tokens]]);
    const flat = (x: SpendPage) => x.rows.map(({ parts, ...row }) => ({ ...row, parts: parts.map((p) => [p.agent, p.location, p.model, p.bars.reduce((n, [, m]) => n + m, 0)]) }));
    expect([flat(a), a.total, a.models]).toEqual([flat(whole), whole.total, whole.models]);
  });

test("a closed week is read once and kept, and read again while late rows may still reach it", async () => {
  // Monday 09:00: last week ended nine hours ago.
  const at = israelDayStartUtcMs(addDays(MONDAY, 7)) + 9 * H, last = MONDAY, rows = [usage(addDays(last, 2), "p", "claude-code", "claude-opus-5-5", 1000)];
  const d = dashboard({ rows }, at), reads = () => d.state.asked.splice(0).length, total = async (q = "?week=" + last, init?: RequestInit) => (await d.get(q, init)).a.total.tokens;
  expect([await total(), reads()]).toEqual([1000, 3]);
  rows.push(usage(addDays(last, 6), "p", "claude-code", "claude-opus-5-5", 500)); // a Mac woke up and sent its Sunday
  d.later(9 * MIN);
  expect([await total(), reads()]).toEqual([1000, 0]);
  d.later(MIN);
  expect([await total(), reads()]).toEqual([1500, 3]);
  // Three days after its end nothing is on its way: once a day is enough. A Refresh always reads it.
  d.later(3 * DAY);
  expect([await total(), reads()]).toEqual([1500, 3]);
  rows.push(usage(last, "p", "claude-code", "claude-opus-5-5", 7));
  d.later(23 * H);
  expect([await total(), reads()]).toEqual([1500, 0]);
  expect([await total("?week=" + last, again), reads()]).toEqual([1507, 3]);
});

test("ranges are shared for twenty seconds, and a Refresh does not take a read that began before it", async () => {
  let gate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  const rows = [usage(TODAY, "p", "claude-code", "claude-opus-5-5", 1)], d = dashboard({ rows, before: () => gate?.promise });
  await Promise.all([d.get(), d.get(), d.get("?span=week")]);
  expect(d.state.asked.splice(0)).toHaveLength(3);
  await d.get();
  expect(d.state.asked).toEqual([]);
  d.later(21_000);
  gate = Promise.withResolvers<void>();
  const minute = d.get(), refresh = d.get("", again), twice = d.get("", again);
  await Bun.sleep(1);
  expect(d.state.asked).toHaveLength(1); // one after the other: the Refresh waits
  gate.resolve(); gate = null;
  await minute;
  rows[0]!.cache_read = 2;
  expect([(await refresh).a.total.tokens, (await twice).a.total.tokens]).toEqual([2, 2]);
  expect(d.state.asked).toHaveLength(6); // both Refreshes in one read
  // What came last is what stays.
  expect((await d.get()).a.total.tokens).toBe(2);
});

for (const [name, part] of [["the days", "HAVING"], ["the clock", "AS first_day"], ["the Macs' status words", "ship_heartbeat"]] as const)
  test(`a read that fails at ${name} never replaces a good answer, and says so`, async () => {
    let down = false;
    const d = dashboard({ before: (sql) => { if (down && sql.includes(part)) throw Error("Store unavailable (test)"); } }), good = (await d.get()).a, last = (await d.get("?week=" + week(1))).a;
    down = true;
    d.later(MIN);
    for (const init of [undefined, again]) expect(await d.get("", init)).toEqual({ status: 200, old: true, a: good });
    expect(await d.get("?week=" + week(1))).toMatchObject({ status: 200, old: false }); // still good for itself
    expect(await d.get("?week=" + week(1), again)).toEqual({ status: 200, old: true, a: last });
    // Nothing was ever read of this one: no numbers, and no 200.
    const none = await d.get("?span=all");
    expect([none.status, none.a as unknown]).toEqual([503, { error: "Spend source unavailable" }]);
    down = false;
    const now = await d.get();
    expect([now.old, now.a.at]).toEqual([false, NOW + MIN]);
  });

test("a Refresh that failed is remembered: the settled week stays marked as old until a read works", async () => {
  let down = false;
  const d = dashboard({ before: () => { if (down) throw Error("Store unavailable (test)"); } }), q = "?week=" + week(2), good = await d.get(q);
  down = true;
  expect(await d.get(q, again)).toEqual({ ...good, old: true });
  d.later(MIN);
  expect(await d.get(q)).toEqual({ ...good, old: true }); // the page's own next question
  down = false;
  d.later(MIN);
  expect(await d.get(q)).toMatchObject({ old: false, a: { at: NOW + 2 * MIN } });
  d.state.asked.length = 0;
  expect([(await d.get(q)).old, d.state.asked]).toEqual([false, []]); // and is kept again
});

test("a range that ends today ends its life at midnight in Israel", async () => {
  let down = false;
  const before = () => { if (down) throw Error("Store unavailable (test)"); }, tomorrow = addDays(TODAY, 1), late = israelDayStartUtcMs(tomorrow) - 5000; // from Saturday to Sunday: one week
  for (const q of ["?span=week", "?span=30d", "?span=90d", "?span=all"]) {
    const d = dashboard({ before }, late);
    expect([q, (await d.get(q)).a.to]).toEqual([q, TODAY]);
    d.later(10_000);
    down = true;
    expect([q, await d.get(q)]).toMatchObject([q, { old: true, a: { to: TODAY } }]);
    down = false;
    expect([q, await d.get(q)]).toMatchObject([q, { old: false, a: { to: tomorrow } }]);
  }
});

for (const refresh of [false, true])
  test(`a read over midnight is done again, one read at a time${refresh ? ", also with a Refresh waiting behind it" : ""}`, async () => {
    // The store has said that today is Saturday; the first read then waits for its days until it is Sunday.
    const held = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>(), tomorrow = addDays(TODAY, 1);
    let first = true, open = 0, most = 0;
    const d = dashboard({ before: async (sql) => {
      if (!sql.includes("HAVING")) return;
      most = Math.max(most, ++open);
      if (first) { first = false; reached.resolve(); await held.promise; } else await Bun.sleep(1);
      open--;
    } }, israelDayStartUtcMs(tomorrow) - 5000), reads = () => d.state.asked.filter((sql) => sql.includes("AS first_day")).length;
    const asked = [d.get("?span=30d")];
    await reached.promise;
    if (refresh) asked.push(d.get("?span=30d", again));
    await Bun.sleep(1);
    expect(reads()).toBe(1);
    d.later(10_000);
    held.resolve();
    const got = await Promise.all(asked);
    expect(got.map((x) => [x.old, x.a.to])).toEqual(got.map(() => [false, tomorrow]));
    expect([reads(), most]).toEqual([2, 1]);
    expect([await d.get("?span=30d"), reads()]).toEqual([got.at(-1)!, 2]); // the newest is the one kept
  });

test("a store whose clock is still before midnight: its answer is marked as old, after two reads and no third", async () => {
  const tomorrow = addDays(TODAY, 1), d = dashboard({ now: () => Date.now() - 20_000 }, israelDayStartUtcMs(tomorrow) + 5000);
  expect(await d.get("?span=30d")).toMatchObject({ status: 200, old: true, a: { to: TODAY } });
  expect(d.state.asked.filter((sql) => sql.includes("AS first_day"))).toHaveLength(2);
  d.later(20_000);
  expect(await d.get("?span=30d")).toMatchObject({ old: false, a: { to: tomorrow } });
});

test("one failing range holds back no other", async () => {
  const d = dashboard({ before: (sql) => { if (sql.includes("toStartOfMonth")) throw Error("Timeout exceeded"); } });
  const [all, now, month] = await Promise.all([d.get("?span=all"), d.get(), d.get("?span=30d")]);
  expect([all.status, now.status, month.status]).toEqual([503, 200, 200]);
});

test("a Mac that is silent is named where its numbers may be missing, and only there", async () => {
  const quiet = NOW - 26 * H, d = dashboard({ heard: { m1: quiet, m4: NOW - 5000 } });
  expect((await d.get()).a.late).toEqual([{ mac: "m1", heard: quiet }]);
  expect((await d.get("?span=all")).a.late).toEqual([{ mac: "m1", heard: quiet }]);
  expect((await d.get("?week=" + week(1))).a.late).toEqual([]); // that week was over before
  // Silent since the Friday of last week: that week lacks its end.
  const friday = israelDayStartUtcMs(addDays(week(1), 4)), e = dashboard({ heard: { m1: friday, m4: null } });
  expect((await e.get("?week=" + week(1))).a.late).toEqual([{ mac: "m1", heard: friday }, { mac: "m4", heard: null }]);
  expect((await e.get("?week=" + week(2))).a.late).toEqual([{ mac: "m4", heard: null }]); // no word kept for 30 days
  expect((await e.get("?week=" + week(6))).a.late).toEqual([]);
  expect((await dashboard({ heard: { m1: NOW - 19 * MIN, m4: NOW - 5000 } }).get()).a.late).toEqual([]); // the totals are made every 15 minutes
});

test("a day still running, days to come, and days before the first record are three things", async () => {
  const now = SATURDAY - 3 * DAY, d = dashboard({ scene: "young" }, now), today = israelDay(now), monday = mondayOf(today); // a Wednesday, records from Monday
  const { a } = await d.get();
  expect(a.periods.map((p) => [p.in_progress, p.future])).toEqual([[false, false], [false, false], [true, false], ...Array(4).fill([false, true])]);
  const before = (await d.get("?week=" + addDays(monday, -7))).a;
  expect(before as unknown).toMatchObject({ first_day: monday, total: { tokens: 0, cost: null, unpriced_tokens: 0 }, rows: [] });
  expect(before.periods.every((p) => p.before_records)).toBe(true);
  expect((await dashboard({ scene: "none" }).get()).a).toMatchObject({ first_day: null, unchanged: null, rows: [] });
  expect((await dashboard({ scene: "still" }).get()).a.unchanged).toBe(NOW - 9 * H);
  expect((await dashboard({ scene: "still" }).get("?week=" + week(1))).a.unchanged).toBeNull(); // a closed week does not change
});

test("the page is Spend's own, without overview.js; the live hub's old address leads to Claude routing", async () => {
  const d = dashboard(), html = async (path: string, login?: string) => (await d.ask(path, {}, login)).text(), scripts = (h: string) => [...h.matchAll(/src="(\/[a-z-]+\.js)/g)].map((m) => m[1]);
  const now = await html("/spend");
  expect(scripts(now)).toEqual(["/shell.js", "/months.js", "/spend.js"]);
  expect(now).not.toContain("source=hub");
  expect(now).toMatch(/<a href="\/spend" title="Spend by project" aria-current="page">/);
  for (const [old, uses] of [["", "week"], ["&span=lastweek", "lastweek"], ["&span=30d", "30d"], ["&span=all", "30d"], ["&spend=lastweek", "lastweek"], ["&span=%0d%0aX:1", "30d"]]) {
    const r = await d.ask("/spend?source=hub" + old);
    expect([r.status, r.headers.get("Location")]).toEqual([302, `/routing?uses=${uses}#who`]);
  }
  expect((await d.ask("/spend?source=hub", {}, "stranger")).status).toBe(403);
  expect((await d.ask("/spend?source=apps")).status).toBe(200);
  // What a login's copies are called: one name each, the same after a restart, and none of the login in it.
  const name = (h: string) => /<meta name="copies" content="([0-9a-f]+)">/.exec(h)?.[1];
  expect(name(now)).toMatch(/^[0-9a-f]{16}$/);
  expect(name(await html("/spend", "other"))).not.toBe(name(now));
  expect(name(await (await spendDashboard().ask("/spend")).text())).toBe(name(now));
  expect([name(await html("/routing")), name(await html("/")), name(await (await spendDashboard({ identityKey: null }).ask("/spend")).text())]).toEqual([undefined, undefined, undefined]);
});

// ---------- the page's reading ----------
test("the page takes a whole answer and its own copy of it, and no part of a broken one", async () => {
  const { a } = await dashboard().get(), copy = plain(TL.usable(a));
  expect(a.hourly_days).toEqual([]);
  expect(copy).toEqual({ ...plain(a), models: a.models.map((m) => ({ ...m, family: m.key ? m.family : "other" })) }); // no model id: with the unknown models
  expect(plain(TL.usable(copy))).toEqual(copy);
  const { hourly_days, ...older } = copy; // kept in the browser by the page before this one
  expect(plain(TL.usable(older))).toEqual(copy);
  const broken: [string, (x: any) => void][] = [["no time", (x) => delete x.at], ["a day that is none", (x) => { x.from = `${YEAR}-02-30`; }], ["tokens as words", (x) => { x.total.tokens = "12"; }],
    ["less than none", (x) => { x.rows[0].tokens = -1; }], ["no bars", (x) => { x.periods = []; }], ["bars out of order", (x) => x.periods.reverse()], ["no models", (x) => delete x.models],
    ["a price page that is no web page", (x) => { x.prices[0].url = "javascript:alert(1)"; }], ["a Mac it does not know", (x) => { x.late = [{ mac: "x", heard: null }]; }], ["a project without a name", (x) => { x.rows[0].project = null; }],
    ["a bar without its agents", (x) => { x.periods[0].agents = {}; }], ["a bar with too few places", (x) => { x.periods[0].locations.terminal -= 1000; }], ["a bar with a model too many", (x) => { x.periods[0].models.more = 5; }],
    ["a project without its parts", (x) => { x.rows[0].families = {}; }], ["a project of an older answer", (x) => { delete x.rows[0].parts; }], ["a part that lost a bar", (x) => { x.rows[0].parts[0].bars.pop(); }],
    ["a part on a bar that is not there", (x) => { x.rows[0].parts[0].bars[0][0] = 99; }], ["a part of another agent", (x) => { x.rows[0].parts[0].agent = "antigravity"; }], ["a project without its prices", (x) => { x.rows[0].costs = []; }],
    ["a model without a price whose tokens the row counts as priced", (x) => { x.rows[0].costs[0][1] = null; }],
    ["one token of two", (x) => { Object.assign(x.periods[0], { tokens: 2, agents: { claude: 1 }, locations: { t3: 2 }, models: { a: 2 } }); }],
    ["one token of no agent", (x) => { Object.assign(x.periods[0], { tokens: 1, agents: {}, locations: { t3: 1 }, models: { a: 1 } }); }]];
  for (const [what, brk] of broken) { const x = plain(a); brk(x); expect([what, TL.usable(x)]).toEqual([what, null]); }
  for (const x of [null, 1, "", [], { error: "Spend source unavailable" }]) expect(TL.usable(x)).toBeNull();
  // Parts it has no name for are unknown ones, never a class of the answer's choosing.
  const odd = plain(a);
  Object.assign(odd.rows[0], { tokens: 13, agents: { claude: 5, '" onload=': 7, grok: 1 }, locations: { moon: 13 }, families: { opus: 13 }, costs: [["claude-opus-5-5", 1]],
    parts: [["claude", 5], ['" onload=', 7], ["grok", 1]].map(([agent, n]) => ({ agent, location: "moon", model: "claude-opus-5-5", bars: [[0, n]] })) });
  Object.assign(odd.periods[0], { tokens: 7, agents: { claude: 7 }, locations: { t3: 7 }, models: JSON.parse('{"__proto__": 3, "constructor": 4}') });
  const read = plain(TL.usable(odd));
  expect([read.rows[0].agents, read.rows[0].locations]).toEqual([{ claude: 5, other: 8 }, { unknown: 13 }]);
  expect(Object.entries(read.periods[0].models)).toEqual([["__proto__", 3], ["constructor", 4]]);
});

for (const [name, day, skipped] of [["an ordinary day", addDays(TODAY, -3), null], ["the 23 hours of spring", israelDay(CHANGES[0]), 2], ["the 25 hours of autumn", israelDay(CHANGES[1]), null]] as const)
  test(`${name} on the page: 24 bars that add up to the day's bar in its range and to the list, and with a project chosen to its row`, async () => {
    const d = dashboard({ rows: history(addDays(day, 2), 12, 1), hours: () => true }, israelDayStartUtcMs(addDays(day, 2)) + 9 * H), add = (list: any[]) => list.reduce((n: number, x: any) => n + x.tokens, 0);
    const range = plain(TL.usable((await d.get("?span=30d")).a)), a = plain(TL.usable((await d.get("?day=" + day)).a)), bar = range.periods.find((p: any) => p.start === day);
    expect([range.hourly_days.includes(day), a.bucket, a.periods.length, bar.tokens > 100 * M]).toEqual([true, "hour", 24, true]);
    expect([add(a.periods), a.total.tokens, add(a.rows)]).toEqual([bar.tokens, bar.tokens, bar.tokens]);
    expect(a.periods.flatMap((p: any, hour: number) => p.tokens ? [] : [hour])).toEqual(skipped === null ? [] : [skipped]);
    for (const row of a.rows) {
      const one = plain(TL.scope(a, { project: row.project })), there = plain(TL.scope(range, { project: row.project })).periods.find((p: any) => p.start === day);
      expect([row.project, add(one.periods), one.total.tokens, add(one.models), one.periods.length]).toEqual([row.project, row.tokens, there.tokens, row.tokens, 24]);
    }
  });

test("a day by hour is taken whole or not at all, and one without hours is its one bar", async () => {
  const d = dashboard({ hours: (day) => day !== week(1) }), day = addDays(TODAY, -2), { a } = await d.get("?day=" + day), one = plain(TL.usable((await d.get("?day=" + week(1))).a));
  expect(plain(TL.usable(a))).toMatchObject({ bucket: "hour", from: day, to: day });
  expect([one.bucket, one.periods.length, one.periods[0].tokens]).toEqual(["day", 1, one.total.tokens]);
  const broken: [string, (x: any) => void][] = [["23 bars", (x) => x.periods.pop()], ["an hour of another day", (x) => { x.periods[3].start = TODAY + "T03:00"; }], ["an hour that is none", (x) => { x.periods[3].start = day + "T3:00"; }],
    ["two hours the wrong way round", (x) => { [x.periods[3], x.periods[4]] = [x.periods[4], x.periods[3]]; }], ["hours over two days", (x) => { x.to = TODAY; }], ["hours that call themselves days", (x) => { x.bucket = "day"; }],
    ["a project's hour that its bar does not have", (x) => { const p = x.rows[0].parts.find((y: any) => y.bars.length > 1); p.bars[0][1] -= 1; p.bars[1][1] += 1; }], ["a total of another day", (x) => { x.total.tokens += 1; }], ["a day with hours that is no day", (x) => { x.hourly_days = ["x"]; }]];
  for (const [what, brk] of broken) { const x = plain(a); brk(x); expect([what, TL.usable(x)]).toEqual([what, null]); }
});

test("a day still running has all its 24 hours, also those to come: one of them missing is no answer", async () => {
  const { a } = await dashboard({ hours: () => true }).get("?day=" + TODAY), x = plain(a);
  expect([x.periods[23].future, x.periods[23].tokens, TL.usable(x) !== null]).toEqual([true, 0, true]);
  x.periods.pop(); // nothing else is wrong: every sum and every place of a part still holds
  expect(TL.usable(x)).toBeNull();
});

test("an answer is a day's only when it is all of that very day", async () => {
  const day = week(1), d = dashboard({ hours: (x) => x !== day }), bare = plain(TL.usable((await d.get("?day=" + day)).a)), hourly = plain(TL.usable((await d.get("?day=" + addDays(day, 1))).a));
  expect([TL.ofDay(bare, day), TL.ofDay(hourly, addDays(day, 1)), TL.ofDay(bare, addDays(day, 1)), TL.ofDay(hourly, day)]).toEqual([true, true, false, false]);
  const wrong = (o: object, bar: object = {}) => TL.ofDay({ ...bare, ...o, periods: [{ ...bare.periods[0], ...bar }] }, day);
  expect([wrong({}), wrong({}, { start: addDays(day, 1) }), wrong({}, { tokens: 1 }), wrong({ to: addDays(day, 1) }), wrong({ bucket: "week" })]).toEqual([true, false, false, false, false]);
  expect(TL.ofDay({ ...bare, periods: [...bare.periods, bare.periods[0]] }, day)).toBe(false);
});

test("the words of an hour and of a day, and how long a day's answer is good for, before and after its midnight", () => {
  const hour = (h: string, o: object = {}) => TL.said({ start: `${TODAY}T${h}:00`, in_progress: false, ...o }, "hour", false);
  expect([hour("00"), hour("09"), hour("23"), hour("17", { in_progress: true })]).toEqual(["00:00 to 01:00", "09:00 to 10:00", "23:00 to 24:00", "17:00 to now"]);
  expect([TL.date(`${YEAR}-12-31`, `${YEAR + 1}-01-02`), TL.date(`${YEAR - 1}-06-03`, `${YEAR}-12-27`)]).toEqual([expect.stringMatching(/^\w{3} 31 Dec$/), expect.stringMatching(new RegExp(`^\\w{3} 3 Jun ${YEAR - 1}$`))]);
  const midnight = israelDayStartUtcMs(addDays(TODAY, 1)), open = { at: midnight - 5000, to: TODAY, bucket: "hour" }, over = { ...open, at: midnight + 5000 };
  const stale = (a: object, now: number, failed = false) => TL.stale(a, null, failed, now, TODAY), good = (a: object, now: number, o: object = {}) => TL.goodFor({ a, ...o }, null, now, TODAY);
  // Read before its midnight, a day lacks its end: old at once, and asked for at once.
  expect([stale(open, midnight - 1), stale(open, midnight), good(open, midnight - 1), good(open, midnight), good(open, midnight, { failed: true })]).toEqual([false, true, 55_000, 0, 55_000]);
  // Read after it, it is a closed day like those of a closed week.
  expect([stale(over, midnight + DAY), stale(over, midnight + DAY, true), good(over, midnight + 3 * DAY - 1), good(over, midnight + 3 * DAY)]).toEqual([false, true, 10 * MIN, DAY]);
  expect(good({ ...over, bucket: "day" }, midnight + H)).toBe(55_000); // its hours may still come
});

test("numbers: short, never rounded to nothing, and a plus where a price is not whole", () => {
  expect([0, 7, 999, 1000, 45_400, 999_499, 999_500, 9_940_000, 9_960_000, 999.4 * M, 999.5 * M, 30_120 * M, 99_600 * M].map(TL.tok)).toEqual(
    ["0", "7", "999", "1 K", "45 K", "999 K", "1.0 M", "9.9 M", "10 M", "999 M", "1.0 B", "30.1 B", "100 B"]);
  expect([TL.usd(9727.4, 0), TL.usd(9727.4, 1), TL.usd(0.004, 0), TL.usd(0, 0), TL.usd(null, 5)]).toEqual(["$9,727", "$9,727+", "<$1", "<$1", "no price"]);
  expect([[1, 1000], [10, 1000], [505, 1000], [999, 1000], [1000, 1000]].map(([n, all]) => TL.share(n, all))).toEqual(["<1%", "1%", "51%", ">99%", "100%"]);
  expect([1, 7, 101, 1500 * M + 1].map(TL.nice)).toEqual([1, 8, 120, 1500 * M]);
});

test("words: titles, days, doubt, and what is not known is never a 0", async () => {
  const say = (span: string, w: string | null, now: string, a?: unknown) => TL.title(span, w, a, now);
  expect([say("week", null, TODAY), say("week", week(1), TODAY), say("week", `${YEAR}-11-30`, `${YEAR}-12-31`), say("week", `${YEAR}-12-28`, `${YEAR + 1}-01-20`), say("week", `${YEAR}-12-07`, `${YEAR + 1}-01-20`), say("30d", null, TODAY),
    say("all", null, `${YEAR}-12-27`, { first_day: `${YEAR}-06-03` }), say("all", null, `${YEAR + 1}-01-02`, { first_day: `${YEAR}-06-03` })]).toEqual(
    ["This week", "Last week", "30 Nov to 6 Dec", "28 Dec to 3 Jan", `7 to 13 Dec ${YEAR}`, "Last 30 days", "Since 3 Jun", `Since 3 Jun ${YEAR}`]);
  expect(say("week", `${YEAR}-08-31`, `${YEAR}-12-31`)).toBe("31 Aug to 6 Sep"); // three letters, like every month
  const none = { tokens: 0, cost: null, unpriced_tokens: 0 }, facts = (a: object | null, failed = false) => plain(TL.facts(a, failed));
  const known = { first_day: `${YEAR}-06-03`, to: `${YEAR}-12-27`, late: [], periods: [{ uncovered: [] }], total: none };
  expect(facts(null)).toMatchObject({ big: "", none: true });
  expect(facts(null, true)).toMatchObject({ big: "No reading", none: true });
  expect(facts(known)).toMatchObject({ big: "0", unit: "tokens" });
  expect(facts({ ...known, late: [{ mac: "m1", heard: 1 }] })).toMatchObject({ big: "None recorded", none: true });
  expect(facts({ ...known, periods: [{ uncovered: ["codex"] }] })).toMatchObject({ big: "None recorded", none: true });
  expect(facts({ ...known, to: `${YEAR}-06-01` })).toMatchObject({ big: "No record", note: `The first one is of 3 Jun ${YEAR}` });
  expect(facts({ ...known, first_day: null })).toMatchObject({ big: "No record", note: "" }); // which is enough
  expect(facts({ ...known, total: { tokens: 5e9, cost: null, unpriced_tokens: 5e9 } })).toMatchObject({ big: "5.0 B", cost: "No price yet" });
  expect(facts({ ...known, total: { tokens: 5e9, cost: 1200, unpriced_tokens: 5 } })).toMatchObject({ cost: "$1,200+ at API prices" });
  const doubt = (late: unknown[], unchanged: number | null = null) => TL.doubt({ late, unchanged }, NOW);
  expect(doubt([])).toBe("");
  expect(doubt([{ mac: "m4", heard: NOW - H }])).toBe("No word from the M4 since 16:37");
  expect(doubt([{ mac: "m1", heard: NOW - 26 * H }, { mac: "m4", heard: null }])).toBe("No word from the M1 since Fri 15:37, or from the M4 in the last 30 days");
  expect(doubt([], NOW - 9 * H)).toBe("No change to these numbers since 08:37");
  const bar = (o: object) => TL.without({ tokens: 0, ...o });
  expect([bar({ future: true }), bar({ before_records: true }), bar({ unread: true }), bar({}), bar({ tokens: 1 })]).toEqual(["Still to come", "Before the first record", "Not read", "No tokens recorded", ""]);
});

test("numbers of yesterday are never shown as today's, and a closed week is asked for when the server reads it again", () => {
  const midnight = israelDayStartUtcMs(addDays(TODAY, 1)), a = { at: midnight - 5000, to: TODAY };
  expect([TL.stale(a, null, false, midnight - 1), TL.stale(a, null, false, midnight + 5000)]).toEqual([false, true]);
  expect([TL.stale(a, null, true, midnight - 1), TL.stale(a, week(1), false, midnight + DAY), TL.stale(a, week(1), true, midnight), TL.stale(null, null, false, midnight)]).toEqual([true, false, true, false]);
  expect([TL.goodFor({ a }, null, midnight - 1), TL.goodFor({ a }, null, midnight + 5000)]).toEqual([55_000, 0]);
  // Settled three days after the week's end, which is midnight in Israel: winter and summer.
  for (const monday of [week(1), mondayOf(israelDay(CHANGES[0])), mondayOf(israelDay(CHANGES[1]))]) {
    const settled = israelDayStartUtcMs(addDays(monday, 7)) + 3 * DAY;
    expect([monday, TL.goodFor({ a }, monday, settled - 1), TL.goodFor({ a }, monday, settled), TL.goodFor({ a, failed: true }, monday, settled)]).toEqual([monday, 10 * MIN, DAY, 55_000]);
  }
});

test("small projects wait behind a button: those with a hundredth of the total stand, at least 8, at most 25; tokens without a project stand below them", () => {
  const rows = (tokens: number[], names: string[] = []) => ({ rows: [...tokens.map((n, i) => ({ project: "p" + i, tokens: n })), ...names.map((project) => ({ project, tokens: 3 }))].sort((x, y) => y.tokens - x.tokens), total: { tokens: tokens.reduce((s, n) => s + n, 3 * names.length) } });
  const shown = (tokens: number[]) => TL.arrange(rows(tokens), false).rows.length;
  expect([shown([5]), shown(Array(8).fill(1)), shown([1000, ...Array(20).fill(1)]), shown(Array(20).fill(5)), shown(Array(60).fill(5))]).toEqual([1, 8, 8, 20, 25]);
  const names = ["(other)", "(no folder recorded)", "(no session id)"], few = rows([1000, ...Array(20).fill(1)], names);
  for (const all of [false, true]) {
    const { rows: on, rest } = TL.arrange(few, all);
    expect([on.length, on.slice(-3).map((r: any) => r.project), on[0].tokens, rest.length, rest.some((r: any) => names.includes(r.project))]).toEqual([all ? 24 : 11, names, 1000, 13, false]);
  }
  // A small project that was chosen stays in the list, in its place, and is not counted among those held back.
  const kept = TL.arrange(few, false, "p15");
  expect([kept.rows.map((r: any) => r.project).slice(7), kept.rest.length, kept.rest.some((r: any) => r.project === "p15")]).toEqual([["p7", "p15", ...names], 12, false]);
  expect(TL.arrange(few, false, "p2").rows).toHaveLength(11);
  expect(history(TODAY, 1).some((r) => r.project === LONG_NAME)).toBe(true);
});
