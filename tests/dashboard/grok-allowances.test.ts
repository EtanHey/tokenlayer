import { overviewSource } from "../../src/dashboard/overview-source";
// Grok Build's allowances on the card (src/dashboard/overview.js in a vm, no DOM). T3 Code's Cursor reader
// (provider-cursor usageLimits.ts) sends separate, optional totalPercentUsed, autoPercentUsed and apiPercentUsed meters,
// all kind "monthly", with the billing cycle's own end and length. The card shows one figure where the plan total and its
// sole contributing allowance agree exactly, and keeps every reported allowance, by name, in a breakdown.
// The chain is real: T3-shaped caches → readVendors → envelope → readVendorSnapshot → vendorLab → vendorLimits, and the
// same snapshot → usageSummary for /api/usage.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { readVendors } from "../../src/usage/vendors";
import { envelope } from "../../src/usage/vendor-transfer";
import { readVendorSnapshot } from "../../src/dashboard/vendors";
import { usageSummary } from "../../src/dashboard/usage-api";
import { readVendorsWithHistory } from "../../src/dashboard/vendor-history";

const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), context);
const TL = context.TL;
const H = 3_600_000, D = 24 * H;
const now = Math.floor(Date.now() / H) * H;
const iso = (t: number) => new Date(t).toISOString();
const rng = { now, T0: now - 8 * D, T1: now + 7 * D };
const OWNER = 59.60996749729144;
const cycleEnd = now + 3 * D;
// One T3 Cursor window: a seven-day billing cycle unless told otherwise (Etan's installed payload carried 7d).
const meter = (id: string, usedPercent: number, o: { resetsAt?: string | null; mins?: number } = {}) => ({ id, kind: "monthly", usedPercent,
  ...(o.resetsAt === null ? {} : { resetsAt: o.resetsAt ?? iso(cycleEnd) }), windowDurationMins: o.mins ?? 10080 });

async function snapshotFrom(windows: unknown[], checkedAt = iso(now - 30_000)) {
  const dir = await mkdtemp(join(tmpdir(), "tl-grok-allowances-"));
  try {
    await writeFile(join(dir, "cursor.json"), JSON.stringify({ driver: "cursor", instanceId: "cursor", usageLimits: { checkedAt, windows } }));
    const v = await readVendors(dir, now);
    const s = await readVendorSnapshot(async () => ({ text: JSON.stringify(envelope(v, now)), mtimeMs: now }), now);
    if ("error" in s) throw Error(s.error);
    return { vendors: s.vendors };
  } finally { await rm(dir, { recursive: true, force: true }); }
}
const card = (v: any) => {
  const lab = TL.vendorLab("cursor", "Grok Build", v, rng);
  const r = v.vendors.cursor;
  return { lab, limits: TL.vendorLimits(lab, r, now), rows: TL.allowanceRows(lab, r, now), html: TL.allowancesHtml(lab, r, now) };
};
const tiles = (limits: any[]) => limits.map((l) => [l.head, l.m.pct, l.m.state, [...l.ids]]);
const rows = (list: any[]) => list.map((a) => [a.name, a.pct, a.state]);
const api = (v: any) => usageSummary({ now, accounts: null, burn: null, resets: () => undefined, routing: null, vendors: v.vendors, hand: null })
  .labs.find((l: any) => l.id === "cursor") as any;

