// Spend across every app (src/dashboard/spend.ts, prices.ts): span → Israel days, the app and family splits add up to
// each row, cost per token type at list price, and unpriced models counted without a cost. Dates are relative to today.
import { expect, test } from "bun:test";
import { addDays, appOf, bucketStarts, familyOf, mondayOf, spendAll, spendDays, spendRowsSQL, SPEND_ALL_SPANS,
  type SpendQueryRow } from "../../src/dashboard/spend";
import { costOf, priceFor, PRICES } from "../../src/dashboard/prices";
import { spendApps } from "./fixtures/spend-apps";

const today = new Date().toISOString().slice(0, 10);
const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
const days = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;

test("each span covers its own Israel days, for every weekday", () => {
  for (let i = 0; i < 7; i++) {
    const t = addDays(today, -i), first = addDays(t, -400);
    const week = spendDays("week", t, first), last = spendDays("lastweek", t, first);
    expect(weekday(week.from)).toBe(1); // Monday
    expect(week.to).toBe(t);
    expect(days(week.from, week.to)).toBe(((weekday(t) + 6) % 7) + 1);
    expect([weekday(last.from), days(last.from, last.to), addDays(last.to, 1)]).toEqual([1, 7, week.from]);
    expect(spendDays("30d", t, first)).toEqual({ from: addDays(t, -29), to: t });
    expect(spendDays("90d", t, first)).toEqual({ from: addDays(t, -89), to: t });
    expect(spendDays("all", t, first)).toEqual({ from: first, to: t });
  }
  // No history yet: All is just today, never an empty or reversed range.
  expect(spendDays("all", today, null)).toEqual({ from: today, to: today });
  expect(mondayOf(mondayOf(today))).toBe(mondayOf(today));
});

test("the time strip has one bar per day, week or month, the last holding today", () => {
  const month = bucketStarts(addDays(today, -200), today, "month");
  expect(month.every(d => d.endsWith("-01"))).toBe(true);
  expect(month.at(-1)).toBe(today.slice(0, 8) + "01");
  expect(month.length).toBeGreaterThanOrEqual(7);
  const week = bucketStarts(addDays(today, -89), today, "week");
  expect(week.every(d => weekday(d) === 1)).toBe(true);
  expect(week.at(-1)).toBe(mondayOf(today));
  expect(bucketStarts(mondayOf(today), today, "day")).toHaveLength(days(mondayOf(today), today));
});

test("the rows query reads usage_daily with FINAL and refuses a malformed day", () => {
  const sql = spendRowsSQL(addDays(today, -6), today, "day");
  expect(sql).toMatch(/FROM tokenlayer\.usage_daily FINAL\b/);
  expect(() => spendRowsSQL("x' OR 1=1 --", today, "day")).toThrow();
});

const fixture = spendApps(today, Date.now());
const view = (span: typeof SPEND_ALL_SPANS[number]) => {
  const { from, to } = spendDays(span, today, addDays(today, -200));
  const bucket = span === "all" ? "month" : span === "30d" || span === "90d" ? "week" : "day";
  return spendAll(fixture(spendRowsSQL(from, to, bucket)) as SpendQueryRow[], fixture("usage_daily first_day")![0] as any, span);
};

