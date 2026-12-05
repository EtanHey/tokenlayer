// #300 lead verification: Grok Build reports several allowances of the same length (all "30d") that can reset at
// different times. History stores only the binding allowance's readings, by length. Through the real /api/vendors
// handler and snapshot reader (synthetic transfer and rows only), each line must belong to the meter the card shows,
// or abstain when that cannot be known. No attribution is guessed and no schema changes.
import { expect, test } from "bun:test";
import { createHandler } from "../../src/dashboard/server";
import { readVendorSnapshot } from "../../src/dashboard/vendors";
import { envelope } from "../../src/usage/vendor-transfer";
import { fakeHub } from "../fable/fixtures";

const H = 3_600_000, D = 24 * H, iso = (t: number) => new Date(t).toISOString();

/** The handler at `now`, its M4 transfer carrying `windows`, its history the binding allowance's readings at `reset`. */
async function vendorsAt(o: { now: number; windows: Record<string, unknown>[]; codexWindows?: Record<string, unknown>[];
  history: { vendor: string; window: string; reset: number; pct: [number, number] }[] }) {
  const { now } = o;
  const rows = o.history.flatMap(h => [3, 1 / 60].map((back, i) => ({ vendor: h.vendor, window: h.window, at: now - back * H, pct: h.pct[i], reset: h.reset })));
  const ch = { queryJSON: async (sql: string) => (sql.includes("lagInFrame") ? rows : []) as any };
  const meter = (windows: Record<string, unknown>[]) => ({ pct: 0, window: "30d", observed_at: iso(now - 60_000), stale: false, windows });
  const transfer = envelope({ cursor: meter(o.windows), ...(o.codexWindows ? { codex: { ...meter(o.codexWindows), window: "5h" } } : {}) } as any, now);
  const h = createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "fixture", hub: fakeHub() as never,
    path: "/nonexistent-vendor-allowance/state.json", ch: ch as any, handReading: async () => null, agyQuota: async () => null,
    forecastScores: () => ({ scores: null, last: null }) as any,
    vendorSnapshot: () => readVendorSnapshot(async () => ({ text: JSON.stringify(transfer), mtimeMs: now }), now) } as any);
  const res = await h(new Request("https://dash.test/api/vendors", { headers: { "Tailscale-User-Login": "owner" } }));
  expect(res.status).toBe(200);
  return (await res.json()) as any;
}
const grok = (now: number, autoReset: number, autoPct = 60) => [
  { id: "totalPercentUsed", kind: "monthly", window: "30d", pct: 23, resets_at: iso(now + 11 * D) },
  { id: "autoPercentUsed", kind: "monthly", window: "30d", pct: autoPct, resets_at: iso(autoReset) },
  { id: "apiPercentUsed", kind: "monthly", window: "30d", pct: 0, resets_at: iso(now + 11 * D) },
];
const end = (r: any) => Math.max(...r.points.map((p: any) => p.t));

test("two 30-day allowances resetting apart: the line is the binding one's, bounded by its own reset, and names it", async () => {
  const now = Date.now();
  const v = await vendorsAt({ now, windows: grok(now, now + 2 * H), history: [{ vendor: "cursor", window: "30d", reset: now + 2 * H, pct: [55, 60] }] });
  const c = v.vendors.cursor;
  // The tightest allowance binds: "Cursor Models" at 60%, resetting in 2 h, not the 11-day "Overall".
  expect(c).toMatchObject({ pct: 60, window: "30d", resets_at: iso(now + 2 * H) });
  const f = c.forecasts["30d"];
  // Behaviour first (it fails on its own before the field below existed): a line, stopping at the 2 h reset.
  expect({ cause: f.rough.cause ?? null, end: f.rough.points ? end(f.rough) : null }).toEqual({ cause: null, end: now + 2 * H });
  expect(f.rough.stop.why).toBe("reset");
  expect(f.current_reset).toBe(iso(now + 2 * H));
});

test("history from the 11-day allowance while the 2-hour one binds: not this meter's cycle, no line", async () => {
  const now = Date.now();
  const v = await vendorsAt({ now, windows: grok(now, now + 2 * H), history: [{ vendor: "cursor", window: "30d", reset: now + 11 * D, pct: [20, 23] }] });
  const f = v.vendors.cursor.forecasts["30d"];
  // Not "All models"' 11-day line drawn for the 2-hour meter.
  expect({ cause: f.rough.cause ?? null, end: f.rough.points ? end(f.rough) : null }).toEqual({ cause: "reset-mismatch", end: null });
  expect(f.current_reset).toBe(iso(now + 2 * H));
});

test("after the binding allowance resets the server rebinds: the old allowance's readings give no line for the new one", async () => {
  const now = Date.now();
  // "Cursor Models" reset 30 s ago, just after its last reading; its readings are all history has.
  const v = await vendorsAt({ now, windows: grok(now, now - 30_000), history: [{ vendor: "cursor", window: "30d", reset: now - 30_000, pct: [55, 60] }] });
  const c = v.vendors.cursor;
  expect(c).toMatchObject({ pct: 23, resets_at: iso(now + 11 * D) });
  const f = c.forecasts["30d"];
  expect(f.rough.points).toBeNull();
  expect(f.rough.cause).toBe("past-reset");
  expect(f.points).toBeNull();
  expect(f.current_reset).toBe(iso(now + 11 * D));
});

test("a non-binding length shared by allowances with different resets: no line is said to be either meter's", async () => {
  const now = Date.now();
  const codexWindows = [
    { id: "primary", kind: "session", window: "5h", pct: 80, resets_at: iso(now + 2 * H) },
    { id: "secondary", kind: "weekly", window: "7d", pct: 30, resets_at: iso(now + 5 * D) },
    // A credit allowance on its own 7-day cycle, out of step with the weekly limit.
    { id: "individual", kind: "other", window: "7d", pct: 10, resets_at: iso(now + 2 * D) },
  ];
  const v = await vendorsAt({ now, windows: grok(now, now + 2 * H), codexWindows,
    history: [{ vendor: "codex", window: "7d", reset: now + 5 * D, pct: [20, 30] }, { vendor: "codex", window: "5h", reset: now + 2 * H, pct: [70, 80] }] });
  const f = v.vendors.codex.forecasts;
  expect(f["7d"]).toMatchObject({ points: null, cause: "ambiguous-allowance", current_reset: null, rough: { points: null, cause: "ambiguous-allowance" } });
  // The binding 5-hour line is unaffected and names its reset.
  expect(f["5h"].current_reset).toBe(iso(now + 2 * H));
  // Two allowances of one length resetting together (within a minute) are one cycle: a line is allowed.
  const same = await vendorsAt({ now, windows: grok(now, now + 2 * H), history: [{ vendor: "codex", window: "7d", reset: now + 5 * D, pct: [20, 30] }],
    codexWindows: codexWindows.map(w => w.id === "individual" ? { ...w, resets_at: iso(now + 5 * D + 30_000) } : w) });
  expect(same.vendors.codex.forecasts["7d"].current_reset).toBe(iso(now + 5 * D));
  expect(same.vendors.codex.forecasts["7d"].rough.points).not.toBeNull();
});