test("owner shape: an identical plan total and Grok allowance show one weekly figure; both stay named in the breakdown", async () => {
  const v = await snapshotFrom([meter("totalPercentUsed", OWNER), meter("autoPercentUsed", OWNER)]);
  const { lab, limits, rows: list, html } = card(v);
  // One headline, naming the allowance that carries the figure and the period of the actual cycle (7 d, not "monthly").
  expect(tiles(limits)).toEqual([["Weekly limit, Grok, Composer & Auto", OWNER, "fresh", ["autoPercentUsed", "totalPercentUsed"]]]);
  expect(TL.windowWords(lab)).toBe("this week");
  // Every reported allowance by its own name, value and reset; the unreported third-party one is not a zero.
  expect(rows(list)).toEqual([["All models (plan total)", OWNER, "fresh"], ["Grok, Composer & Auto", OWNER, "fresh"], ["Other models", null, "not-reported"]]);
  expect(list.map((a: any) => a.reset_at)).toEqual([iso(cycleEnd), iso(cycleEnd), null]);
  expect(html).toContain("Not reported");
  expect(html).not.toMatch(/Other models[^<]*<\/[^>]+>\s*<[^>]+>\s*(?:100|0)%/);
  expect(html).toContain("The plan total reads the same as Grok, Composer &amp; Auto");
  // The API keeps both source identities with their exact values, and binds the same figure the card binds.
  const a = api(v);
  expect(a.windows.map((w: any) => [w.id, w.used_pct, w.window])).toEqual([["totalPercentUsed", OWNER, "7d"], ["autoPercentUsed", OWNER, "7d"]]);
  expect(a.used_pct).toBe(lab.used);
  expect(a.resets_at).toBe(iso(cycleEnd));
  const bound = TL.boundLimit(lab, limits);
  expect(bound && [...bound.ids]).toEqual(["autoPercentUsed", "totalPercentUsed"]);
});

test("sole meter: only the plan total is reported; it is the headline and the other allowances are not reported, not zero", async () => {
  const v = await snapshotFrom([meter("totalPercentUsed", 41.5)]);
  const { limits, rows: list, html } = card(v);
  expect(tiles(limits)).toEqual([["Weekly limit, all models", 41.5, "fresh", ["totalPercentUsed"]]]);
  expect(rows(list)).toEqual([["All models (plan total)", 41.5, "fresh"], ["Grok, Composer & Auto", null, "not-reported"], ["Other models", null, "not-reported"]]);
  expect(html).not.toContain("reads the same");
});

test("equal rounded but different raw readings are two allowances, never folded into one", async () => {
  const v = await snapshotFrom([meter("totalPercentUsed", 59.61), meter("autoPercentUsed", 59.6)]);
  const { limits, rows: list } = card(v);
  expect(tiles(limits)).toEqual([["Weekly limit, all models", 59.61, "fresh", ["totalPercentUsed"]],
    ["Weekly limit, Grok, Composer & Auto", 59.6, "fresh", ["autoPercentUsed"]]]);
  expect(rows(list).map(([n, p]) => [n, p])).toEqual([["All models (plan total)", 59.61], ["Grok, Composer & Auto", 59.6], ["Other models", null]]);
});

test("a differing or missing reset keeps the allowances apart, each with its own reset", async () => {
  const differ = await snapshotFrom([meter("totalPercentUsed", OWNER), meter("autoPercentUsed", OWNER, { resetsAt: iso(cycleEnd + D) })]);
  expect(tiles(card(differ).limits).map(([h, , , ids]) => [h, ids])).toEqual([["Weekly limit, all models", ["totalPercentUsed"]],
    ["Weekly limit, Grok, Composer & Auto", ["autoPercentUsed"]]]);
  expect(card(differ).rows.map((a: any) => a.reset_at)).toEqual([iso(cycleEnd), iso(cycleEnd + D), null]);
  const missing = await snapshotFrom([meter("totalPercentUsed", OWNER), meter("autoPercentUsed", OWNER, { resetsAt: null })]);
  expect(card(missing).limits.length).toBe(2);
  const cycles = await snapshotFrom([meter("totalPercentUsed", OWNER), meter("autoPercentUsed", OWNER, { mins: 43200 })]);
  expect(tiles(card(cycles).limits).map(([h]) => h)).toEqual(["Monthly limit, Grok, Composer & Auto", "Weekly limit, all models"]);
});

test("third-party allowance present: the total is no longer one allowance's figure, so all three stay as named meters", async () => {
  const v = await snapshotFrom([meter("totalPercentUsed", OWNER), meter("autoPercentUsed", OWNER), meter("apiPercentUsed", 0)]);
  const { limits, rows: list, html } = card(v);
  expect(tiles(limits)).toEqual([["Weekly limit, all models", OWNER, "fresh", ["totalPercentUsed"]],
    ["Weekly limit, Grok, Composer & Auto", OWNER, "fresh", ["autoPercentUsed"]], ["Weekly limit, other models", 0, "fresh", ["apiPercentUsed"]]]);
  expect(rows(list)).toEqual([["All models (plan total)", OWNER, "fresh"], ["Grok, Composer & Auto", OWNER, "fresh"], ["Other models", 0, "fresh"]]);
  expect(html).not.toContain("reads the same");
});