test("the app and family splits add up to every project's total, and the projects to the span's total", () => {
  for (const span of SPEND_ALL_SPANS) {
    const s = view(span);
    expect(s.rows.length).toBeGreaterThan(10);
    for (const r of s.rows) {
      const sum = (split: object) => Object.values(split).reduce((n: number, v) => n + Number(v), 0);
      expect(sum(r.apps)).toBe(r.tokens);
      expect(sum(r.families)).toBe(r.tokens);
    }
    const total = s.rows.reduce((n, r) => n + r.tokens, 0);
    expect(total).toBe(s.total.tokens);
    expect(s.apps.reduce((n, a) => n + a.tokens, 0)).toBe(total);
    expect(s.families.reduce((n, f) => n + f.tokens, 0)).toBe(total);
    expect(s.periods.reduce((n, p) => n + p.tokens, 0)).toBe(total);
    // Cost adds up too (to the cent: each figure is rounded once).
    expect(Math.abs(s.apps.reduce((n, a) => n + (a.cost ?? 0), 0) - s.total.cost!)).toBeLessThan(0.01 * s.apps.length);
  }
  // This week's strip has a bar for every day to Sunday; the ones still to come are empty.
  const week = view("week");
  expect(week.periods.map(p => p.start)).toEqual(Array.from({ length: 7 }, (_, i) => addDays(mondayOf(today), i)));
  expect(week.periods.filter(p => p.start > today).every(p => p.tokens === 0)).toBe(true);
  // All: the strip shows the move from Claude Code to T3 Code.
  const all = view("all");
  expect(all.periods[0]!.apps["t3-code"] ?? 0).toBe(0);
  expect(all.periods.at(-1)!.apps["t3-code"]).toBeGreaterThan(all.periods.at(-1)!.apps["claude-code"] ?? 0);
});

test("cost per token type at list price; reasoning is inside output and never priced twice", () => {
  const opus = priceFor("claude-opus-5-5")!;
  const M = 1e6;
  expect(costOf({ input: M, output: 0, cacheRead: 0, cacheWrite: 0 }, opus)).toBe(4);
  expect(costOf({ input: 0, output: M, cacheRead: 0, cacheWrite: 0 }, opus)).toBe(20);
  expect(costOf({ input: 0, output: 0, cacheRead: M, cacheWrite: 0 }, opus)).toBeCloseTo(0.2, 10);
  expect(costOf({ input: 0, output: 0, cacheRead: 0, cacheWrite: M }, opus)).toBe(5);
  // No separate write price listed: written tokens bill as input.
  expect(costOf({ input: 0, output: 0, cacheRead: 0, cacheWrite: M }, priceFor("gpt-5.5")!)).toBe(5);
  expect(costOf({ input: 2 * M, output: M, cacheRead: 10 * M, cacheWrite: 0 }, priceFor("gpt-6.1-sol")!)).toBeCloseTo(4 + 10 + 1, 10);
  const row = (reasoning: number): SpendQueryRow => ({ period: today, project: "tokenlayer", client: "claude-code", model: "claude-opus-5-5",
    input: M, output: M, cache_read: M, cache_write: M, reasoning, messages: 3 });
  const meta = { today, now: Date.now(), first_day: today, updated: Date.now() };
  const [a, b] = [spendAll([row(0)], meta, "week"), spendAll([row(M)], meta, "week")];
  expect(a.total.cost).toBe(29.2);
  expect([b.total.cost, b.total.tokens, b.total.reasoning]).toEqual([29.2, 4 * M, M]);
});

