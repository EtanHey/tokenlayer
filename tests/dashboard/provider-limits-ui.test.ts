import { overviewSource } from "../../src/dashboard/overview-source";
// Cut B in the page's own code (src/dashboard/overview.js in a vm, no DOM): the windows that crossed the transfer become
// the provider's own limit columns, labelled by their period, with no Fable column and a reported 0% shown as a reading.
// The chain is real: T3-shaped caches → readVendors → envelope → readVendorSnapshot → vendorLab → vendorLimits.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { readVendors } from "../../src/usage/vendors";
import { envelope } from "../../src/usage/vendor-transfer";
import { readVendorSnapshot } from "../../src/dashboard/vendors";

const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), context);
const TL = context.TL;
const H = 3_600_000, D = 24 * H;
const now = Math.floor(Date.now() / H) * H;
const iso = (t: number) => new Date(t).toISOString();
const rng = { now, T0: now - 8 * D, T1: now + 7 * D };

async function snapshotFrom(caches: Record<string, unknown>) {
  const dir = await mkdtemp(join(tmpdir(), "tl-limits-ui-"));
  try {
    for (const [file, c] of Object.entries(caches)) await writeFile(join(dir, file), JSON.stringify(c));
    const v = await readVendors(dir, now);
    const s = await readVendorSnapshot(async () => ({ text: JSON.stringify(envelope(v, now)), mtimeMs: now }), now);
    if ("error" in s) throw Error(s.error);
    return { vendors: s.vendors };
  } finally { await rm(dir, { recursive: true, force: true }); }
}
const table = (id: string, name: string, v: any) => {
  const lab = TL.vendorLab(id, name, v, rng);
  return { lab, limits: TL.vendorLimits(lab, v.vendors[id], now).map((l: any) => [l.head, l.m.pct, l.m.state]) };
};

test("Codex: monthly credit, weekly (a genuine 0%) and 5-hour columns, longest first, no Fable column", async () => {
  const v = await snapshotFrom({ "codex.json": { driver: "codex", instanceId: "codex", usageLimits: { checkedAt: iso(now - 30_000), windows: [
    { id: "primary", kind: "session", usedPercent: 41, resetsAt: iso(now + 2 * H), windowDurationMins: 300 },
    { id: "secondary", kind: "weekly", usedPercent: 0, resetsAt: iso(now + 5 * D), windowDurationMins: 10080 },
    { id: "individual", kind: "monthly", usedPercent: 12, resetsAt: iso(now + 20 * D) },
  ] } } });
  const { lab, limits } = table("codex", "Codex", v);
  expect(limits).toEqual([["Monthly credit limit", 12, "fresh"], ["Weekly limit", 0, "fresh"], ["5-hour limit", 41, "fresh"]]);
  expect(limits.map(([h]: string[]) => h).join(" ")).not.toMatch(/Fable/);
  expect(lab.used).toBe(41);
  expect(TL.windowWords(lab)).toBe("in this 5-hour window");
});

test("Grok Build: three monthly billing-cycle meters, each named, the headline said as this month", async () => {
  const meter = (id: string, usedPercent: number) => ({ id, kind: "monthly", usedPercent, resetsAt: iso(now + 11 * D), windowDurationMins: 43200 });
  const v = await snapshotFrom({ "cursor.json": { driver: "cursor", instanceId: "cursor", usageLimits: { checkedAt: iso(now - 30_000),
    windows: [meter("totalPercentUsed", 23), meter("autoPercentUsed", 9), meter("apiPercentUsed", 0)] } } });
  expect(v.vendors.cursor.name).toBe("Grok Build");
  const { lab, limits } = table("cursor", "Grok Build", v);
  expect(limits).toEqual([["Monthly limit, all models", 23, "fresh"], ["Monthly limit, Grok, Composer & Auto", 9, "fresh"],
    ["Monthly limit, other models", 0, "fresh"]]);
  expect(TL.windowWords(lab)).toBe("this month");
});

test("a window past its own reset is unread since; a stale reading keeps its columns with no number", async () => {
  const windows = [
    { id: "primary", kind: "session", window: "5h", pct: 100, resets_at: iso(now - 60_000) },
    { id: "secondary", kind: "weekly", window: "7d", pct: 30, resets_at: iso(now + 3 * D) },
  ];
  const fresh = { vendors: { codex: { name: "Codex", pct: 30, window: "7d", kind: "weekly", resets_at: iso(now + 3 * D), observed_at: iso(now - 60_000),
    stale: false, stale_reason: null, windows } } };
  expect(table("codex", "Codex", fresh).limits).toEqual([["Weekly limit", 30, "fresh"], ["5-hour limit", null, "reset-since"]]);
  const stale = { vendors: { codex: { ...fresh.vendors.codex, observed_at: iso(now - 3 * H), stale: true, stale_reason: "No reading for 3 h (limit 10 min)" } } };
  // A window past its reset says so even when the reading is also old; the other windows are not current.
  expect(table("codex", "Codex", stale).limits).toEqual([["Weekly limit", null, "not-current"], ["5-hour limit", null, "reset-since"]]);
});

test("an old single-window snapshot shows its one limit by its own length; nothing read at all is one unlabelled limit", () => {
  const old = { vendors: { cursor: { name: "Grok Build", pct: 12, window: "30d", resets_at: iso(now + 9 * D), observed_at: iso(now - 60_000), stale: false, stale_reason: null } } };
  expect(table("cursor", "Grok Build", old).limits).toEqual([["Monthly limit", 12, "fresh"]]);
  const weekly = { vendors: { codex: { name: "Codex", pct: 36, window: "7d", resets_at: iso(now + 2 * D), observed_at: iso(now - 60_000), stale: false, stale_reason: null } } };
  expect(table("codex", "Codex", weekly).limits).toEqual([["Weekly limit", 36, "fresh"]]);
  const none = { vendors: { codex: { name: "Codex", pct: null, window: null, resets_at: null, observed_at: null, stale: true, stale_reason: "No usage reading available" } } };
  expect(table("codex", "Codex", none).limits).toEqual([["Usage limit", null, "not-current"]]);
});

test("the page knows three quota providers by the names a person sees", () => {
  const v = TL.vendorsFromTools({ m4: { generated_at: iso(now) }, rows: [] }, now);
  expect(Object.keys(v.vendors)).toEqual(["codex", "cursor", "antigravity"]);
  expect(Object.values(v.vendors).map((x: any) => x.name)).toEqual(["Codex", "Grok Build", "Antigravity"]);
});
