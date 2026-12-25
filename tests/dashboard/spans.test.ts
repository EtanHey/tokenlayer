// Dashboard v3 B: each time view's span picker. A span changes the SQL window and bucket; the default span of every view
// is what it was; an unknown span is refused by the API (the pages fall back to the default before asking).
// All times are relative to now or to fixed instants, so the date audit and a clock years ahead both hold.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fakeHub, state } from "../fable/fixtures";
import { createHandler, metricsSQL } from "../../src/dashboard/server";
import { AGENT_SPANS, TOKEN_SPANS, agents, agentsBoth, agentsHourlySQL, agentsSpanSQL, spanBuckets, spend, spendSQL,
  spendSpanSQL } from "../../src/dashboard/overview";

const H = 3_600_000, D = 24 * H;
const istParts = (t: number) => Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(t).map(p => [p.type, p.value]));

describe("span buckets", () => {
  const now = Date.now();
  test("48 h: 48 hourly buckets ending in the current hour", () => {
    const b = spanBuckets(TOKEN_SPANS["48h"], now);
    expect(b).toHaveLength(48);
    expect(b.at(-1)).toBe(Math.floor(now / H) * H);
    expect(b[1]! - b[0]!).toBe(H);
  });
  test("7 d: 28 six-hour buckets on Israel 00/06/12/18, the last holding now", () => {
    const b = spanBuckets(TOKEN_SPANS["7d"], now);
    expect(b).toHaveLength(28);
    for (const t of b) expect([0, 6, 12, 18]).toContain(Number(istParts(t).hour));
    expect(b.at(-1)!).toBeLessThanOrEqual(now);
    expect(now - b.at(-1)!).toBeLessThan(6 * H);
  });
  test("30 d: 30 Israel midnights, the last one today's", () => {
    const b = spanBuckets(TOKEN_SPANS["30d"], now);
    expect(b).toHaveLength(30);
    for (const t of b) expect(istParts(t).hour + ":" + istParts(t).minute).toBe("00:00");
    expect(now - b.at(-1)!).toBeLessThan(D);
  });
  test("daily and six-hour buckets stay on Israel's clock across the autumn and spring clock changes", () => {
    // The clock changes in the last 400 days, found from Asia/Jerusalem's offset (relative to now, for the date audit).
    const offset = (t: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", timeZoneName: "shortOffset" })
      .formatToParts(t).find(p => p.type === "timeZoneName")!.value;
    const changes: number[] = [];
    for (let k = 1; k < 400; k++) if (offset(now - k * D) !== offset(now - (k - 1) * D)) changes.push(now - (k - 1) * D);
    expect(changes.length).toBeGreaterThanOrEqual(2);
    for (const anchor of changes.map(t => t + 10 * D)) {
      const six = spanBuckets(TOKEN_SPANS["7d"], anchor - 8 * D); // a week that holds the change
      for (const t of six) expect([0, 6, 12, 18]).toContain(Number(istParts(t).hour));
      expect(six.slice(1).every((t, i) => t > six[i]!)).toBe(true);
      const b = spanBuckets(TOKEN_SPANS["30d"], anchor);
      for (const t of b) expect(istParts(t).hour + ":" + istParts(t).minute).toBe("00:00");
      expect(new Set(b).size).toBe(30);
    }
  });
  test("agents: 7 d hourly (today's chart) and 30 d six-hourly", () => {
    expect(spanBuckets(AGENT_SPANS["7d"], now)).toHaveLength(168);
    expect(spanBuckets(AGENT_SPANS["30d"], now)).toHaveLength(120);
  });
});

describe("a span changes the SQL window and bucket", () => {
  test("tokens per hour: 48 h hourly is the old query's window; 7 d six-hourly; 30 d daily in Israel time", () => {
    const h48 = metricsSQL("48h"), d7 = metricsSQL("7d"), d30 = metricsSQL("30d");
    expect(h48).toContain("toStartOfHour(ts) AS hour");
    expect(h48).toContain("ts >= toStartOfHour(now64(3)) - INTERVAL 47 HOUR");
    expect(d7).toContain("toTimeZone(toStartOfInterval(ts, INTERVAL 6 HOUR, 'Asia/Jerusalem'), 'UTC') AS hour");
    expect(d7).toContain("ts >= toStartOfInterval(now64(3), INTERVAL 6 HOUR, 'Asia/Jerusalem') - INTERVAL 162 HOUR");
    expect(d30).toContain("toTimeZone(toStartOfDay(ts, 'Asia/Jerusalem'), 'UTC') AS hour");
    expect(d30).toContain("ts >= toDateTime64(toDate(now64(3), 'Asia/Jerusalem') - 29, 3, 'Asia/Jerusalem')");
    for (const sql of [h48, d7, d30]) expect(sql).toMatch(/SETTINGS max_execution_time=\d+$/);
  });
  test("agents: 7 d stays hourly over 168 h; 30 d is six-hourly; both add a once-per-conversation total", () => {
    expect(agentsHourlySQL).toBe(agentsSpanSQL("7d"));
    expect(agentsSpanSQL("7d")).toContain("toUnixTimestamp(toStartOfHour(ts)) AS hour");
    expect(agentsSpanSQL("7d")).toContain("ts >= toStartOfHour(now64(3)) - INTERVAL 167 HOUR");
    expect(agentsSpanSQL("30d")).toContain("toUnixTimestamp(toStartOfInterval(ts, INTERVAL 6 HOUR, 'Asia/Jerusalem')) AS hour");
    expect(agentsSpanSQL("30d")).toContain("- INTERVAL 714 HOUR");
    for (const sql of [agentsSpanSQL("7d"), agentsSpanSQL("30d")]) {
      expect(sql).toContain("GROUPING SETS ((machine, hour), (hour))");
      expect(sql).toMatch(/SETTINGS max_execution_time=\d+$/);
    }
  });
  test("spend: this week is the default query; last week and 30 days move the request window and folder context", () => {
    expect(spendSpanSQL("week")).toBe(spendSQL);
    const last = spendSpanSQL("lastweek"), d30 = spendSpanSQL("30d");
    const week = "toDateTime64(toStartOfWeek(now64(3), 1, 'Asia/Jerusalem'), 3, 'Asia/Jerusalem')";
    const prior = "toDateTime64(toStartOfWeek(now64(3), 1, 'Asia/Jerusalem') - 7, 3, 'Asia/Jerusalem')";
    expect(spendSQL).toContain(`WHERE ts >= ${week} - INTERVAL 2 DAY AND ts <= now64(3)`);
    expect(last).toContain(`WHERE ts >= ${prior} AND ts < ${week}`);
    expect(last).toContain(`ts >= ${prior} - INTERVAL 2 DAY`);
    expect(d30).toContain("WHERE ts >= now64(3) - INTERVAL 30 DAY AND ts <= now64(3)");
    expect(d30).toContain("ts >= now64(3) - INTERVAL 32 DAY");
    for (const sql of [last, d30]) expect(sql).toMatch(/SETTINGS max_execution_time=\d+$/);
  });
});

describe("agents per Mac over a span, and both Macs", () => {
  const now = Date.now();
  const hour = (hAgo: number) => (Math.floor(now / H) - hAgo) * 3600;
  test("30 d: 120 six-hour bars, rows snapped to their bar", () => {
    const sixAgo = spanBuckets(AGENT_SPANS["30d"], now).at(-2)! / 1000;
    const [m1] = agents({ now, span: "30d", current: [], beats: [],
      hourly: [{ machine: "m1", hour: sixAgo, agents: "7" }, { machine: "m1", hour: sixAgo - 40 * 86400, agents: "9" }] });
    expect(m1!.hours).toHaveLength(120);
    expect(m1!.bucket_hours).toBe(6);
    expect(m1!.hours.at(-2)).toBe(7);
    expect(m1!.peak).toBe(7); // the 40-day-old row is outside the span
  });
  test("Both Macs takes the total rows (machine ''), which count a conversation once", () => {
    const current = [{ machine: "m1", running_now: "2", last_hour: "3", last_event: now },
      { machine: "m4", running_now: "1", last_hour: "2", last_event: now },
      { machine: "", running_now: "2", last_hour: "4", last_event: now }]; // one conversation on both Macs
    const hourly = [{ machine: "m1", hour: hour(1), agents: "2" }, { machine: "m4", hour: hour(1), agents: "1" },
      { machine: "", hour: hour(1), agents: "2" }];
    const beats = [{ machine: "m1", last_beat: now, result: "ok", error_class: "" }];
    const macs = agents({ now, current, beats, hourly });
    const both = agentsBoth({ now, current, hourly, macs });
    expect([both.running_now, both.last_hour, both.hours.at(-2)]).toEqual([2, 4, 2]);
    expect(both.hours).toHaveLength(168);
    expect(both.stale).toBe(true); // the M4 has no status beat, so the total may be low too
    expect(both.words).toBe(macs[1]!.words);
  });
});

describe("spend over a span", () => {
  const now = Date.now();
  const row = { project: "p", requests: 1, tokens: 10, fable_tokens: 0, newest: now - 9 * D };
  test("last week is closed: an old newest request is not a stopped feed", () => {
    expect(spend([row], now, "lastweek")).toMatchObject({ span: "lastweek", stale: false, window: "previous ISO week (Asia/Jerusalem)" });
    expect(spend([row], now, "30d")).toMatchObject({ span: "30d", stale: true, window: "last 30 days" });
    expect(spend([row], now)).toMatchObject({ span: "week", window: "current ISO week (Asia/Jerusalem)" });
    expect(spend([], now, "lastweek").words).toBe("No requests recorded last week");
  });
});

describe("API", () => {
  const dir = mkdtempSync(tmpdir() + "/dash-spans-");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(dir + "/state.json", JSON.stringify(state()));
  function handler(queries: string[]) {
    return createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "s", hub: fakeHub() as any,
      path: dir + "/state.json", events: dir + "/events.jsonl", t3Threads: () => null,
      ch: { queryJSON: async (sql: string) => { queries.push(sql); return sql.includes("AS now") ? [{ now: Date.now() }] as any : []; } } });
  }
  const get = (h: ReturnType<typeof handler>, path: string) =>
    h(new Request("https://dash.test" + path, { headers: { "Tailscale-User-Login": "owner" } }));

  test("metrics: each span its own query and buckets; 30 d answers daily buckets; unknown is a 400", async () => {
    const queries: string[] = [], h = handler(queries);
    const body = await (await get(h, "/api/metrics?window=30d")).json();
    expect(queries.some(q => q.includes("toStartOfDay(ts, 'Asia/Jerusalem')"))).toBe(true);
    expect(body.span).toEqual({ id: "30d", bucket_hours: 24, bars: 30 });
    expect((await (await get(h, "/api/metrics?window=7d")).json()).span).toEqual({ id: "7d", bucket_hours: 6, bars: 28 });
    const def = await (await get(h, "/api/metrics")).json();
    expect(def.span).toEqual({ id: "48h", bucket_hours: 1, bars: 48 });
    expect((await get(h, "/api/metrics?window=90d")).status).toBe(400);
    // The freshness read also says where the hub's records begin, in the same one query.
    expect(queries.filter(q => q.includes("max(ts) AS last_at"))[0]).toContain("min(ts) AS first_at");
  });
  test("overview: the agents and spend spans reach the SQL and the response; each span is its own cache key", async () => {
    const queries: string[] = [], h = handler(queries);
    const body = await (await get(h, "/api/overview?window=3h&agents=30d&spend=lastweek")).json();
    expect(body.agents.span).toBe("30d");
    expect(body.agents.macs[0].hours).toHaveLength(120);
    expect(body.agents.both.name).toBe("Both Macs");
    expect(body.spend.span).toBe("lastweek");
    expect(queries).toContain(agentsSpanSQL("30d"));
    expect(queries).toContain(spendSpanSQL("lastweek"));
    const count = queries.length;
    await get(h, "/api/overview?window=3h&agents=30d&spend=lastweek");
    expect(queries.length).toBe(count); // cached
    await get(h, "/api/overview?window=3h");
    expect(queries).toContain(agentsSpanSQL("7d"));
    expect(queries).toContain(spendSQL);
    // The same number of queries per request as the default overview. The hour-of-week history is read in full once
    // (every 15 minutes); later overviews read only the rows ingested since.
    expect(queries.length - count).toBe(count);
    expect(queries.filter(q => q.includes("lagInFrame(state)"))).toHaveLength(1);
    expect(queries.filter(q => q.includes("ingested_at >= fromUnixTimestamp64Milli"))).toHaveLength(1);
    for (const bad of ["agents=90d", "spend=year", "agents=7d' OR 1=1"])
      expect((await get(h, "/api/overview?window=3h&" + bad)).status).toBe(400);
  });
});
