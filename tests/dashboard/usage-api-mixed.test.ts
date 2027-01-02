// Exercise the schema-1 handler with synthetic M4 transfers, agy quotas and hand readings.
import { expect, test } from "bun:test";
import { createHandler } from "../../src/dashboard/server";
import { readVendorSnapshot } from "../../src/dashboard/vendors";
import { envelope } from "../../src/usage/vendor-transfer";
import { vendorReading } from "../../src/usage/vendors";

const M = 60_000, H = 60 * M, now = Date.now(), at = (t: number) => new Date(t).toISOString();
const KEYS = { weekly: "7d", five_hour: "5h" } as const;
type Key = keyof typeof KEYS;

/** agy's reading of one window: numeric, a genuine 0, explicitly off, not reported, or past its refresh. */
const AGY = {
  numeric: () => ({ left_pct: 70, refreshes_at: at(now + 3 * H) }),
  zero: () => ({ left_pct: 0, refreshes_at: at(now + 3 * H) }),
  off: () => ({ left_pct: null, refreshes_at: null, off: "unknown" }),
  missing: () => ({ left_pct: null, refreshes_at: null }),
  expired: () => ({ left_pct: 40, refreshes_at: at(now - M) }),
};
/** How old agy's whole reading is: fresh (5 min), old (45 min, past the 30 min limit), or no agy file at all. */
const AGE = { fresh: 5 * M, old: 45 * M, absent: NaN };
/** The M4 transfer's copy of the same window (T3 Code's agy read): current, reset already, read in the future, too old, none. */
const SENT = { current: { obs: -M, reset: H }, expired: { obs: -M, reset: -M }, future: { obs: 5 * M, reset: H },
  old: { obs: -15 * M, reset: H }, none: null };

async function summary(pool: "gemini" | "other", key: Key, agyWindow: keyof typeof AGY, age: keyof typeof AGE, sent: keyof typeof SENT,
  hand: object | null = null) {
  const window = KEYS[key];
  const sibling: Key = key === "weekly" ? "five_hour" : "weekly";
  const p: any = { id: pool, label: pool, models: [], [sibling]: { left_pct: 90, refreshes_at: at(now + 2 * H) }, [key]: AGY[agyWindow]() };
  const read = now - AGE[age];
  const agy = Number.isNaN(read) ? null : { read_at: at(read), attempted_at: at(read), last_error: null, pools: [p] };
  const s = SENT[sent];
  const vendors = await (async () => {
    if (!s) return {};
    const cache = { driver: "antigravity", instanceId: "antigravity", usageLimits: { checkedAt: at(now + s.obs), windows: [{
      id: `${pool === "gemini" ? "gemini" : "3p"}-${window === "7d" ? "weekly" : "5h"}`, usedPercent: 85,
      windowDurationMins: window === "7d" ? 10080 : 300, resetsAt: at(now + s.reset) }] } };
    const snap = await readVendorSnapshot(async () => ({ text: JSON.stringify(envelope({ antigravity: vendorReading(cache, now) }, now)), mtimeMs: now }), now);
    if ("error" in snap) throw Error(String(snap.error));
    return snap.vendors;
  })();
  const h = createHandler({ logins: ["fixture"], origin: "https://fixture.test", secret: "synthetic", path: "/nonexistent/state.json",
    events: "/nonexistent/events.jsonl", hub: { observations: async () => [], catalog: async () => [] } as any, ch: { queryJSON: async () => [] },
    vendors: async () => ({ vendors }) as any, handReading: async () => hand as any, agyQuota: async () => agy as any });
  const res = await h(new Request("https://fixture.test/api/usage", { headers: { "Tailscale-User-Login": "fixture" } }));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.schema).toBe(1);
  return body.labs[2];
}

const ms = (s: string | null) => (s === null ? NaN : Date.parse(s));

