import { overviewSource } from "../../src/dashboard/overview-source";
// Each consumer judges a reading at its own clock, which is later than the feed's. A binding window that resets in
// between must give way to a current sibling (page and menu bar); a future reading or file is never OK on either feed;
// a reset the sender supplied but that does not parse is never turned into an undated live reading; and the collector
// applies the transfer's first-occurrence rule and treats a reset at the Unix epoch as a time, not as "missing".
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
const T = Math.floor(Date.now() / H) * H;
const iso = (t: number) => new Date(t).toISOString();

const snapshotAt = async (vendors: unknown, at: number) => {
  const s = await readVendorSnapshot(async () => ({ text: JSON.stringify(envelope(vendors, at)), mtimeMs: at }), at);
  if ("error" in s) throw Error(s.error);
  return s;
};
const summaryAt = (vendors: any, now: number) => usageSummary({ now, accounts: null, burn: null, resets: () => undefined,
  routing: null, hand: null, vendors }).labs.find((l: any) => l.id === "codex") as any;
const pageAt = (v: any, now: number) => {
  const lab = TL.vendorLab("codex", "Codex", v, { now, T0: now - 8 * D, T1: now + 7 * D });
  return { used: lab.used, stale: !!lab.stale, limits: TL.vendorLimits(lab, v.vendors.codex, now).map((l: any) => [l.head, l.m.pct, l.m.state]) };
};
const rows = (vendors: unknown, now: number, generated = now - 20_000) =>
  toolRows({ m4: { state: "fresh", fetched_at: now, usage: { generated_at: iso(generated), vendors } } as any, claude: [], claudeUse: [], now });

// The feed chose the 92% primary at T; it resets at T + 1 s. The consumer reads at T + 1.001 s.
const sent = { codex: { pct: 92, window: "5h", resets_at: iso(T + 1000), observed_at: iso(T - 30_000), stale: false,
  windows: [{ id: "primary", kind: "session", window: "5h", pct: 92, resets_at: iso(T + 1000) },
    { id: "secondary", kind: "weekly", window: "7d", pct: 0, resets_at: iso(T + H) }] } };

test("page: a binding window that resets after the feed read gives way to the current weekly 0%", async () => {
  const s = await snapshotAt(sent, T);
  expect(s.vendors.codex.pct).toBe(92); // the feed's own choice at T
  expect(pageAt(s, T + 1001)).toEqual({ used: 0, stale: false, limits: [["Weekly limit", 0, "fresh"], ["5-hour limit", null, "reset-since"]] });
  // Through the usage.json fallback too.
  const fallback = TL.vendorsFromTools({ m4: { generated_at: iso(T - 20_000) }, rows: rows(sent, T) }, T);
  expect(pageAt(fallback, T + 1001)).toEqual({ used: 0, stale: false, limits: [["Weekly limit", 0, "fresh"], ["5-hour limit", null, "reset-since"]] });
});

test("menu bar: the same snapshot read at a later as_of reports the weekly 0% as the current value", async () => {
  const s = await snapshotAt(sent, T);
  const codex = summaryAt(s.vendors, T + 1001);
  expect({ used: codex.used_pct, stale: codex.stale, resets_at: codex.resets_at, windows: codex.windows.map((w: any) => [w.id, w.used_pct]) })
    .toEqual({ used: 0, stale: false, resets_at: iso(T + H), windows: [["primary", null], ["secondary", 0]] });
  // Age still applies at the later clock: 10 minutes after the reading, nothing is current.
  expect(summaryAt(s.vendors, T - 30_000 + 600_001)).toMatchObject({ used_pct: null, stale: true });
});

test("tools: a reading more than 60 s in the future is never OK, at the snapshot's boundary", async () => {
  const older = (ahead: number) => ({ codex: { pct: 92, window: "5h", resets_at: iso(T - 60_000), observed_at: iso(T + ahead), stale: true,
    windows: [{ id: "primary", kind: "session", window: "5h", pct: 92, resets_at: iso(T - 60_000) },
      { id: "secondary", kind: "weekly", window: "7d", pct: 0, resets_at: iso(T + D) }] } });
  for (const [ahead, ok] of [[60_000, true], [60_001, false], [120_000, false]] as const) {
    const row = rows(older(ahead), T).find(r => r.tool === "codex")!;
    expect({ ahead, mark: row.mark, why: row.why ?? "" }).toEqual({ ahead, mark: ok ? "OK" : "STALE", why: ok ? "" : expect.stringMatching(/future/) });
    const snap = (await snapshotAt(older(ahead), T)).vendors.codex;
    expect({ ahead, stale: snap.stale }).toEqual({ ahead, stale: !ok });
  }
});

