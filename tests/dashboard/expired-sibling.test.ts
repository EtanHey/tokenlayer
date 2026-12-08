import { overviewSource } from "../../src/dashboard/overview-source";
// A window past its own reset must not hide a current sibling. Codex's T3 cache, read fresh, holds an expired 92% 5-hour
// window and a current weekly window at a genuine 0% used. Every hop must show the weekly reading as current:
// collection (readVendors) → snapshot feed (envelope → readVendorSnapshot) and usage.json feed (toolRows →
// vendorsFromTools) → the page's table (vendorLimits) and the menu-bar response (usageSummary).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { readVendors } from "../../src/usage/vendors";
import { envelope } from "../../src/usage/vendor-transfer";
import { readVendorSnapshot } from "../../src/dashboard/vendors";
import { toolRows } from "../../src/dashboard/tools";
import { usageSummary } from "../../src/dashboard/usage-api";

const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), context);
const TL = context.TL;
const H = 3_600_000, D = 24 * H;
const now = Math.floor(Date.now() / H) * H;
const iso = (t: number) => new Date(t).toISOString();
const rng = { now, T0: now - 8 * D, T1: now + 7 * D };
const weeklyReset = iso(now + 5 * D);

async function collect(windows: unknown[]) {
  const dir = await mkdtemp(join(tmpdir(), "tl-expired-sibling-"));
  try {
    await writeFile(join(dir, "codex.json"), JSON.stringify({ driver: "codex", instanceId: "codex",
      usageLimits: { checkedAt: iso(now - 30_000), windows } }));
    return await readVendors(dir, now);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
const cache = [
  { id: "primary", kind: "session", usedPercent: 92, resetsAt: iso(now - 60_000), windowDurationMins: 300 },
  { id: "secondary", kind: "weekly", usedPercent: 0, resetsAt: weeklyReset, windowDurationMins: 10080 },
];
const snapshot = async (v: unknown) => {
  const s = await readVendorSnapshot(async () => ({ text: JSON.stringify(envelope(v, now)), mtimeMs: now }), now);
  if ("error" in s) throw Error(s.error);
  return s;
};
const page = (v: any) => {
  const lab = TL.vendorLab("codex", "Codex", v, rng);
  return { used: lab.used, stale: !!lab.stale, words: TL.windowWords(lab),
    limits: TL.vendorLimits(lab, v.vendors.codex, now).map((l: any) => [l.head, l.m.pct, l.m.state]) };
};
const table = [["Weekly limit", 0, "fresh"], ["5-hour limit", null, "reset-since"]];

test("collection binds the current weekly window, not the expired 5-hour one", async () => {
  const v = await collect(cache);
  expect({ pct: v.codex.pct, window: v.codex.window, resets_at: v.codex.resets_at, stale: v.codex.stale })
    .toEqual({ pct: 0, window: "7d", resets_at: weeklyReset, stale: false });
  expect(v.codex.windows.map(w => w.id)).toEqual(["primary", "secondary"]);
});

test("snapshot feed, page and menu bar show the weekly 0% as current", async () => {
  const s = await snapshot(await collect(cache));
  expect({ pct: s.vendors.codex.pct, stale: s.vendors.codex.stale, reason: s.vendors.codex.stale_reason, kind: s.vendors.codex.kind })
    .toEqual({ pct: 0, stale: false, reason: null, kind: "weekly" });
  expect(page(s)).toEqual({ used: 0, stale: false, words: "this week", limits: table });
  const codex = usageSummary({ now, accounts: null, burn: null, resets: () => undefined, routing: null, hand: null,
    vendors: s.vendors as any }).labs.find((l: any) => l.id === "codex") as any;
  expect({ used: codex.used_pct, stale: codex.stale, windows: codex.windows.map((w: any) => [w.id, w.used_pct]) })
    .toEqual({ used: 0, stale: false, windows: [["primary", null], ["secondary", 0]] });
});

test("usage.json feed (the tools fallback) and its page show the weekly 0% as current, with its kind", async () => {
  const v = await collect(cache);
  const rows = toolRows({ m4: { state: "fresh", fetched_at: now, usage: { generated_at: iso(now - 20_000), vendors: v } } as any,
    claude: [], claudeUse: [], now });
  const row = rows.find(r => r.tool === "codex")!;
  expect({ pct: row.pct, mark: row.mark, why: row.why, kind: (row as any).kind }).toEqual({ pct: 0, mark: "OK", why: null, kind: "weekly" });
  expect(page(TL.vendorsFromTools({ m4: { generated_at: iso(now - 20_000) }, rows }, now))).toEqual({ used: 0, stale: false, words: "this week", limits: table });
});

test("an older sender's stale bit, set only because its binding window expired, no longer hides the current sibling", async () => {
  const old = { codex: { pct: 92, window: "5h", resets_at: iso(now - 60_000), observed_at: iso(now - 30_000), stale: true,
    windows: [{ id: "primary", kind: "session", window: "5h", pct: 92, resets_at: iso(now - 60_000) },
      { id: "secondary", kind: "weekly", window: "7d", pct: 0, resets_at: weeklyReset }] } };
  const s = await snapshot(old);
  expect({ pct: s.vendors.codex.pct, stale: s.vendors.codex.stale }).toEqual({ pct: 0, stale: false });
  const rows = toolRows({ m4: { state: "fresh", fetched_at: now, usage: { generated_at: iso(now - 20_000), vendors: old } } as any,
    claude: [], claudeUse: [], now });
  expect(rows.find(r => r.tool === "codex")!.mark).toBe("OK");
});

test("source age still marks the whole reading stale, and every window expired is still stale", async () => {
  const aged = { codex: { pct: 0, window: "7d", resets_at: weeklyReset, observed_at: iso(now - 3 * H), stale: true,
    windows: [{ id: "secondary", kind: "weekly", window: "7d", pct: 0, resets_at: weeklyReset }] } };
  expect((await snapshot(aged)).vendors.codex.stale_reason).toBe("No reading for 3 h (limit 10 min)");
  const v = await collect([{ ...cache[0] }, { ...cache[1], resetsAt: iso(now - 30_000) }]);
  expect(v.codex.stale).toBe(true);
  const s = await snapshot(v);
  expect(s.vendors.codex.stale_reason).toBe("No reading since reset");
  expect(page(s).limits).toEqual([["Weekly limit", null, "reset-since"], ["5-hour limit", null, "reset-since"]]);
});

test("a malformed supplied reset drops that window; an absent reset is still a reading", async () => {
  const v = await collect([{ ...cache[1], resetsAt: "not a time" }, { id: "primary", kind: "session", usedPercent: 0, windowDurationMins: 300 }]);
  expect(v.codex.windows.map(w => [w.id, w.pct, w.resets_at])).toEqual([["primary", 0, null]]);
  expect(v.codex.stale).toBe(false);
});
