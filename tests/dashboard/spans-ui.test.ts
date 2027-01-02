// Routing and server buckets across clock changes, and Spend history from the producer.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { AGENT_SPANS, TOKEN_SPANS, spanBuckets } from "../../src/dashboard/overview";

const rt: any = createContext({ Intl, Date, Math, Number, String, Array, Set, Map, JSON, Object, isNaN, URLSearchParams });
runInContext(readFileSync("src/dashboard/route.js", "utf8"), rt);
const RT = rt.TLRoute;
const H = 3_600_000, D = 24 * H, MIN = 60_000;
const now = Math.floor(Date.now() / H) * H;
const hm = (t: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(t);

test("the page's bars match the server's buckets for every span, across both clock changes", () => {
  const offset = (t: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", timeZoneName: "shortOffset" })
    .formatToParts(t).find(p => p.type === "timeZoneName")!.value;
  const changes: number[] = [];
  for (let k = 1; k < 400; k++) if (offset(now - k * D) !== offset(now - (k - 1) * D)) changes.push(now - (k - 1) * D);
  for (const at of [Date.now(), now, now - 1, ...changes.flatMap(c => [c + 2 * D + 17 * MIN, c + 13 * H])])
    for (const [span, spec] of Object.entries(TOKEN_SPANS))
      expect(RT.grid(span, at).slice(0, -1)).toEqual(spanBuckets(spec, at));
});

test("six-hour bars before the first record are distinct from known zero use", () => {
  const starts = spanBuckets(TOKEN_SPANS["7d"], now);
  const v = RT.bars({ bars: { "7d": { starts, first: starts[2]! + H, by: {} } }, accounts: [], failed: [] }, "7d", now, false);
  expect(v.gap.slice(0, 4)).toEqual(["none", "none", "", ""]);
});

test("the range ends at now for an open bar and at the next boundary for a closed one", () => {
  const t = RT.grid("7d", now);
  expect(RT.range({ t }, "7d", 5)).toEndWith(hm(t[5]) + " to " + hm(t[6]));
  expect(RT.range({ t }, "7d", 27)).toEndWith(hm(t[27]) + " to now");
  expect(RT.range({ t: RT.grid("30d", now) }, "30d", 29)).toEndWith(" so far");
});

// R-265 nits 1 and 2: on a clock-change day a 6-hour bar is 5 or 7 hours and a day 23 or 25, so a fixed step drifts.
const clockChanges = (() => {
  const offset = (t: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", timeZoneName: "shortOffset" })
    .formatToParts(t).find(p => p.type === "timeZoneName")!.value;
  const out: number[] = [];
  for (let k = 1; k < 400; k++) if (offset(now - k * D) !== offset(now - (k - 1) * D)) out.push(now - (k - 1) * D);
  return out;
})();
test("Agents bars and Routing bar ends follow the Israel clock across both clock changes", () => {
  expect(clockChanges.length).toBeGreaterThan(0);
  for (const c of clockChanges) {
    const bars = spanBuckets(AGENT_SPANS["30d"], c + 10 * D); // 120 six-hour bars, one clock change inside
    expect(bars).toHaveLength(120);
    const local = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", hourCycle: "h23" });
    bars.forEach((b, i) => expect(Number(local.format(b))).toBe((Number(local.format(bars[0]!)) + i * 6) % 24));
    for (const span of ["7d", "30d"] as const) {
      const at = c + 2 * D, grid = RT.grid(span, at);
      expect(grid.slice(1)).toEqual(spanBuckets(TOKEN_SPANS[span], grid.at(-1)));
    }
  }
});
import { spendAll, spendDays, spendRowsSQL, SPEND_BUCKET, addDays as spendAddDays, type SpendQueryRow } from "../../src/dashboard/spend";
import { spendApps } from "./fixtures/spend-apps";
const spendToday = new Date().toISOString().slice(0, 10);
const spendFix = spendApps(spendToday, Date.now());
const spendView = (span: "week" | "lastweek" | "30d" | "90d" | "all") => {
  const { from, to } = spendDays(span, spendToday, spendAddDays(spendToday, -200));
  return JSON.parse(JSON.stringify(spendAll(spendFix(spendRowsSQL(from, to, SPEND_BUCKET[span])) as SpendQueryRow[], spendFix("usage_daily first_day")![0] as any, span)));
};

test("Spend periods retain the leading agent and location and all tokens", () => {
  for (const span of ["all", "90d", "30d", "week"] as const) {
    const s = spendView(span);
    expect(s.periods.reduce((sum: number, p: any) => sum + p.tokens, 0)).toBe(s.total.tokens);
    expect(s.periods.filter((p: any) => p.in_progress)).toHaveLength(1);
    if (span === "week") expect(s.periods.find((p: any) => p.in_progress).start).toBe(spendToday);
    if (span === "all") {
      expect(s.periods.at(-1).in_progress).toBe(true);
      expect(s.periods.slice(1, -1).some((p: any) => p.clipped || p.in_progress)).toBe(false);
    }
    for (const p of s.periods) for (const split of [p.agents, p.locations])
      expect(Object.values<number>(split).reduce((sum, n) => sum + n, 0)).toBe(p.tokens);
  }
  const { periods, rows } = spendView("all");
  const lead = (counts: Record<string, number>) => Object.entries(counts).sort((a, b) => b[1] - a[1])[0]![0];
  expect([lead(periods[0].agents), lead(periods.at(-1).agents)]).toEqual(["codex", "claude"]);
  expect([lead(periods[0].locations), lead(periods.at(-1).locations)]).toEqual(["terminal", "t3"]);
  expect(rows.filter((r: any) => r.cost !== null && r.unpriced_tokens >= r.tokens / 100).map((r: any) => r.project)).toEqual(["orchestrator"]);
  expect(rows.map((r: any) => r.project)).toEqual(expect.arrayContaining(["(other)", "(no folder recorded)"]));
});

// DB1 repair (R1-1, R1-2): coverage comes from the producer's own records start (`first_day`) and today, never from where
// the first tokens happen to fall. A Thursday stands in for today so every case exists whatever day the suite runs.
import { mondayOf as spendMonday } from "../../src/dashboard/spend";
const newHistory = (span: "week" | "lastweek" | "30d" | "90d" | "all", today: string, firstBack: number) => {
  const fix = spendApps(today, Date.now(), firstBack);
  const { from, to } = spendDays(span, today, spendAddDays(today, -firstBack));
  return JSON.parse(JSON.stringify(spendAll(fix(spendRowsSQL(from, to, SPEND_BUCKET[span])) as SpendQueryRow[], fix("usage_daily first_day")![0] as any, span)));
};
const thursday = spendAddDays(spendMonday(spendToday), 3);

test("DB1 Spend coverage: days before the records start and days still to come are their own states, not zero use", () => {
  const week = newHistory("week", thursday, 1); // records from Wednesday
  expect(week.periods.map((p: any) => [p.before_records, p.future])).toEqual([[true, false], [true, false], [false, false], [false, false],
    [false, true], [false, true], [false, true]]);
  // 30 days: the week the records start inside is clipped from that day; the weeks wholly before it have no records.
  const { periods } = newHistory("30d", thursday, 1);
  expect(periods.at(-1)).toMatchObject({ clipped: true, in_progress: true, from: spendAddDays(thursday, -1) });
  expect(periods.slice(0, -1).every((p: any) => p.before_records && !p.clipped)).toBe(true);
});

test("Spend marks a month as both clipped and in progress", () => {
  // The real producer: All on a history that starts the day before today, so this month is cut at its start and still filling.
  // (Records from the 1st start no month late, so a Thursday on the 1st or 2nd moves two days on.)
  const today = Number(thursday.slice(8)) > 2 ? thursday : spendAddDays(thursday, 2);
  const { periods } = newHistory("all", today, 1);
  expect(periods.at(-1)).toMatchObject({ clipped: true, in_progress: true, from: spendAddDays(today, -1) });
});