test("stale or unavailable: the one figure says not current, every allowance says so, and nothing reads as zero", async () => {
  const v = await snapshotFrom([meter("totalPercentUsed", OWNER), meter("autoPercentUsed", OWNER)], iso(now - 3 * H));
  const { lab, limits, rows: list } = card(v);
  expect(lab.stale).toBe(true);
  expect(tiles(limits)).toEqual([["Weekly limit, Grok, Composer & Auto", null, "not-current", ["autoPercentUsed", "totalPercentUsed"]]]);
  expect(rows(list)).toEqual([["All models (plan total)", null, "not-current"], ["Grok, Composer & Auto", null, "not-current"], ["Other models", null, "not-reported"]]);
  const none = { vendors: { cursor: { name: "Grok Build", pct: null, window: null, resets_at: null, observed_at: null, stale: true, stale_reason: "No usage reading available" } } };
  const c = card(none);
  expect(tiles(c.limits)).toEqual([["Usage limit", null, "not-current", []]]);
  expect(c.rows).toEqual([]);
  expect(c.html).toBe("");
});

test("a billing cycle's period comes from its length, never from the reader's fixed kind", async () => {
  const fortnight = await snapshotFrom([meter("totalPercentUsed", 20, { mins: 14 * 1440 })]);
  expect(tiles(card(fortnight).limits).map(([h]) => h)).toEqual(["14-day limit, all models"]);
  const month = await snapshotFrom([meter("totalPercentUsed", 20, { mins: 43199 })]);
  expect(tiles(card(month).limits).map(([h]) => h)).toEqual(["Monthly limit, all models"]);
});

// #310 R1 B1. The server binds equal readings of one length to the LATER reset (bindingWindow), and serves that window's
// line naming that reset. The card must give its statistics and line to that same allowance, not to the first equal tile.
// Real chain: T3 caches → readVendors → envelope → readVendorSnapshot → readVendorsWithHistory → vendorLab → vendorLimits →
// boundLimit → forecastFor, and the same snapshot → /api/usage.
async function served(windows: unknown[]) {
  const s = await snapshotFrom(windows);
  const snap = { observed_at: iso(now - 30_000), vendors: s.vendors };
  const v: any = await readVendorsWithHistory({ queryJSON: async () => [] as any } as any, async () => snap as any, async () => null as any,
    () => ({ scores: null, last: null }) as any, () => now);
  const { lab, limits } = card(v);
  const bound = TL.boundLimit(lab, limits);
  return { v, lab, limits, bound, f: TL.forecastFor(v.vendors.cursor.forecasts[lab.window], bound) };
}
const named = (b: any) => b && [b.head, [...b.ids]];

test("B1: equal readings, different resets: the stats and line go to the allowance the server binds (the later reset)", async () => {
  const { v, lab, bound, f } = await served([meter("totalPercentUsed", OWNER, { resetsAt: iso(now + 48 * H) }),
    meter("autoPercentUsed", OWNER, { resetsAt: iso(now + 72 * H) })]);
  expect(api({ vendors: v.vendors }).resets_at).toBe(iso(now + 72 * H));
  expect(lab.reset).toBe(now + 72 * H);
  expect(v.vendors.cursor.forecasts["7d"].current_reset).toBe(iso(now + 72 * H));
  expect(named(bound)).toEqual(["Weekly limit, Grok, Composer & Auto", ["autoPercentUsed"]]);
  expect(f?.cause).not.toBe("rebound");
});

test("B1 mirrored: the plan total resets later, so it is the bound allowance", async () => {
  const { bound, f } = await served([meter("totalPercentUsed", OWNER, { resetsAt: iso(now + 96 * H) }),
    meter("autoPercentUsed", OWNER, { resetsAt: iso(now + 72 * H) })]);
  expect(named(bound)).toEqual(["Weekly limit, all models", ["totalPercentUsed"]]);
  expect(f?.cause).not.toBe("rebound");
});

