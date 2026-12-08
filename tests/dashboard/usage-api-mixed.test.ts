import { overviewSource } from "../../src/dashboard/overview-source";
// Review #302 B4: GET /api/usage picks each Antigravity window from the same source as the card (overview.js), through
// the real M4 writer, envelope, snapshot reader and schema-1 handler. Synthetic fixtures only.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { createHandler } from "../../src/dashboard/server";
import { readVendorSnapshot } from "../../src/dashboard/vendors";
import { envelope } from "../../src/usage/vendor-transfer";
import { vendorReading } from "../../src/usage/vendors";

const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), context);
const TL = context.TL;
const M = 60_000, H = 60 * M, now = Date.now(), at = (t: number) => new Date(t).toISOString();
const rng = { now, T0: now - 24 * H, T1: now + 72 * H };
const KEYS = { weekly: ["7d", "weekly"], five_hour: ["5h", "five"] } as const;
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

async function both(pool: "gemini" | "other", key: Key, agyWindow: keyof typeof AGY, age: keyof typeof AGE, sent: keyof typeof SENT,
  hand: object | null = null) {
  const [window, cardKey] = KEYS[key];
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
  const card = TL.vendorLab("antigravity", "Antigravity", { agy_quota: agy, vendors, hand_reading: hand }, rng);
  const h = createHandler({ logins: ["fixture"], origin: "https://fixture.test", secret: "synthetic", path: "/nonexistent/state.json",
    events: "/nonexistent/events.jsonl", hub: { observations: async () => [], catalog: async () => [] } as any, ch: { queryJSON: async () => [] },
    vendors: async () => ({ vendors }) as any, handReading: async () => hand as any, agyQuota: async () => agy as any });
  const res = await h(new Request("https://fixture.test/api/usage", { headers: { "Tailscale-User-Login": "fixture" } }));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.schema).toBe(1);
  return { card, api: body.labs[2], cardKey, window };
}

const current = (m: any) => m && m.left !== null && !m.old;
const ms = (s: string | null) => (s === null ? NaN : Date.parse(s));

test("B4: a window agy did not report, or one past its refresh, takes the current transfer value in /api/usage too", async () => {
  for (const pool of ["gemini", "other"] as const) for (const key of ["weekly", "five_hour"] as const)
    for (const state of ["missing", "expired"] as const) {
      const { card, api, cardKey } = await both(pool, key, state, "fresh", "current");
      const row = api.pools.find((r: any) => r.id === pool);
      expect([pool, key, state, row[key].used_pct]).toEqual([pool, key, state, 85]);
      expect(card.pools[0][cardKey]).toMatchObject({ left: 15, via: "T3 Code" });
      // The pool and the lab are the tighter window, and they carry that window's own read time and reset.
      expect(row).toMatchObject({ used_pct: 85, resets_at: at(now + H) });
      expect(api).toMatchObject({ used_pct: 85, resets_at: at(now + H), stale: false, source: "live" });
      expect(ms(api.read_at)).toBe(card.pools[0][cardKey].at);
    }
});

test("B4: card and /api/usage agree on every window for each agy state, agy age and transfer state", async () => {
  let compared = 0;
  for (const pool of ["gemini", "other"] as const) for (const key of ["weekly", "five_hour"] as const)
    for (const agyWindow of Object.keys(AGY) as (keyof typeof AGY)[]) for (const age of Object.keys(AGE) as (keyof typeof AGE)[])
      for (const sent of Object.keys(SENT) as (keyof typeof SENT)[]) {
        if (age === "absent" && agyWindow !== "numeric") continue; // no agy file: its window state does not exist
        const { card, api, cardKey } = await both(pool, key, agyWindow, age, sent);
        const label = [pool, key, agyWindow, age, sent].join(" ");
        const cardPool = card.pools?.find((p: any) => p.poolId === pool);
        const row = api.pools.find((r: any) => r.id === pool);
        if (!card.auto || card.used === null) {
          // Nothing automatic is current on the card: the summary has no automatic value either.
          expect([label, api.used_pct]).toEqual([label, null]);
          compared++;
          continue;
        }
        for (const [k, ck] of [["weekly", "weekly"], ["five_hour", "five"]] as const) {
          const m = cardPool[ck];
          expect([label, k, row[k].used_pct]).toEqual([label, k, current(m) ? Math.round((100 - m.left) * 1000) / 1000 : null]);
          expect([label, k, row[k].off ?? null]).toEqual([label, k, (!m.old && m.off) || null]);
          if (current(m)) expect([label, k, ms(row[k].resets_at)]).toEqual([label, k, m.reset]);
        }
        expect([label, row.used_pct]).toEqual([label, cardPool.used]);
        expect([label, api.used_pct]).toEqual([label, card.used]);
        const binding = [cardPool.weekly, cardPool.five].filter(current).sort((a: any, b: any) => a.left - b.left)[0];
        expect([label, ms(api.read_at)]).toEqual([label, binding.at]);
        compared++;
      }
  expect(compared).toBe(2 * 2 * (5 * 2 + 1) * 5);
});

test("B4: a hand reading keeps its place: live automatic windows win, and it fills in when none is current", async () => {
  const hand = (age: number) => ({ read_at: at(now - age), pools: { gemini: { weekly_left: 30, five_hour_left: 40 }, other: { weekly_left: 30, five_hour_left: 40 } } });
  // A current transfer window wins over a hand reading, older or newer, on the card and in the summary alike.
  for (const handAge of [20 * H, 30 * M]) {
    const { card, api } = await both("gemini", "weekly", "missing", "old", "current", hand(handAge));
    expect([handAge, card.used, api.used_pct, api.source]).toEqual([handAge, 85, 85, "live"]);
  }
  // agy's fresh read wins over a newer hand reading.
  const fresh = await both("gemini", "weekly", "numeric", "fresh", "none", hand(M));
  expect([fresh.card.used, fresh.api.used_pct, fresh.api.source]).toEqual([30, 30, "live"]);
  // Nothing automatic is current and the hand reading is newer: both show the hand reading's binding 70.
  const newer = await both("gemini", "weekly", "numeric", "old", "none", hand(30 * M));
  expect([newer.card.hand, newer.card.pools[0].used, newer.api.used_pct, newer.api.source]).toEqual([true, 70, 70, "hand"]);
  // Nothing automatic is current and agy's aged read is the newer: the card shows that read with its age and counts
  // nothing; the summary, which reports only current values, keeps the hand reading's still-current windows.
  const older = await both("gemini", "weekly", "numeric", "old", "none", hand(20 * H));
  expect([older.card.auto, older.card.used, older.api.used_pct, older.api.source]).toEqual([true, null, 70, "hand"]);
});
