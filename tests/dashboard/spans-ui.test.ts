import { overviewSource } from "../../src/dashboard/overview-source";
// Dashboard v3 B, the pages' side: spans from the address (unknown → the view's default), the Routing bars drawn on the
// page's clock by the same rule as the server's, the Agents and Spend words per span, and honest reading gaps on the lab
// cards. routing.js and overview.js run in a vm with no DOM. All times are relative to now (date audit).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { AGENT_SPANS, TOKEN_SPANS, spanBuckets } from "../../src/dashboard/overview";

const rt: any = createContext({ Intl, Date, Math, Number, String, Array, Set, Map, JSON, Object, isNaN, URLSearchParams });
runInContext(readFileSync("src/dashboard/model-families.js", "utf8"), rt);
runInContext(readFileSync("src/dashboard/routing.js", "utf8"), rt);
const RT = rt.RT;
const tl: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout,
  clearTimeout, URLSearchParams });
runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), tl);
const TL = tl.TL;
const H = 3_600_000, D = 24 * H, MIN = 60_000;
const now = Math.floor(Date.now() / H) * H;
const iso = (t: number) => new Date(t).toISOString();
const hm = (t: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(t);

test("a span in the address is kept; a missing or unknown one is the view's default", () => {
  expect(RT.spanFromURL("?span=7d", RT.TOKEN_SPANS, "48h")).toBe("7d");
  for (const q of ["", "?span=90d", "?span=", "?span=__proto__", "?span=toString", "?other=1"])
    expect(RT.spanFromURL(q, RT.TOKEN_SPANS, "48h")).toBe("48h");
  expect(TL.spanFromURL("?span=30d", TL.AGENT_SPANS, "7d")).toBe("30d");
  expect(TL.spanFromURL("?span=lastweek", TL.AGENT_SPANS, "7d")).toBe("7d");
  expect(TL.spanFromURL("?span=lastweek", TL.SPEND_SPANS, "week")).toBe("lastweek");
  expect(TL.spanFromURL("?span=year", TL.SPEND_SPANS, "week")).toBe("week");
  expect(TL.spanFromURL("?span=30d&macs=both", TL.MAC_VIEWS, "each", "macs")).toBe("both");
  expect(TL.spanFromURL("?macs=all", TL.MAC_VIEWS, "each", "macs")).toBe("each");
  // The default drops out of the address, so the plain URL stays the default view; other parameters stay.
  expect(RT.spanQuery("?span=7d", "48h", "48h")).toBe("");
  expect(RT.spanQuery("", "30d", "48h")).toBe("?span=30d");
  expect(TL.spanQuery("?span=30d&macs=both", "span", "7d", "7d")).toBe("?macs=both");
});

test("the page's bars match the server's buckets for every span, across both clock changes", () => {
  const offset = (t: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", timeZoneName: "shortOffset" })
    .formatToParts(t).find(p => p.type === "timeZoneName")!.value;
  const changes: number[] = [];
  for (let k = 1; k < 400; k++) if (offset(now - k * D) !== offset(now - (k - 1) * D)) changes.push(now - (k - 1) * D);
  for (const at of [Date.now(), now, now - 1, ...changes.flatMap(c => [c + 2 * D + 17 * MIN, c + 13 * H])])
    for (const spec of Object.values(TOKEN_SPANS))
      expect(RT.spanBars(spec.bucketHours, spec.hours / spec.bucketHours, at)).toEqual(spanBuckets(spec, at));
});

test("7 d folds rows into six-hour bars; bars before the hub's first record are 'none', not zeros", () => {
  const bars = spanBuckets(TOKEN_SPANS["7d"], Date.now());
  const row = (t: number, tokens: number) => ({ account: "a", model: "claude-opus-5-5", hour: iso(t), requests: 1, tokens, errors429: 0 });
  const [a] = RT.foldTraffic([row(bars[27]!, 5), row(bars[27]! + 3 * H, 6), row(bars[3]!, 7), row(bars[0]! - 6 * H, 100)],
    [{ email: "a", label: "alpha" }], bars, iso(bars[2]! + H));
  expect(a.hours).toHaveLength(28);
  expect(a.hours[27].opus).toBe(11); // two rows inside the last six hours
  expect(a.hours[3].opus).toBe(7);
  expect(a.total).toBe(18); // the row before the window is left out
  expect(a.hours.map((h: any) => h.none).slice(0, 4)).toEqual([true, true, false, false]);
});

test("bar words and the axis follow the span", () => {
  const t = spanBuckets(TOKEN_SPANS["7d"], Date.now())[0]!;
  expect(RT.barWords(t, 6, t + 20 * H)).toMatch(/^[A-Z][a-z]{2,3} (00|06|12|18):00 to (06|12|18|00):00$/);
  expect(RT.barWords(t, 6, t + 2 * H)).toMatch(/ to /); // a bar never claims time after now
  const day = spanBuckets(TOKEN_SPANS["30d"], Date.now()).at(-1)!;
  expect(RT.barWords(day, 24, Date.now())).toMatch(/^[A-Z][a-z]{2,3} \d{1,2} [A-Z][a-z]{2,3}, so far$/);
  const start = spanBuckets(TOKEN_SPANS["30d"], Date.now())[0]!;
  const { ticks } = RT.axisTicks(start, start + 30 * D, 120);
  expect(ticks.length).toBeGreaterThanOrEqual(5);
  expect(ticks.length).toBeLessThanOrEqual(7);
  for (const k of ticks) expect(k.day).toMatch(/^\d{1,2} [A-Z][a-z]{2,3}$/); // the date under each midnight tick
});

test("Agents and Spend words name their span; Spend says it is Claude through the hub, scope first", () => {
  expect(TL.agentsCaption("7d", 1, false)).toBe("Each bar: conversations active in that hour, last 7 days");
  // 30 days is also how long sessions are kept: said once, not "30 days" twice (T-265 nit).
  expect(TL.agentsCaption("30d", 6, false)).toBe("Each bar: conversations active in those 6 hours, last 30 days, as far back as sessions are kept");
  expect(TL.agentsCaption("30d", 6, false, 90)).toBe("Each bar: conversations active in those 6 hours, last 30 days (sessions are kept 90 days)");
  expect(TL.agentsCaption("7d", 1, true)).toBe("Each bar: conversations active on either Mac in that hour, counted once, last 7 days");
  const tokens = (n: number) => n + " B";
  expect(TL.spendHeading("week", 5, Date.now(), tokens)).toMatch(/^Claude through the hub, since Mon \d{1,2} [A-Z][a-z]{2,3}: 5 B tokens\.$/);
  expect(TL.spendHeading("lastweek", 5, Date.now(), tokens)).toMatch(/^Claude through the hub, Mon \d{1,2} [A-Z][a-z]{2,3} to Sun \d{1,2} [A-Z][a-z]{2,3}: 5 B tokens\.$/);
  expect(TL.spendHeading("30d", 5, Date.now(), tokens)).toBe("Claude through the hub, last 30 days: 5 B tokens.");
  expect(TL.spendEmpty("lastweek")).toBe("No requests recorded last week.");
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
    // the span's first bar, then every bar's start from it, as the page computes them for the tooltip and the peak
    bars.forEach((b: number, i: number) => expect(TL.agentBarStart(bars[0], i, 6)).toBe(b));
    for (let i = 0; i < bars.length - 1; i++) expect(RT.barEnd(bars[i], 6)).toBe(bars[i + 1]);
    const days = spanBuckets(TOKEN_SPANS["30d"], c + 10 * D);
    for (let i = 0; i < days.length - 1; i++) expect(RT.barEnd(days[i], 24)).toBe(days[i + 1]);
  }
});
test("the Spend week starts on Monday at every hour around both clock changes", () => {
  const tokens = (n: number) => String(n);
  for (const c of clockChanges) for (let t = c - 3 * D; t < c + 9 * D; t += H + 7 * MIN) {
    expect(TL.spendHeading("week", 1, t, tokens)).toMatch(/^Claude through the hub, since Mon /);
    expect(TL.spendHeading("lastweek", 1, t, tokens)).toMatch(/^Claude through the hub, Mon \d{1,2} [A-Z][a-z]{2,3} to Sun /);
  }
});

// Codex readings every 5 min until 6 h ago, none since, then readings again 2 min ago and now.
function gapLab() {
  const history = [] as object[];
  for (let t = now - 10 * H; t <= now - 6 * H; t += 5 * MIN) history.push({ hour: iso(Math.floor(t / H) * H), read_at: iso(t), pct: 40, window: "7d", reset_at: null });
  history.push({ hour: iso(now - H), read_at: iso(now - 2 * MIN), pct: 52, window: "7d", reset_at: null });
  return TL.vendorLab("codex", "Codex", { vendors: { codex: { pct: 53, window: "7d", observed_at: iso(now), resets_at: iso(now + 48 * H),
    stale: false, history } } }, { now, T0: now - 8 * D, T1: now + 7 * D }, 3);
}

test("a stretch with no readings breaks the chart instead of drawing a straight line across it", () => {
  const lab = gapLab(), gap = { from: now - 6 * H, to: now - 2 * MIN };
  expect(lab.chart.gaps).toEqual([gap]);
  const rec = lab.chart.remaining.rec;
  expect(rec.some((p: any) => p.t > gap.from && p.t < gap.to)).toBe(false);
  expect(TL.segments(rec, lab.chart.gaps)).toHaveLength(2);
  // No drain point inside the gap either: nothing was read then.
  expect(lab.chart.drain.rec.some((p: any) => p.t > gap.from && p.t < gap.to)).toBe(false);
});

test("after a gap the cells say it once: Pace says when it is back; Pool and First empty only 'Unknown'", () => {
  const lab = gapLab();
  expect(lab.st.burn).toEqual({ value: "Unknown", sub: `back at ${hm(now - 2 * MIN + 15 * MIN)}` });
  expect(lab.st.poolEmpty).toEqual({ value: "Unknown", sub: null });
  expect(lab.st.firstEmpty).toEqual({ value: "Unknown", sub: null });
});

test("a gap's words carry the end's day when it began over a day ago and ended on another day", () => {
  const from = TL.midnight(now) - 2 * D + 20 * H, to = TL.midnight(now) - 1 * D + 26 * H; // 30 h, ends two days later
  const day = (t: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", weekday: "short" }).format(t);
  expect(TL.gapWords({ from, to }, to + MIN)).toBe(`${day(from)} ${hm(from)}–${day(to)} ${hm(to)}`);
  expect(TL.gapWords({ from: now - 6 * H, to: now - 2 * MIN }, now)).toBe(`${hm(now - 6 * H)}–${hm(now - 2 * MIN)}`);
  const a = TL.midnight(now) - 2 * D + 9 * H, b = a + 6 * H; // one day, more than a day ago: the day once
  expect(TL.gapWords({ from: a, to: b }, now)).toBe(`${day(a)} ${hm(a)}–${hm(b)}`);
});

// R-265 must-fix: a reset inside a reading gap, and a first reading after a gap on the exact hour, drew a fake vertical
// cliff where readings came back (and a second reset badge). Readings every 5 min until 6 h ago, none since, then back.
function gapResetLab(pre: number, post: number, resetInGap: boolean, backAt = now - 5 * MIN) {
  const preReset = resetInGap ? iso(now - 3 * H) : null, postReset = resetInGap ? iso(now + 7 * D - 3 * H) : null;
  const history = [] as object[];
  for (let t = now - 10 * H; t <= now - 6 * H; t += 5 * MIN) history.push({ hour: iso(Math.floor(t / H) * H), read_at: iso(t), pct: pre, window: "7d", reset_at: preReset });
  history.push({ hour: iso(Math.floor(backAt / H) * H), read_at: iso(backAt), pct: post, window: "7d", reset_at: postReset });
  return TL.vendorLab("codex", "Codex", { vendors: { codex: { pct: post + 1, window: "7d", observed_at: iso(now), resets_at: postReset ?? iso(now + 48 * H),
    stale: false, history } } }, { now, T0: now - 8 * D, T1: now + 7 * D }, 3);
}
/** Two points at one time with different values: a vertical. Only a reset may draw one, and none falls outside a gap here. */
const verticals = (pts: any[]) => pts.filter((p, i) => i && pts[i - 1].t === p.t && pts[i - 1].v !== p.v).map((p) => p.t);

test("a logged reset inside a gap keeps its one badge and draws no cliff where readings come back", () => {
  const lab = gapResetLab(80, 10, true);
  expect(lab.steps.filter((s: any) => s.observed)).toEqual([]);
  expect(lab.steps.filter((s: any) => s.t < now)).toEqual([{ t: now - 3 * H, gain: 80 }]);
  expect(verticals(lab.chart.remaining.rec)).toEqual([]);
});

test("an unlogged drop inside a gap is not drawn as a drop where readings come back", () => {
  const lab = gapResetLab(80, 10, false);
  expect(lab.steps.filter((s: any) => s.t < now)).toEqual([]);
  expect(verticals(lab.chart.remaining.rec)).toEqual([]);
  expect(TL.segments(lab.chart.remaining.rec, lab.chart.gaps)).toHaveLength(2);
});

test("a first reading after a gap on the exact hour starts the line there, with no step", () => {
  const lab = gapResetLab(40, 52, false, now - H);
  expect(lab.chart.gaps).toEqual([{ from: now - 6 * H, to: now - H }]);
  expect(verticals(lab.chart.remaining.rec)).toEqual([]);
  const after = TL.segments(lab.chart.remaining.rec, lab.chart.gaps)[1];
  expect(after[0]).toEqual({ t: now - H, v: 48 });
});

test("Spend across every app: the address picks span, source and split; the hub falls back to 30 days", () => {
  expect(Object.keys(TL.SPEND_SPANS)).toEqual(["week", "lastweek", "30d", "90d", "all"]);
  expect(TL.spanFromURL("?span=all", TL.SPEND_SPANS, "week")).toBe("all");
  expect(TL.spanFromURL("?source=hub", TL.SPEND_SOURCES, "apps", "source")).toBe("hub");
  expect(TL.spanFromURL("?source=cloud", TL.SPEND_SOURCES, "apps", "source")).toBe("apps");
  expect(TL.spanFromURL("?by=model", TL.SPEND_BY, "agent", "by")).toBe("model");
  expect(TL.spanFromURL("?by=location", TL.SPEND_BY, "agent", "by")).toBe("location");
  expect(TL.spanFromURL("?by=app", TL.SPEND_BY, "agent", "by")).toBe("agent");
  expect(["week", "lastweek", "30d", "90d", "all"].map(TL.hubSpan)).toEqual(["week", "lastweek", "30d", "30d", "30d"]);
  expect(TL.spanQuery("?span=all&by=model", "source", "apps", "apps")).toBe("?span=all&by=model");
});

test("Spend across every app: heading, dollars and strip labels", () => {
  const tokens = (n: number) => (n / 1e6 / 1e3).toFixed(2) + " B";
  const day = (n: number) => new Date(now + n * D).toISOString().slice(0, 10);
  const base = { total: { tokens: 3e8, cost: 1234.5 } };
  expect(TL.spendAppsHeading({ ...base, span: "week", from: day(-2), to: day(0) }, tokens, TL.usd))
    .toMatch(/^Every app, since [A-Z][a-z]{2,3} \d{1,2} [A-Z][a-z]{2,3}: 0\.30 B tokens, \$1,235 at API prices\.$/);
  expect(TL.spendAppsHeading({ ...base, span: "lastweek", from: day(-9), to: day(-3) }, tokens, TL.usd))
    .toMatch(/^Every app, [A-Z][a-z]{2,3} \d{1,2} [A-Z][a-z]{2,3} to [A-Z][a-z]{2,3} \d{1,2} [A-Z][a-z]{2,3}: /);
  expect(TL.spendAppsHeading({ ...base, span: "90d", from: day(-89), to: day(0) }, tokens, TL.usd))
    .toBe("Every app, last 90 days: 0.30 B tokens, $1,235 at API prices.");
  // Nothing priced: no cost clause at all, never "$0".
  expect(TL.spendAppsHeading({ total: { tokens: 3e8, cost: null }, span: "30d", from: day(-29), to: day(0) }, tokens, TL.usd))
    .toBe("Every app, last 30 days: 0.30 B tokens.");
  expect([TL.usd(null), TL.usd(0.5), TL.usd(9.994), TL.usd(12.6), TL.usd(164879.56)]).toEqual(["—", "$0.50", "$9.99", "$13", "$164,880"]);
  expect(TL.dayOf(day(0))).toMatch(/^[A-Z][a-z]{2,3} \d{1,2} [A-Z][a-z]{2,3}$/);
  expect(TL.stripLabel(day(0).slice(0, 8) + "01", "month")).toMatch(/^[A-Z][a-z]{2,3}$/);
  expect(TL.splitParts({ b: 2, a: 1, z: 0 }, [{ key: "a", name: "A" }, { key: "b", name: "B" }, { key: "z", name: "Z" }]))
    .toEqual([{ key: "a", name: "A", count: 1 }, { key: "b", name: "B", count: 2 }]);
});

// C2b: the Spend strip and project list, from the fixture history (small early months, today's month part done).
import { spendAll, spendDays, spendRowsSQL, SPEND_BUCKET, addDays as spendAddDays, type SpendQueryRow } from "../../src/dashboard/spend";
import { spendApps } from "./fixtures/spend-apps";
const spendToday = new Date().toISOString().slice(0, 10);
const spendFix = spendApps(spendToday, Date.now());
const spendView = (span: "week" | "lastweek" | "30d" | "90d" | "all") => {
  const { from, to } = spendDays(span, spendToday, spendAddDays(spendToday, -200));
  return JSON.parse(JSON.stringify(spendAll(spendFix(spendRowsSQL(from, to, SPEND_BUCKET[span])) as SpendQueryRow[], spendFix("usage_daily first_day")![0] as any, span)));
};

test("Spend strip on All and 90 days: every month with tokens draws full height as shares, with its total on top", () => {
  for (const span of ["all", "90d"] as const) {
    const s = spendView(span);
    const m = TL.stripModel(s, s.agents, "agents");
    expect(m.mode).toBe("share");
    // The small early columns are as tall as the peak, never empty; each carries its own total.
    expect(m.cols.filter((c: any) => c.tokens > 0).every((c: any) => c.px === 76 && c.parts.length > 0 && c.top)).toBe(true);
    expect(m.cols[m.peakAt].tokens).toBe(Math.max(...s.periods.map((p: any) => p.tokens)));
    expect(m.cols.filter((c: any) => c.peak)).toHaveLength(1);
  }
  // Codex leads the oldest month, Claude the newest. The location split shows the move to T3.
  const all = spendView("all"), m = TL.stripModel(all, all.agents, "agents");
  const lead = (c: any) => c.parts.reduce((a: any, b: any) => (b.count > a.count ? b : a)).key;
  expect([lead(m.cols[0]), lead(m.cols.at(-1))]).toEqual(["codex", "claude"]);
  const places = TL.stripModel(all, all.locations, "locations");
  expect([lead(places.cols[0]), lead(places.cols.at(-1))]).toEqual(["terminal", "t3"]);
});

test("Spend strip on the shorter spans: height is tokens, a column with any tokens is at least a 3 px stub", () => {
  const s = spendView("30d");
  const m = TL.stripModel(s, s.locations, "locations");
  expect(m.mode).toBe("tokens");
  expect(m.cols.filter((c: any) => c.top).map((c: any) => c.peak)).toEqual([true]);
  // A tiny period against a big peak: the old code dropped every part under 2 px and drew nothing.
  const tiny = { ...s, periods: [{ ...s.periods[0], tokens: 1e6, locations: { terminal: 1e6 } }, { ...s.periods[1], tokens: 1e6 * 1e6, locations: { t3: 1e6 * 1e6 } }] };
  const t = TL.stripModel(tiny, s.locations, "locations");
  expect(t.cols[0].px).toBe(3);
  expect(t.cols[0].parts.map((x: any) => x.key)).toEqual(["terminal"]);
  // A hatched part under 4 px is marked thin, so it draws solid instead of as dashes.
  const thin = { ...s, periods: [{ ...s.periods[0], tokens: 1000 * 1e6, locations: { t3: 960 * 1e6, headless: 40 * 1e6 } }] };
  expect(TL.stripModel(thin, s.locations, "locations").cols[0].parts.find((x: any) => x.key === "headless")?.thin).toBe(true);
});

test("Spend strip: today's period is drawn in progress and said 'so far'; a clipped first period says where it starts", () => {
  const all = spendView("all"), m = TL.stripModel(all, all.agents, "agents");
  expect(m.cols.at(-1)).toMatchObject({ in_progress: true, part: true });
  expect(m.cols.slice(1, -1).some((c: any) => c.part)).toBe(false);
  const cap = TL.stripCaption(all, m, "by agent");
  // DB1 (D2 chart grammar): the peak is said in the strip's header, not the caption; in progress and a clipped start are
  // two different marks, so the caption names them apart.
  expect(cap).toMatch(/^Each month split by agent, as a share of its tokens; its total is on top\. In progress: /);
  expect(cap).not.toMatch(/Peak|Faded/);
  expect(cap).toMatch(/In progress: [A-Z][a-z]{2,3} so far\./);
  expect(TL.stripPeak(all, m)).toBeNull(); // All draws shares: no volume peak over full-height columns (DB1 R1)
  // Oldest first: a first month the history starts inside says from which day.
  if (all.periods[0].clipped) expect(cap).toMatch(/Clipped start: [A-Z][a-z]{2,3} from [A-Z][a-z]{2,3} \d{1,2} [A-Z][a-z]{2,3}\.$/);
  const week = spendView("week"), w = TL.stripModel(week, week.agents, "agents");
  expect(w.cols.filter((c: any) => c.in_progress).map((c: any) => c.start)).toEqual([spendToday]);
  expect(TL.stripCaption(week, w, "by agent")).toMatch(/In progress: today so far\.$/);
  expect(TL.stripPeak(week, w)?.when).toMatch(/^on [A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2,3}$/);
  const ninety = spendView("90d");
  expect(TL.stripCaption(ninety, TL.stripModel(ninety, ninety.families, "families"), "by model family")).toMatch(/split by model family.*In progress: this week so far\.( Clipped start: the first week from [A-Z][a-z]{2,3} \d{1,2} [A-Z][a-z]{2,3}\.)?$/);
});

test("Spend projects: 1% of the span or more show (8 to 25), the buckets come last, and only rows with 1%+ unpriced are starred", () => {
  const s = spendView("all");
  const { shown, rest } = TL.foldProjects(s.rows, s.total.tokens);
  const names = shown.map((r: any) => r.project);
  expect(names.slice(-2)).toEqual(["(other)", "(no folder recorded)"]);
  const real = shown.slice(0, -2);
  expect(real.length).toBeGreaterThanOrEqual(8);
  expect(real.length).toBeLessThanOrEqual(25);
  expect(rest.length).toBeGreaterThan(20);
  expect(rest.every((r: any) => r.tokens < 0.01 * s.total.tokens)).toBe(true);
  expect(TL.foldProjects(s.rows, s.total.tokens, true).rest).toEqual([]);
  // Never fewer than 8, never more than 25.
  const many = Array.from({ length: 40 }, (_, i) => ({ project: "p" + i, tokens: 100, cost: 1, unpriced_tokens: 0 }));
  expect(TL.foldProjects(many, 4000).shown).toHaveLength(25);
  expect(TL.foldProjects(many.map((r, i) => ({ ...r, tokens: i === 0 ? 1e6 : 1 })), 1e6 + 39).shown).toHaveLength(8);
  // The star: orchestrator alone has a few % unpriced; the rest are under 1%.
  expect(s.rows.filter(TL.starred).map((r: any) => r.project)).toEqual(["orchestrator"]);
  expect(TL.starred({ cost: null, tokens: 10, unpriced_tokens: 10 })).toBe(false);
  expect(TL.starred({ cost: 1, tokens: 1000, unpriced_tokens: 9 })).toBe(false);
  expect(TL.starred({ cost: 1, tokens: 1000, unpriced_tokens: 10 })).toBe(true);
  // Numbers: no decimals from 100 B.
  const bn = 1e6 * 1e3; // written so the date audit doesn't read it as an epoch
  expect([TL.tokenWords(396.44 * bn), TL.tokenWords(97.13 * bn), TL.shortTokens(134.4 * bn), TL.shortTokens(19.34 * bn), TL.shortTokens(3.123 * bn)])
    .toEqual(["396 B", "97.13 B", "134 B", "19.3 B", "3.12 B"]);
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
  const m = TL.stripModel(week, week.agents, "agents");
  expect(m.cols.map((c: any) => (c.pre ? "pre" : c.future ? "future" : c.in_progress ? "now" : "day"))).toEqual(["pre", "pre", "day", "now", "future", "future", "future"]);
  expect(TL.stripCaption(week, m, "by agent")).toMatch(/In progress: today so far\. No records before Wed \d{1,2} [A-Z][a-z]{2,3}\.$/);
  // 30 days: the week the records start inside is clipped from that day; the weeks wholly before it have no records.
  const thirty = newHistory("30d", thursday, 1), t = TL.stripModel(thirty, thirty.agents, "agents");
  expect(t.cols.at(-1)).toMatchObject({ clipped: true, in_progress: true, from: spendAddDays(thursday, -1) });
  expect(t.cols.slice(0, -1).every((c: any) => c.pre && !c.clipped)).toBe(true);
});

test("DB1 Spend: a period both clipped and in progress keeps both marks, in the model and the caption", () => {
  // The real producer: All on a history that starts the day before today, so this month is cut at its start and still filling.
  // (Records from the 1st start no month late, so a Thursday on the 1st or 2nd moves two days on.)
  const today = Number(thursday.slice(8)) > 2 ? thursday : spendAddDays(thursday, 2);
  const all = newHistory("all", today, 1), m = TL.stripModel(all, all.agents, "agents");
  expect(m.cols.at(-1)).toMatchObject({ clipped: true, in_progress: true, part: true, from: spendAddDays(today, -1) });
  expect(TL.stripCaption(all, m, "by agent")).toMatch(/In progress: [A-Z][a-z]{2,3} so far\. Clipped start: [A-Z][a-z]{2,3} from [A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2,3}\.$/);
});

test("DB1 Spend scale: tokens on the shorter spans, shares on 90 days and All, and no volume peak over shares", () => {
  const thirty = spendView("30d"), t = TL.stripModel(thirty, thirty.agents, "agents");
  expect(t.axis).toEqual([TL.shortTokens(t.cols[t.peakAt].tokens), TL.shortTokens(t.cols[t.peakAt].tokens / 2), "0"]);
  expect(TL.stripPeak(thirty, t)?.value).toBe(t.axis[0]);
  for (const span of ["90d", "all"] as const) {
    const s = spendView(span), m = TL.stripModel(s, s.agents, "agents");
    expect(m.axis).toEqual(["100%", "50%", "0%"]);
    // Every column is full height, so a "Peak 118 B" over them would claim a volume the heights do not draw.
    expect(TL.stripPeak(s, m)).toBeNull();
  }
});

test("By where it ran says which places name their launcher and which only say how it ran", () => {
  const g = (key: string, launched_by: string | null, ran_as: string | null) => ({ key, launched_by, ran_as });
  // Terminal and Headless are the mode the agent's own record reports; what launched it (a shell, cmuxlayer, a script,
  // or an app that overrides the marker) is not recorded.
  const note = TL.locationNote([g("terminal", null, "interactive"), g("t3", "T3 Code", null), g("headless", null, "headless")]);
  expect(note).toContain("Terminal and Headless are the mode the agent itself recorded, not what launched it");
  expect(note).toContain("Agent SDK apps that do not name themselves");
  expect(TL.locationNote([g("terminal", null, "interactive")]))
    .toBe("Terminal is the mode the agent itself recorded, not what launched it, which is not recorded.");
  // Older Claude rows that cannot tell T3 from another Agent SDK app say so (#307 R1-2).
  expect(TL.locationNote([g("t3-or-sdk", null, null)]))
    .toBe("T3 or Agent SDK: older Claude rows kept no record of whether T3 or another Agent SDK app launched them.");
  // Only places whose app stamps its own name: nothing to qualify.
  expect(TL.locationNote([g("t3", "T3 Code", null), g("desktop", "Codex Desktop", null)])).toBe("");
});