test("B1 equal reset: the folded tile is bound and carries both source ids", async () => {
  const { bound, f } = await served([meter("totalPercentUsed", OWNER), meter("autoPercentUsed", OWNER)]);
  expect(named(bound)).toEqual(["Weekly limit, Grok, Composer & Auto", ["autoPercentUsed", "totalPercentUsed"]]);
  expect(f?.cause).not.toBe("rebound");
});

test("B1 missing reset: the one with a reset binds; with neither, the first equal tile binds and its line is served as is", async () => {
  const one = await served([meter("totalPercentUsed", OWNER, { resetsAt: null }), meter("autoPercentUsed", OWNER, { resetsAt: iso(now + 72 * H) })]);
  expect(named(one.bound)).toEqual(["Weekly limit, Grok, Composer & Auto", ["autoPercentUsed"]]);
  expect(one.f?.cause).not.toBe("rebound");
  const one2 = await served([meter("totalPercentUsed", OWNER, { resetsAt: iso(now + 72 * H) }), meter("autoPercentUsed", OWNER, { resetsAt: null })]);
  expect(named(one2.bound)).toEqual(["Weekly limit, all models", ["totalPercentUsed"]]);
  expect(one2.f?.cause).not.toBe("rebound");
  const neither = await served([meter("totalPercentUsed", OWNER, { resetsAt: null }), meter("autoPercentUsed", OWNER, { resetsAt: null })]);
  expect(neither.limits.length).toBe(2);
  expect(named(neither.bound)).toEqual(["Weekly limit, all models", ["totalPercentUsed"]]);
  expect(neither.f?.cause).not.toBe("rebound");
});

test("B1: the chart legend names the bound allowance when two are shown; one limit keeps its period", async () => {
  const two = await served([meter("totalPercentUsed", OWNER, { resetsAt: iso(now + 48 * H) }), meter("autoPercentUsed", OWNER, { resetsAt: iso(now + 72 * H) })]);
  expect(TL.chartLegend(two.lab, two.limits, two.bound)).toBe("Tightest limit, Grok, Composer & Auto");
  const folded = await served([meter("totalPercentUsed", OWNER), meter("autoPercentUsed", OWNER)]);
  expect(TL.chartLegend(folded.lab, folded.limits, folded.bound)).toBe("Weekly");
});

// #310 R1 lead verification: resets under a minute apart. The server's bindingWindow orders equal readings by the later
// reset, exactly, whatever order T3 lists them in; the card must bind that same allowance, never the earlier one that
// happens to sit within a minute of the card's reset.
{
  const exact = now + 72 * H, early = exact - 30_000;
  const cases: [string, unknown[], string, string[]][] = [
    ["total first, total 30 s earlier", [meter("totalPercentUsed", OWNER, { resetsAt: iso(early) }), meter("autoPercentUsed", OWNER, { resetsAt: iso(exact) })],
      "Weekly limit, Grok, Composer & Auto", ["autoPercentUsed"]],
    ["auto first, auto 30 s earlier", [meter("autoPercentUsed", OWNER, { resetsAt: iso(early) }), meter("totalPercentUsed", OWNER, { resetsAt: iso(exact) })],
      "Weekly limit, all models", ["totalPercentUsed"]],
    ["total first, auto 30 s earlier", [meter("totalPercentUsed", OWNER, { resetsAt: iso(exact) }), meter("autoPercentUsed", OWNER, { resetsAt: iso(early) })],
      "Weekly limit, all models", ["totalPercentUsed"]],
    ["auto first, total 30 s earlier", [meter("autoPercentUsed", OWNER, { resetsAt: iso(exact) }), meter("totalPercentUsed", OWNER, { resetsAt: iso(early) })],
      "Weekly limit, Grok, Composer & Auto", ["autoPercentUsed"]],
  ];
  for (const [why, windows, head, ids] of cases) test(`B1 sub-minute tie (${why}): the later reset binds, never the tile 30 s earlier`, async () => {
    const { v, lab, limits, bound, f } = await served(windows);
    expect([why, api({ vendors: v.vendors }).resets_at]).toEqual([why, iso(exact)]);
    expect([why, lab.reset]).toEqual([why, exact]);
    expect([why, limits.length]).toEqual([why, 2]);
    expect([why, named(bound)]).toEqual([why, [head, ids]]);
    expect([why, TL.chartLegend(lab, limits, bound)]).toEqual([why, `Tightest limit, ${head.replace(/^Weekly limit, /, "")}`]);
    expect([why, f?.cause]).not.toEqual([why, "rebound"]);
  });
}