test("B4: a window agy did not report, or one past its refresh, takes the current transfer value in /api/usage", async () => {
  for (const pool of ["gemini", "other"] as const) for (const key of ["weekly", "five_hour"] as const)
    for (const state of ["missing", "expired"] as const) {
      const api = await summary(pool, key, state, "fresh", "current");
      const row = api.pools.find((r: any) => r.id === pool);
      expect([pool, key, state, row[key].used_pct]).toEqual([pool, key, state, 85]);
      // The pool and the lab are the tighter window, and they carry that window's own read time and reset.
      expect(row).toMatchObject({ used_pct: 85, resets_at: at(now + H) });
      expect(api).toMatchObject({ used_pct: 85, resets_at: at(now + H), stale: false, source: "live" });
      expect(ms(api.read_at)).toBe(now - M);
    }
});

test("B4: /api/usage selects each window by agy state, age and transfer freshness", async () => {
  let compared = 0;
  for (const pool of ["gemini", "other"] as const) for (const key of ["weekly", "five_hour"] as const)
    for (const agyWindow of Object.keys(AGY) as (keyof typeof AGY)[]) for (const age of Object.keys(AGE) as (keyof typeof AGE)[])
      for (const sent of Object.keys(SENT) as (keyof typeof SENT)[]) {
        if (age === "absent" && agyWindow !== "numeric") continue; // no agy file: its window state does not exist
        const api = await summary(pool, key, agyWindow, age, sent);
        const label = [pool, key, agyWindow, age, sent].join(" ");
        // Fresh agy supplies the sibling and any usable target, including an explicit off.
        const fresh = age === "fresh";
        const own = fresh && (agyWindow === "numeric" || agyWindow === "zero" || agyWindow === "off");
        const transfer = !own && sent === "current";
        const target = transfer ? 85 : own && agyWindow === "numeric" ? 30 : own && agyWindow === "zero" ? 100 : null;
        const sibling = key === "weekly" ? "five_hour" : "weekly";
        const binding = target ?? (fresh ? 10 : null);
        expect([label, api.used_pct]).toEqual([label, binding]);
        if (binding !== null) {
          const row = api.pools.find((r: any) => r.id === pool);
          expect([label, row.used_pct, row[key].used_pct, row[sibling].used_pct])
            .toEqual([label, binding, target, fresh ? 10 : null]);
          expect(row[key].off ?? null).toBe(own && agyWindow === "off" ? "unknown" : null);
          expect(row[sibling].off ?? null).toBeNull();
          if (target !== null) expect(ms(row[key].resets_at)).toBe(now + (transfer ? H : 3 * H));
          if (fresh) expect(ms(row[sibling].resets_at)).toBe(now + 2 * H);
          expect(ms(api.read_at)).toBe(now - (transfer ? M : 5 * M));
        }
        compared++;
      }
  expect(compared).toBe(2 * 2 * (5 * 2 + 1) * 5);
});

test("B4: a hand reading keeps its place: live automatic windows win, and it fills in when none is current", async () => {
  const hand = (age: number) => ({ read_at: at(now - age), pools: { gemini: { weekly_left: 30, five_hour_left: 40 }, other: { weekly_left: 30, five_hour_left: 40 } } });
  for (const handAge of [20 * H, 30 * M]) {
    const api = await summary("gemini", "weekly", "missing", "old", "current", hand(handAge));
    expect([handAge, api.used_pct, api.source]).toEqual([handAge, 85, "live"]);
  }
  // agy's fresh read wins over a newer hand reading.
  const fresh = await summary("gemini", "weekly", "numeric", "fresh", "none", hand(M));
  expect(fresh).toMatchObject({ used_pct: 30, source: "live" });
  for (const age of [30 * M, 20 * H]) {
    const fallback = await summary("gemini", "weekly", "numeric", "old", "none", hand(age));
    expect(fallback).toMatchObject({ used_pct: 70, source: "hand" });
  }
});
