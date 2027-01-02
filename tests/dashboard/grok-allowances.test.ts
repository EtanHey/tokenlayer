// Grok billing windows pass through the collector, snapshot and menu-bar summary.
import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readVendors } from "../../src/usage/vendors";
import { envelope } from "../../src/usage/vendor-transfer";
import { readVendorSnapshot } from "../../src/dashboard/vendors";
import { usageSummary } from "../../src/dashboard/usage-api";

const H = 3_600_000, D = 24 * H;
const now = Math.floor(Date.now() / H) * H;
const iso = (t: number) => new Date(t).toISOString();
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
const api = (v: any) => usageSummary({ now, accounts: null, burn: null, resets: () => undefined, routing: null, vendors: v.vendors, hand: null })
  .labs.find((l: any) => l.id === "cursor") as any;

test("equal weekly totals retain both source windows in the summary", async () => {
  const v = await snapshotFrom([meter("totalPercentUsed", OWNER), meter("autoPercentUsed", OWNER)]);
  const a = api(v);
  expect(a.windows.map((w: any) => [w.id, w.used_pct, w.window])).toEqual([["totalPercentUsed", OWNER, "7d"], ["autoPercentUsed", OWNER, "7d"]]);
  expect(a.used_pct).toBe(OWNER);
  expect(a.resets_at).toBe(iso(cycleEnd));
});

test("a sole plan total stays the only reported window", async () => {
  const v = await snapshotFrom([meter("totalPercentUsed", 41.5)]);
  expect(api(v).windows.map((w: any) => [w.id, w.used_pct])).toEqual([["totalPercentUsed", 41.5]]);
});

test("the transfer preserves distinct raw values, resets and billing periods", async () => {
  const v = await snapshotFrom([meter("totalPercentUsed", 59.61), meter("autoPercentUsed", 59.6, { resetsAt: null }),
    meter("apiPercentUsed", 0, { mins: 43200, resetsAt: iso(cycleEnd + D) })]);
  expect(api(v).windows.map((w: any) => [w.id, w.used_pct, w.resets_at, w.window])).toEqual([
    ["totalPercentUsed", 59.61, iso(cycleEnd), "7d"], ["autoPercentUsed", 59.6, null, "7d"],
    ["apiPercentUsed", 0, iso(cycleEnd + D), "30d"],
  ]);
});

test("old Grok readings are stale, not zero", async () => {
  const v = await snapshotFrom([meter("totalPercentUsed", OWNER), meter("autoPercentUsed", OWNER)], iso(now - 3 * H));
  expect(api(v)).toMatchObject({ stale: true, used_pct: null });
});

test("billing periods follow duration", async () => {
  for (const [mins, window] of [[14 * 1440, "14d"], [43199, "43199m"]] as const) {
    const v = await snapshotFrom([meter("totalPercentUsed", 20, { mins })]);
    expect(v.vendors.cursor.windows?.[0]?.window).toBe(window);
  }
});

test("the snapshot binds the tightest Grok allowance until its reset, then selects the next", async () => {
  for (const hours of [2, -1]) {
    const v = await snapshotFrom([meter("totalPercentUsed", 23), meter("autoPercentUsed", 60, { resetsAt: iso(now + hours * H) })]);
    expect(v.vendors.cursor).toMatchObject(hours > 0
      ? { pct: 60, resets_at: iso(now + 2 * H) } : { pct: 23, resets_at: iso(cycleEnd) });
  }
});

test("equal readings bind to the later reset", async () => {
  const v = await snapshotFrom([meter("totalPercentUsed", OWNER, { resetsAt: iso(now + 48 * H) }),
    meter("autoPercentUsed", OWNER, { resetsAt: iso(now + 72 * H) })]);
  expect(api(v).resets_at).toBe(iso(now + 72 * H));
  for (const [total, auto, expected] of [[96, 72, 96], [null, 72, 72], [72, null, 72], [null, null, null]] as const) {
    const reset = (hours: number | null) => hours === null ? null : iso(now + hours * H);
    const snapshot = await snapshotFrom([meter("totalPercentUsed", OWNER, { resetsAt: reset(total) }),
      meter("autoPercentUsed", OWNER, { resetsAt: reset(auto) })]);
    expect(api(snapshot).resets_at).toBe(reset(expected));
  }
});

{
  const exact = now + 72 * H, early = exact - 30_000;
  const cases: [string, unknown[]][] = [
    ["total first, total 30 s earlier", [meter("totalPercentUsed", OWNER, { resetsAt: iso(early) }), meter("autoPercentUsed", OWNER, { resetsAt: iso(exact) })]],
    ["auto first, auto 30 s earlier", [meter("autoPercentUsed", OWNER, { resetsAt: iso(early) }), meter("totalPercentUsed", OWNER, { resetsAt: iso(exact) })]],
    ["total first, auto 30 s earlier", [meter("totalPercentUsed", OWNER, { resetsAt: iso(exact) }), meter("autoPercentUsed", OWNER, { resetsAt: iso(early) })]],
    ["auto first, total 30 s earlier", [meter("autoPercentUsed", OWNER, { resetsAt: iso(exact) }), meter("totalPercentUsed", OWNER, { resetsAt: iso(early) })]],
  ];
  for (const [why, windows] of cases) test(`B1 sub-minute tie (${why}): the later reset binds`, async () => {
    const v = await snapshotFrom(windows);
    expect([why, api(v).resets_at]).toEqual([why, iso(exact)]);
  });
}
