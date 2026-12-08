import { overviewSource } from "../../src/dashboard/overview-source";
// Refresh usage readback: the page's own refreshProvider, run against stub requests, says "Refreshed" only when the
// card took a usable reading from this refresh, and orders its readback with page reads (#306 round two, R2-1..R2-3).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const source = overviewSource(readFileSync("src/dashboard/overview.js", "utf8"));
const page: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(source, page);
const TL = page.TL;
const from = source.indexOf("  async function refreshProvider(provider) {"), to = source.indexOf('  if (PAGE === "usage") {', from);
const body = source.slice(from, to);

const T = Date.now(), iso = (m: number) => new Date(T + m * 60_000).toISOString(), hm = (m: number) => TL.hm(T + m * 60_000);
const file = (attempt: number, read: number, left: number) =>
  ({ attempted_at: iso(attempt), read_at: iso(read), last_error: null, pools: [{ id: "gemini", weekly: { left_pct: left }, five_hour: { left_pct: left } }] });

/** Runs one click. `answer` is what the readback GET returns (a function may change the card first, as a page read would). */
async function click(card: unknown, read: number, answer: unknown) {
  const result = { provider: "antigravity", outcome: "read", joined: null, requested_at: iso(1), attempted_at: iso(2), read_at: iso(read), error: null };
  const ctx: any = createContext({ ...TL, ms: (v: unknown) => (v == null || v === "" ? NaN : Date.parse(String(v))), Date, Math, Number, Object, JSON, Promise, AbortController, setTimeout, clearTimeout,
    ui: { vendors: { agy_quota: card }, agyAt: 0, agyApplied: 0, refresh: {} }, readSeq: 0, renderAll: () => {}, announce: () => {},
    document: { querySelector: () => ({ content: "csrf" }) }, fetch: async () => ({ ok: true, json: async () => result }), uncached: () => {} });
  ctx.loadVendors = async () => typeof answer === "function" ? answer(ctx) : answer;
  runInContext(body, ctx);
  await runInContext('refreshProvider("antigravity")', ctx);
  const r = ctx.ui.refresh.antigravity;
  return { r, card: ctx.ui.vendors.agy_quota, words: TL.agyRefreshWords(r).words as string };
}
const got = (q: unknown) => ({ body: { vendors: {}, agy_quota: q } });

test("the card's own readback with an equal or earlier read time is a refresh", async () => {
  for (const read of [0, -1]) {
    const incoming = file(1, read, 40), c = await click(file(0, 0, 80), read, got(incoming));
    expect(c.card).toBe(incoming);
    expect(c.words).toBe(`Refreshed: agy read ${hm(read)}`);
  }
});

test("R2-1: a readback with no agy file clears the card and never says Refreshed", async () => {
  const c = await click(file(0, 0, 80), 1, got(null));
  expect(c.card).toBeNull();
  expect(c.r.applied).toBe(false);
  expect(c.words).toBe(`agy read at ${hm(1)}, but the dashboard has no agy reading now. No earlier reading is displayed.`);
});

test("R2-1: a readback the card rejects, or one older than agy's read, is not a refresh", async () => {
  // The card's reading is a later attempt: it stays, and the refresh says so.
  for (const read of [0, -1]) {
    const current = file(3, 0, 80), c = await click(current, read, got(file(2, read, 40)));
    expect(c.card).toBe(current);
    expect(c.words).toBe(`agy read at ${hm(read)}, but the dashboard answered with an earlier agy reading. The card shows the ${hm(0)} read.`);
  }
  // The dashboard's file is older than the read agy reported.
  const older = file(1, 0, 40), c = await click(file(0, 0, 80), 2, got(older));
  expect(c.card).toBe(older);
  expect(c.r.applied).toBe(false);
  expect(c.words).toBe(`agy read at ${hm(2)}, but the dashboard answered with an earlier agy reading. The card shows the ${hm(0)} read.`);
});

test("R2-2: a page read that started after the readback and answered first is kept, absence included", async () => {
  const later = (ctx: any) => { ctx.ui.agyAt = ctx.ui.agyApplied = ctx.readSeq + 1; ctx.ui.vendors = { agy_quota: null }; return got(file(1, 1, 40)); };
  const c = await click(file(0, 0, 80), 1, later);
  expect(c.card).toBeNull();
  expect(c.words).toBe(`agy read at ${hm(1)}, but a page read that started later had already updated the card. No earlier reading is displayed.`);
});

test("R2-3: a failed first readback says no earlier reading is displayed", async () => {
  const c = await click(null, 1, null);
  expect(c.card).toBeNull();
  expect(c.words).toBe(`agy read at ${hm(1)}, but the card could not load that reading. No earlier reading is displayed.`);
  // An omitted `shown` is not a displayed reading either, and never borrows agy's read time.
  expect(TL.agyRefreshWords({ state: "done", at: T, result: { outcome: "read", read_at: iso(1) }, applied: false, readback: "failed" }).words)
    .toBe(`agy read at ${hm(1)}, but the card could not load that reading. No earlier reading is displayed.`);
});
