// Spend across every app (src/dashboard/spend.ts, prices.ts): span → Israel days, the app and family splits add up to
// each row, cost per token type at list price, and unpriced models counted without a cost. Dates are relative to today.
import { expect, test } from "bun:test";
import { addDays, appOf, bucketStarts, familyOf, mondayOf, spendAll, spendDays, spendMetaSQL, spendRowsSQL, SPEND_ALL_SPANS,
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

test("each split adds up to every project, period and span total", () => {
  for (const span of SPEND_ALL_SPANS) {
    const s = view(span);
    expect(s.rows.length).toBeGreaterThan(10);
    const sum = (split: object) => Object.values(split).reduce((n: number, v) => n + Number(v), 0);
    const total = s.rows.reduce((n, r) => n + r.tokens, 0);
    expect(total).toBe(s.total.tokens);
    for (const key of ["apps", "families", "agents", "locations"] as const) {
      for (const r of [...s.rows, ...s.periods]) expect(sum(r[key])).toBe(r.tokens);
      expect(s[key].reduce((n, g) => n + g.tokens, 0)).toBe(total);
    }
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

test("Spend groups T3 tokens by recorded agent and lets where they ran be counted independently", () => {
  const row = (client: string, harness: string, model: string, input: number): SpendQueryRow =>
    ({ period: today, project: "tokenlayer", client, harness, model, input,
      output: 0, cache_read: 0, cache_write: 0, reasoning: 0, messages: 1 });
  const rows = [
    row("t3-code", "claude", "", 1), row("t3-code", "t3", "claude-fable-5-1", 2),
    row("t3-code", "codex", "", 4), row("t3-code", "t3", "gpt-6.1-sol", 8),
    row("t3-code", "t3", "", 16), row("t3-code", "t3", "auto", 32),
    row("claude-code", "claude", "", 64), row("codex-cli", "codex", "", 128),
    row("claude-code-scripted", "claude", "", 256), row("codex-scripted", "codex", "", 512),
    row("claude-cloud", "claude-cloud", "", 1024), row("codex-desktop", "codex", "", 2048),
    row("agy", "antigravity", "", 4096), row("kiro", "kiro", "claude-opus-5-5", 8192),
    row("future-client", "future", "gpt-6.1-sol", 16384),
  ];
  const spend = spendAll(rows, { today, now: Date.now(), first_day: today, updated: Date.now() }, "week");
  const agents = { claude: 1347, codex: 2700, antigravity: 4096, other: 24624 };
  // Legacy t3-code rows keep T3 only where the agent itself proves it (Codex originator, native Antigravity path); a
  // Claude or agent-less legacy row may be a collapsed sdk-ts run, so it is "T3 or Agent SDK" (#307 R1-2).
  const locations = { terminal: 192, t3: 4, "t3-or-sdk": 59, desktop: 2048, headless: 768, cloud: 1024, unknown: 28672 };
  const totals = (groups: { key: string; tokens: number }[]) => Object.fromEntries(groups.map(g => [g.key, g.tokens]));
  expect(spend).toMatchObject({ unattributed_t3_tokens: 48, total: { tokens: 32767 } });
  expect(totals(spend.agents)).toEqual(agents);
  expect(totals(spend.locations)).toEqual(locations);
  expect(spend.rows[0]).toMatchObject({ agents, locations });
  expect(spend.periods.find(p => p.start === today)).toMatchObject({ agents, locations });
  expect(spend.apps.reduce((n, g) => n + g.tokens, 0)).toBe(spend.total.tokens);
  expect(spendRowsSQL(today, today, "day")).toContain("GROUP BY period, project, client, harness, model");
});

test("where it ran keeps what launched it apart from how it ran; an Agent SDK run that names no app is not T3", () => {
  const row = (client: string, harness: string, input: number): SpendQueryRow =>
    ({ period: today, project: "tokenlayer", client, harness, model: "claude-opus-5-5", input,
      output: 0, cache_read: 0, cache_write: 0, reasoning: 0, messages: 1 });
  // The rollup writes `agent-sdk` for entrypoint sdk-ts: Claude ran through the Agent SDK, and no app named itself.
  // `t3-stamped`: the transcript itself says entrypoint t3-code. A legacy `t3-code` Claude row may be either.
  const spend = spendAll([row("agent-sdk", "claude", 5), row("t3-code", "t3", 7), row("claude-code", "claude", 11),
    row("t3-stamped", "t3", 13)], { today, now: Date.now(), first_day: today, updated: Date.now() }, "week");
  const totals = (groups: { key: string; tokens: number }[]) => Object.fromEntries(groups.map(g => [g.key, g.tokens]));
  expect(totals(spend.agents)).toEqual({ claude: 36, codex: 0, antigravity: 0, other: 0 });
  expect(totals(spend.locations)).toEqual({ terminal: 11, t3: 13, "t3-or-sdk": 7, headless: 5 });
  expect(spend.apps.find(a => a.key === "agent-sdk")).toMatchObject({ name: "Claude Agent SDK app", tokens: 5 });
  expect(spend.unattributed_t3_tokens).toBe(0);
  // Launcher and mode are separate facts, each from its own evidence (#307 R1-3). `ran_as` is only what the agent's own
  // entrypoint/originator marker reports (`ran_as_source`); a launcher stamp (T3 Code, Codex Desktop) says nothing
  // about the mode, so those are null. A legacy T3-or-SDK row has neither.
  const facets = Object.fromEntries(spend.locations.map(l => [l.key, [l.launched_by, l.ran_as, l.ran_as_source]]));
  expect(facets).toEqual({ terminal: [null, "interactive", "agent marker"], t3: ["T3 Code", null, null],
    "t3-or-sdk": [null, null, null], headless: [null, "headless", "agent marker"] });
  const all = spendAll([row("codex-desktop", "codex", 1), row("claude-cloud", "claude-cloud", 1), row("agy", "antigravity", 1)],
    { today, now: Date.now(), first_day: today, updated: Date.now() }, "week");
  expect(Object.fromEntries(all.locations.map(l => [l.key, [l.launched_by, l.ran_as]])))
    .toEqual({ desktop: ["Codex Desktop", null], cloud: ["Claude cloud", null], unknown: [null, null] });
  // T3 Antigravity (native path) and a Codex T3 run (originator) keep T3 as recorded launchers.
  const named = spendAll([row("t3-code", "antigravity", 1), row("t3-code", "codex", 2)],
    { today, now: Date.now(), first_day: today, updated: Date.now() }, "week");
  expect(totals(named.locations)).toEqual({ t3: 3 });
  // A generic daily row may come from the old sdk-ts backfill even when its model says GPT.
  const legacy = spendAll([{ ...row("t3-code", "t3", 2), model: "gpt-6.1-sol" }],
    { today, now: Date.now(), first_day: today, updated: Date.now() }, "week");
  expect(legacy.locations).toMatchObject([{ key: "t3-or-sdk", tokens: 2, launched_by: null, ran_as: null }]);
});

test("T3 Antigravity counts as Antigravity in T3, keeps its model unknown, and legacy unlabelled T3 rows stay Other", () => {
  const row = (harness: string, model: string, input: number): SpendQueryRow =>
    ({ period: today, project: "tokenlayer", client: "t3-code", harness, model, input,
      output: 0, cache_read: 0, cache_write: 0, reasoning: 0, messages: 1 });
  // The rollup labels a native T3 Antigravity transcript harness `antigravity`, client `t3-code`; the model stays empty.
  const spend = spendAll([row("antigravity", "", 1000), row("t3", "", 7)],
    { today, now: Date.now(), first_day: today, updated: Date.now() }, "week");
  const totals = (groups: { key: string; tokens: number }[]) => Object.fromEntries(groups.map(g => [g.key, g.tokens]));
  expect(totals(spend.agents)).toEqual({ claude: 0, codex: 0, antigravity: 1000, other: 7 });
  expect(totals(spend.locations)).toEqual({ t3: 1000, "t3-or-sdk": 7 });
  expect(totals(spend.families)).toEqual({ other: 1007 });
  expect(spend.unattributed_t3_tokens).toBe(7);
  expect(spend.unpriced).toEqual([{ model: "(no model recorded)", tokens: 1007 }]);
});

test("gpt-6.3-astra uses Standard short-context rates and 30-minute writes", () => {
  const price = priceFor("gpt-6.3-astra");
  expect(price).toMatchObject({ input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 });
  // $8 input + $0.80 cached + $5 writes + $4 output.
  expect(costOf({ input: 1e6, cacheRead: 2e6, cacheWrite: 500_000, output: 100_000 }, price!)).toBe(17.8);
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
  const row = (reasoning: number): SpendQueryRow => ({ period: today, project: "tokenlayer", client: "claude-code", harness: "claude", model: "claude-opus-5-5",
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
  expect(priceFor("claude-opus-5-6")).toMatchObject({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
  expect(priceFor("claude-sonnet-5-6")).toMatchObject({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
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
    ({ period: today, project, client, harness: "", model, input: n, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, messages: 1 });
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

// Spend-owner-segments: exact model ids behind every family, a row with no model id kept apart, and each agent's own
// records start, so a bar from before it says the agent was not recorded rather than showing zero.
import { spendSegments, claudeFirstDay, LONG_GPT } from "./fixtures/spend-segments";
const segView = (span: typeof SPEND_ALL_SPANS[number]) => {
  const seg = spendSegments(today, Date.now());
  const meta = seg("usage_daily first_day")![0] as any;
  const { from, to } = spendDays(span, today, meta.first_day);
  const bucket = span === "all" ? "month" : span === "30d" || span === "90d" ? "week" : "day";
  return spendAll(seg(spendRowsSQL(from, to, bucket)) as SpendQueryRow[], meta, span);
};

test("By model carries exact model ids that add up to every bar, project and the span total", () => {
  for (const span of SPEND_ALL_SPANS) {
    const s = segView(span);
    const sum = (split: object) => Object.values(split).reduce((n: number, v) => n + Number(v), 0);
    expect(s.models.reduce((n, m) => n + m.tokens, 0)).toBe(s.total.tokens);
    for (const p of s.periods) expect(sum(p.models)).toBe(p.tokens);
    for (const r of s.rows) expect(sum(r.models)).toBe(r.tokens);
    // Ids as recorded, grouped by family in bar order (GPT first), the row with no id last and named apart from
    // an id the page has no family for (kiro-credit stays its own id under Unknown models).
    const keys = s.models.map(m => m.key);
    if (span === "week" || span === "lastweek") {
      expect(keys).toEqual(["gpt-5.4", LONG_GPT, "gpt-5.4-mini", "claude-opus-5-5", "claude-haiku-5-5", "kiro-credit", ""]);
      expect(s.models.at(-1)).toMatchObject({ key: "", name: "No model recorded", family: "none", cost: null });
      expect(s.models.find(m => m.key === "kiro-credit")).toMatchObject({ name: "kiro-credit", family: "other" });
    }
    expect(s.models.find(m => m.key === LONG_GPT)).toMatchObject({ name: LONG_GPT, family: "gpt" });
  }
});

test("a bar from before an agent's own records start says so, and none after it does", () => {
  const all = segView("all"), claudeFirst = claudeFirstDay(today);
  expect(all.coverage).toEqual([{ key: "claude", name: "Claude", first_day: claudeFirst }]);
  for (const p of all.periods) expect(p.uncovered).toEqual(p.from < claudeFirst ? ["claude"] : []);
  // The month Claude starts inside is partly covered; its Claude tokens are real, the days before are unrecorded.
  const startMonth = all.periods.find(p => p.start === claudeFirst.slice(0, 8) + "01")!;
  expect(startMonth.uncovered).toEqual(["claude"]);
  expect(startMonth.agents.claude).toBeGreaterThan(0);
  // A span that begins after Claude's start has nothing to flag.
  expect(segView("week").coverage).toEqual([]);
  expect(segView("week").periods.every(p => p.uncovered.length === 0)).toBe(true);
  // The meta query reads every agent's start in the same single statement, and the spans with no per-agent data
  // (an older server answer) stay unflagged.
  expect(spendMetaSQL).toMatch(/AS agent_first/);
  const old = spendAll([], { today, now: Date.now(), first_day: addDays(today, -200), updated: Date.now() }, "all");
  expect(old.coverage).toEqual([]);
});

test("an agent with a count is not called unrecorded in that bar or a later one, whatever its first day says", () => {
  const monday = addDays(today, -((new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7) - 7), day = (n: number) => addDays(monday, n);
  const row = (period: string, client: string, harness: string, model: string) => ({ period, project: "tokenlayer", client, harness, model, input: 100, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, messages: 1 });
  const rows = [row(day(0), "claude-code", "claude", "claude-opus-5-5"), row(day(1), "t3-code", "t3", "GPT-6.1-SOL"), row(day(3), "codex-cli", "codex", "gpt-6.1-sol")];
  const s = spendAll(rows, { today, now: Date.now(), first_day: day(0), updated: Date.now(), agent_first: `${day(0)}|${day(3)}|` }, "lastweek");
  expect(s.periods.map(p => [p.agents.codex ?? 0, p.uncovered])).toEqual([[0, ["codex"]], [100, []], [0, []], [100, []], [0, []], [0, []], [0, []]]);
  expect(s.coverage).toEqual([{ key: "codex", name: "Codex", first_day: day(1) }]);
});

// #304 review R1-4: exact model ids are arbitrary strings; ids that are also Object.prototype names keep their own counts.
test("model ids named like Object.prototype members keep exact counts in every split", () => {
  const ids = ["__proto__", "constructor", "toString", "hasOwnProperty", "gpt-5.4"];
  const rows = ids.map((model) => ({ period: today, project: "tokenlayer", client: "t3-code", harness: "t3", model,
    input: 100, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, messages: 1 }));
  const s = spendAll(rows, { today, now: Date.now(), first_day: today, updated: Date.now() }, "week");
  expect(s.total.tokens).toBe(500);
  expect(s.models.map((m) => [m.key, m.tokens]).sort()).toEqual(ids.map((k) => [k, 100]).sort());
  const period = s.periods.find((p) => p.start === today)!;
  for (const split of [s.rows[0]!.models, period.models]) {
    expect(Object.keys(split).sort()).toEqual([...ids].sort());
    for (const id of ids) expect(Object.getOwnPropertyDescriptor(split, id)?.value).toBe(100);
  }
  // And after the JSON round trip the page reads: every id is its own key with its own number.
  const wire = JSON.parse(JSON.stringify(period.models));
  expect(ids.map((id) => Object.hasOwn(wire, id) && wire[id])).toEqual(ids.map(() => 100));
});
