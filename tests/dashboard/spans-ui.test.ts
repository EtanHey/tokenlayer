// Dashboard v3 B, the pages' side: spans from the address (unknown → the view's default), the Routing bars drawn on the
// page's clock by the same rule as the server's, the Agents and Spend words per span, and honest reading gaps on the lab
// cards. routing.js and overview.js run in a vm with no DOM. All times are relative to now (date audit).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { TOKEN_SPANS, spanBuckets } from "../../src/dashboard/overview";

const rt: any = createContext({ Intl, Date, Math, Number, String, Array, Set, Map, JSON, Object, isNaN, URLSearchParams });
runInContext(readFileSync("src/dashboard/model-families.js", "utf8"), rt);
runInContext(readFileSync("src/dashboard/routing.js", "utf8"), rt);
const RT = rt.RT;
const tl: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout,
  clearTimeout, URLSearchParams });
runInContext(readFileSync("src/dashboard/overview.js", "utf8"), tl);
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
  expect(RT.barWords(t, 6, t + 20 * H)).toMatch(/^[A-Z][a-z]{2} (00|06|12|18):00 to (06|12|18|00):00$/);
  expect(RT.barWords(t, 6, t + 2 * H)).toMatch(/ to /); // a bar never claims time after now
  const day = spanBuckets(TOKEN_SPANS["30d"], Date.now()).at(-1)!;
  expect(RT.barWords(day, 24, Date.now())).toMatch(/^[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}, so far$/);
  const start = spanBuckets(TOKEN_SPANS["30d"], Date.now())[0]!;
  const { ticks } = RT.axisTicks(start, start + 30 * D, 120);
  expect(ticks.length).toBeGreaterThanOrEqual(5);
  expect(ticks.length).toBeLessThanOrEqual(7);
  for (const k of ticks) expect(k.day).toMatch(/^\d{1,2} [A-Z][a-z]{2}$/); // the date under each midnight tick
});

test("Agents and Spend words name their span; Spend says it is Claude through the hub", () => {
  expect(TL.agentsCaption("7d", 1, false)).toBe("Each bar: conversations active in that hour, last 7 days");
  expect(TL.agentsCaption("30d", 6, false)).toBe("Each bar: conversations active in those 6 hours, last 30 days (sessions are kept 30 days)");
  expect(TL.agentsCaption("7d", 1, true)).toBe("Each bar: conversations active on either Mac in that hour, each counted once, last 7 days");
  const tokens = (n: number) => n + " tokens";
  expect(TL.spendHeading("week", 5, Date.now(), tokens)).toMatch(/^Tokens per project this week, since [A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}, Claude through the hub: 5 tokens in all\.$/);
  expect(TL.spendHeading("lastweek", 5, Date.now(), tokens)).toMatch(/^Tokens per project last week, Mon \d{1,2} [A-Z][a-z]{2} to Sun \d{1,2} [A-Z][a-z]{2}, Claude through the hub: 5 tokens in all\.$/);
  expect(TL.spendHeading("30d", 5, Date.now(), tokens)).toBe("Tokens per project, last 30 days, Claude through the hub: 5 tokens in all.");
  expect(TL.spendEmpty("lastweek")).toBe("No requests recorded last week.");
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

test("after a gap the pace line says when readings stopped and what it still needs", () => {
  const lab = gapLab();
  const words = `no readings ${hm(now - 6 * H)}–${hm(now - 2 * MIN)}; pace needs 15 min since then`;
  expect(lab.st.burn).toEqual({ value: "Unknown", sub: words });
  expect(lab.st.poolEmpty.sub).toBe(words);
});
