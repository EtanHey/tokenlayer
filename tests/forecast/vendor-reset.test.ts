// #300 review round 2 through the real vendor reader (readVendorsWithHistory), synthetic snapshot and rows only.
// B1: each vendor meter's rough line is bounded by the reset its current snapshot shows for the same window.
// B2: a failed history read is said as such (with when), distinct from short history or an older server.
import { expect, test } from "bun:test";
import { readVendorsWithHistory } from "../../src/dashboard/vendor-history";

const H = 3_600_000, now = Math.floor(Date.now() / H) * H + 7 * 60_000, iso = (t: number) => new Date(t).toISOString();
const keys = ["codex", "cursor", "antigravity-gemini-weekly", "antigravity-gemini-5h", "antigravity-other-weekly", "antigravity-other-5h"];
const win = (id: string) => id.endsWith("5h") ? "5h" : id === "cursor" ? "monthly" : "7d";

function read(o: { current: number; history: (id: string) => number; fail?: boolean }) {
  const rows = keys.flatMap(vendor => [3, 1 / 60].map((h, i) => ({ vendor, window: win(vendor), at: now - h * H, pct: 10 + i * 10, reset: o.history(vendor) })));
  const ch = { queryJSON: async (sql: string) => {
    if (o.fail) throw Error("synthetic history failure");
    return (sql.includes("lagInFrame") ? rows : []) as any;
  } };
  const snap = { observed_at: iso(now), vendors: Object.fromEntries(["codex", "cursor", "antigravity"].map(id => [id, { name: id, pct: id === "antigravity" ? null : 20,
    observed_at: iso(now - 60_000), resets_at: iso(o.current), window: win(id), stale: false }])) };
  const agy = { read_at: iso(now - 60_000), attempted_at: iso(now - 60_000), pools: ["gemini", "other"].map(id => ({ id, models: [],
    weekly: { left_pct: 80, refreshes_at: iso(o.current) }, five_hour: { left_pct: 80, refreshes_at: iso(o.current) } })) };
  return readVendorsWithHistory(ch as any, async () => snap as any, async () => agy as any, () => ({ scores: null, last: null }) as any, () => now) as Promise<any>;
}
const roughs = (v: any) => [["codex", v.vendors.codex.forecasts["7d"].rough], ["cursor", v.vendors.cursor.forecasts.monthly.rough],
  ...["gemini", "other"].flatMap(p => ["weekly", "five_hour"].map(m => [`agy ${p}/${m}`, v.agy_quota.forecast[p][m].rough]))] as [string, any][];

test("a snapshot resetting in 3 h and history reporting 50 h: no vendor line runs past the 3 h reset", async () => {
  const v = await read({ current: now + 3 * H, history: id => now + (id.endsWith("5h") ? 4 : 50) * H });
  for (const [id, r] of roughs(v)) expect({ id, r: r.points === null ? r.cause : "line" }).toEqual({ id, r: "reset-mismatch" });
});

test("the same reset (within a minute either way): every vendor line ends no later than the snapshot's reset", async () => {
  for (const d of [-60_000, -1_000, 0, 1_000, 60_000]) {
    const v = await read({ current: now + 3 * H + d, history: () => now + 3 * H });
    for (const [id, r] of roughs(v)) {
      if (!r.points) throw Error(`${id} ${d}: ${r.reason}`);
      expect(Math.max(...r.points.map((p: any) => p.t))).toBeLessThanOrEqual(now + 3 * H + Math.min(0, d));
    }
  }
});

test("a failed history read keeps the current numbers and says the forecast history did not load, and when", async () => {
  const v = await read({ current: now + 3 * H, history: () => now + 3 * H, fail: true });
  expect(v.vendors.codex.pct).toBe(20);
  expect(v.agy_quota.pools[0].weekly.left_pct).toBe(80);
  expect(v.agy_quota.forecast).toBeUndefined();
  expect(v.agy_quota.forecast_error).toEqual({ error: "Forecast history unavailable", failed_at: iso(now) });
  expect(v.vendors.codex.forecasts).toBeUndefined();
  expect(v.vendors.codex.forecasts_error).toEqual({ error: "Forecast history unavailable", failed_at: iso(now) });
});