// #310 R2 B2. The served line names the reset of the allowance the server bound. When that allowance expires before the
// next read, the page rebinds to the next allowance at its own clock; the old line is that allowance's, even when the
// two resets are under a minute apart, and is withheld until a line for the new one arrives.
{
  const totalReset = now + 10_000, autoReset = now + 40_000, later = now + 20_000;
  const transition = [meter("totalPercentUsed", 90, { resetsAt: iso(totalReset) }), meter("autoPercentUsed", 60, { resetsAt: iso(autoReset) })];
  const at = (v: any, t: number) => {
    const lab = TL.vendorLab("cursor", "Grok Build", v, { ...rng, now: t });
    const limits = TL.vendorLimits(lab, v.vendors.cursor, t);
    return { lab, limits, bound: TL.boundLimit(lab, limits) };
  };
  const line = (reset: number | null) => ({ method: "hour-of-week", points: [{ at: iso(now), pct: 1 }], current_reset: reset === null ? null : iso(reset) });

  test("B2: an allowance that resets 30 s before the next one keeps its line to itself after the page rebinds", async () => {
    const { v, bound: first, f: servedLine } = await served(transition);
    expect(v.vendors.cursor.forecasts["7d"].current_reset).toBe(iso(totalReset));
    expect(named(first)).toEqual(["Weekly limit, all models", ["totalPercentUsed"]]);
    expect(servedLine?.cause).not.toBe("rebound");
    // Rerender at 03:00:20 with the same payload: the plan total has reset, auto (60%) is bound now.
    const { lab, limits, bound } = at(v, later);
    expect(lab.used).toBe(60);
    expect(named(bound)).toEqual(["Weekly limit, Grok, Composer & Auto", ["autoPercentUsed"]]);
    expect(bound.m.reset_at).toBe(iso(autoReset));
    expect(TL.chartLegend(lab, limits, bound)).toBe("Tightest limit, Grok, Composer & Auto");
    expect(TL.forecastFor(v.vendors.cursor.forecasts["7d"], bound)).toMatchObject({ points: null, cause: "rebound" });
    // A prediction-shaped line made for the expired total is withheld too, not relabelled.
    const old = line(totalReset);
    const f = TL.forecastFor(old, bound);
    expect(f).not.toBe(old);
    expect(f).toMatchObject({ points: null, cause: "rebound" });
  });

  test("B2: a line made for the bound allowance's exact reset is served as is", async () => {
    const { v } = await served(transition);
    const { bound } = at(v, later);
    const mine = line(autoReset);
    expect(TL.forecastFor(mine, bound)).toBe(mine);
    // One millisecond off is another reset.
    expect(TL.forecastFor(line(autoReset - 1), bound)).toMatchObject({ points: null, cause: "rebound" });
  });

  test("B2: a line with no reset, or an older server's, is served as is; a bound meter with no reset cannot claim a line", async () => {
    const { v } = await served(transition);
    const { bound } = at(v, later);
    const none = line(null);
    expect(TL.forecastFor(none, bound)).toBe(none);
    const older = { method: "hour-of-week", points: [{ at: iso(now), pct: 1 }] };
    expect(TL.forecastFor(older, bound)).toBe(older);
    expect(TL.forecastFor(null, bound)).toBe(null);
    const unknown = { ...bound, m: { ...bound.m, reset_at: null } };
    expect(TL.forecastFor(line(autoReset), unknown)).toMatchObject({ points: null, cause: "rebound", reason: expect.stringContaining("which of this card's allowances") });
    expect(TL.forecastFor(line(autoReset), null)).toMatchObject({ points: null, cause: "rebound", reason: expect.stringContaining("cannot tell") });
  });
}