test("tools: a usage.json generated more than 60 s in the future is not OK, and its page reading is not live", () => {
  const fresh = { codex: { pct: 0, window: "7d", resets_at: iso(T + D), observed_at: iso(T), stale: false,
    windows: [{ id: "secondary", kind: "weekly", window: "7d", pct: 0, resets_at: iso(T + D) }] } };
  expect(rows(fresh, T, T + 60_000).find(r => r.tool === "codex")!.mark).toBe("OK");
  const ahead = rows(fresh, T, T + 120_000);
  const row = ahead.find(r => r.tool === "codex")!;
  expect(row.mark).toBe("STALE");
  expect(row.why).toMatch(/future/);
  expect(pageAt(TL.vendorsFromTools({ m4: { generated_at: iso(T + 120_000) }, rows: ahead }, T), T).stale).toBe(true);
});

test("a supplied reset that does not parse never becomes an undated live reading; a valid legacy scalar still reads", async () => {
  const bad = { codex: { pct: 92, window: "5h", resets_at: "not a time", observed_at: iso(T - 30_000), stale: false,
    windows: [{ id: "primary", kind: "session", window: "5h", pct: 92, resets_at: "not a time" }] } };
  const s = await snapshotAt(bad, T);
  expect({ pct: s.vendors.codex.pct, stale: s.vendors.codex.stale }).toEqual({ pct: null, stale: true });
  expect(pageAt(s, T).used).toBe(null);
  expect(summaryAt(s.vendors, T).used_pct).toBe(null);
  const row = rows(bad, T).find(r => r.tool === "codex")!;
  expect({ pct: row.pct, mark: row.mark }).toEqual({ pct: null, mark: "UNKNOWN" });
  const legacy = { codex: { pct: 36, window: "7d", resets_at: iso(T + 2 * D), observed_at: iso(T - 30_000), stale: false } };
  expect((await snapshotAt(legacy, T)).vendors.codex).toMatchObject({ pct: 36, stale: false });
  expect(rows(legacy, T).find(r => r.tool === "codex")).toMatchObject({ pct: 36, mark: "OK" });
});

async function collect(windows: unknown[]) {
  const dir = await mkdtemp(join(tmpdir(), "tl-consumer-clock-"));
  try {
    await writeFile(join(dir, "codex.json"), JSON.stringify({ driver: "codex", instanceId: "codex", usageLimits: { checkedAt: iso(T - 30_000), windows } }));
    return (await readVendors(dir, T)).codex;
  } finally { await rm(dir, { recursive: true, force: true }); }
}
test("collection: the first of two same-id windows wins, as at the transfer; a reset at the Unix epoch is a time", async () => {
  const twice = await collect([{ id: "primary", kind: "session", usedPercent: 2, resetsAt: iso(T + H), windowDurationMins: 300 },
    { id: "primary", kind: "session", usedPercent: 92, resetsAt: iso(T + H), windowDurationMins: 300 }]);
  expect({ pct: twice.pct, windows: twice.windows.length }).toEqual({ pct: 2, windows: 1 });
  expect((await snapshotAt({ codex: twice }, T)).vendors.codex.pct).toBe(2);
  const epoch = await collect([{ id: "primary", kind: "session", usedPercent: 92, resetsAt: new Date(0).toISOString(), windowDurationMins: 300 },
    { id: "secondary", kind: "weekly", usedPercent: 0, resetsAt: iso(T + D), windowDurationMins: 10080 }]);
  expect({ pct: epoch.pct, window: epoch.window, stale: epoch.stale }).toEqual({ pct: 0, window: "7d", stale: false });
  expect((await snapshotAt({ codex: epoch }, T)).vendors.codex).toMatchObject({ pct: 0, stale: false });
});