test("model ids match exactly (a Claude date suffix aside), and every price names its source and date checked", () => {
  expect(priceFor("claude-opus-5-20990101")).toEqual(priceFor("claude-opus-5")); // a dated Claude id takes its base price
  expect(priceFor("claude-opus-5")!.input).toBe(5); // never claude-opus-5-5's price
  expect(priceFor("claude-opus-5-5")!.input).toBe(4);
  for (const unknown of ["", "auto", "gpt-reserve", "gpt-5.3-codex-spark", "codex-auto-review", "gpt-daybreak-blue-latest", "gpt-6.1-sol-mini"])
    expect(priceFor(unknown)).toBeNull();
  for (const p of PRICES) {
    expect(p.source).toMatch(/^https:\/\/(platform\.claude\.com|developers\.openai\.com)\//);
    expect(p.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(p.output).toBeGreaterThan(p.input);
    expect(p.cacheRead).toBeLessThan(p.input);
  }
});

test("an unpriced model keeps its tokens, has no cost, and is named in the unpriced list", () => {
  const meta = { today, now: Date.now(), first_day: today, updated: Date.now() };
  const r = (project: string, client: string, model: string, n: number): SpendQueryRow =>
    ({ period: today, project, client, model, input: n, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, messages: 1 });
  const s = spendAll([r("golems", "agy", "", 300), r("tokenlayer", "codex-cli", "gpt-reserve", 200),
    r("tokenlayer", "codex-cli", "gpt-6.1-sol", 1e6), r("brainlayer", "mystery-client", "claude-opus-5-5", 1e6)], meta, "week");
  const golems = s.rows.find(x => x.project === "golems")!, tokenlayer = s.rows.find(x => x.project === "tokenlayer")!;
  expect([golems.tokens, golems.cost, golems.unpriced_tokens] as unknown[]).toEqual([300, null, 300]);
  expect([tokenlayer.tokens, tokenlayer.cost, tokenlayer.unpriced_tokens] as unknown[]).toEqual([1e6 + 200, 2, 200]);
  expect(s.total.unpriced_tokens).toBe(500);
  expect(s.unpriced).toEqual([{ model: "(no model recorded)", tokens: 300 }, { model: "gpt-reserve", tokens: 200 }]);
  expect(s.apps.find(a => a.key === "agy")!.cost).toBeNull();
  // A client label the page doesn't know counts as Other, never guessed into an app.
  expect(appOf("mystery-client")).toBe("other");
  expect(s.apps.find(a => a.key === "other")!.tokens).toBe(1e6);
  expect([familyOf("gpt-6.1-sol"), familyOf("codex-auto-review"), familyOf("claude-3-5-haiku-latest"), familyOf("")])
    .toEqual(["gpt", "gpt", "haiku", "other"]);
});

test("the history says when it last changed, and calls out a rollup that stopped", () => {
  const now = Date.now();
  const fresh = spendAll([], { today, now, first_day: today, updated: now - 20 * 60_000 }, "week");
  expect([fresh.stale, fresh.words]).toEqual([false, "Updated every 15 min"]);
  const old = spendAll([], { today, now, first_day: today, updated: now - 7 * 3_600_000 }, "week");
  expect(old.stale).toBe(true);
  expect(old.words).toBe("No change to the daily history for 7 h: the 15-minute rollup may have stopped");
  expect(spendAll([], { today, now, first_day: "", updated: 0 }, "all").words).toBe("No daily history recorded yet");
});

test("a worktree folder written before the rollup folded it (cmuxlayer.wt) counts as its repo", () => {
  for (const span of SPEND_ALL_SPANS) {
    const s = view(span);
    expect(s.rows.map(r => r.project).filter(p => p.endsWith(".wt"))).toEqual([]);
    const cmux = s.rows.find(r => r.project === "cmuxlayer")!;
    const golems = s.rows.find(r => r.project === "golems")!;
    // cmuxlayer (2) + its twin (0.8) is 2.8/6 of golems.
    expect(cmux.tokens / golems.tokens).toBeCloseTo(2.8 / 6, 2);
  }
});

test("each bar says when the span only partly covers it: today's bar is in progress, the first may be clipped", () => {
  const flags = (span: typeof SPEND_ALL_SPANS[number]) => view(span).periods.map(p => ({ start: p.start, from: p.from, in_progress: p.in_progress, clipped: p.clipped }));
  const all = flags("all"), first = addDays(today, -200);
  expect(all.at(-1)).toMatchObject({ start: today.slice(0, 8) + "01", in_progress: true });
  expect(all.filter(p => p.in_progress)).toHaveLength(1);
  expect(all[0]).toMatchObject({ from: first, clipped: !first.endsWith("-01"), in_progress: false });
  const ninety = flags("90d"), from90 = addDays(today, -89);
  expect(ninety[0]).toMatchObject({ start: mondayOf(from90), from: from90, clipped: mondayOf(from90) !== from90 });
  expect(ninety.at(-1)).toMatchObject({ start: mondayOf(today), in_progress: true });
  expect(flags("lastweek").some(p => p.in_progress || p.clipped)).toBe(false);
  // This week: only today's bar is in progress; the days still to come are neither.
  expect(flags("week").filter(p => p.in_progress).map(p => p.start)).toEqual([today]);
  // The fixture's early months hold real (small) numbers, as the live history does.
  const months = view("all").periods;
  expect(months.every(p => p.tokens > 0)).toBe(true);
  expect(Math.max(...months.map(p => p.tokens)) / months[1]!.tokens).toBeGreaterThan(20);
});
