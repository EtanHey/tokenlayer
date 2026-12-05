// The 7 d pace read (paceSQL(168)) on real ClickHouse: it sends each run of identical readings as its two ends, and
// pace() on those rows must equal pace() on every reading of the same week (the unreduced query). Synthetic weeks
// with drops inside a minute (#309 review B1/B2), resets inside a minute, gaps, jitter, duplicate timestamps re-ingested
// later, unusable levels and both meters. No hub, no live data.
import { afterAll, expect } from "bun:test";
import { applySchema } from "../../src/lib/schema";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { meter, pace, paceSQL, samplesFrom, PACE_ROW_BOUND } from "../../src/dashboard/overview";
import { beforeAll, test } from "../support/clickhouse-gate";

let ch: LocalClickHouse;
beforeAll(async () => { ch = await startLocalClickHouse({ prepare: applySchema }); }, 40_000);
afterAll(async () => { await ch?.stop(); });

const H = 3_600_000, MIN = 60_000;
const fmt = (t: number) => new Date(t).toISOString().replace("T", " ").replace("Z", "");
const PREFIX = { weekly: "anthropic-ratelimit-unified-7d-", fable: "anthropic-ratelimit-unified-7d_oi-" } as const;
let serial = 0;
type Reading = { at: number; u: string; reset: number; meter?: "weekly" | "fable"; later?: number };
const row = (credential: string, r: Reading) => ({ ts: fmt(r.at), execution_id: `e${++serial}`, request_id: `r${serial}`, hub: "m1",
  credential, provider: "claude", ingested_at: fmt(r.at + 1000 + (r.later ?? 0)),
  ratelimit: { [PREFIX[r.meter ?? "weekly"] + "utilization"]: r.u, [PREFIX[r.meter ?? "weekly"] + "reset"]: String(r.reset / 1000) } });
/** The same week, every reading: the short-lookback query shape over 168 hours. */
const rawWeek = () => paceSQL(24).replace("INTERVAL 24 HOUR", "INTERVAL 168 HOUR");

async function compare(credentials: string[], now: number, current: (c: string, m: "weekly" | "fable") => number | null, reset: (c: string, m: "weekly" | "fable") => number) {
  const [week, raw] = await Promise.all([ch.client.queryJSON<any>(paceSQL(168)), ch.client.queryJSON<any>(rawWeek())]);
  const out: { credential: string; meter: string; week: any; raw: any }[] = [];
  for (const c of credentials) for (const m of ["weekly", "fable"] as const) {
    const u = current(c, m);
    const q = meter({ utilization: u, status: "allowed", reset: String(Math.floor(reset(c, m) / 1000)),
      observed_at: u === null ? null : new Date(now - 30_000).toISOString() }, now);
    out.push({ credential: c, meter: m, week: pace(samplesFrom(week, c, m), q, now, 168), raw: pace(samplesFrom(raw, c, m), q, now, 168) });
  }
  return { out, weekRows: week.length, rawRows: raw.length };
}

test("the review's case: 23 → 21 → 23 inside one minute restarts the 7 d pace, as every reading does", async () => {
  const [clock] = await ch.client.queryJSON<any>("SELECT toUnixTimestamp64Milli(now64(3)) AS now");
  const now = Number(clock.now), next = Math.floor((now + 6 * H) / 1000) * 1000;
  const c = "review-b2";
  // The three readings share one clock minute, so a read that keeps one reading per minute loses the 21%.
  const minute = Math.floor((now - H) / MIN) * MIN;
  await ch.client.insert("proxy_usage", [
    { at: now - 160 * H, u: "0.10" }, { at: now - 2 * H, u: "0.23" }, { at: minute + 10_000, u: "0.23" },
    { at: minute + 15_000, u: "0.21" }, { at: minute + 50_000, u: "0.23" }, { at: now - 60_000, u: "0.24" },
  ].map(r => row(c, { ...r, reset: next })));
  const { out } = await compare([c], now, (_, m) => m === "weekly" ? 0.24 : null, () => next);
  const w = out.find(x => x.meter === "weekly")!;
  expect(w.raw.cut).toBe("drop");
  expect(w.week).toEqual(w.raw);
  expect(w.week.span_min).toBeLessThanOrEqual(62); // from the 21% reading, never the 160 h before it
  expect(w.week.words).toContain("since its level dropped");
});

test("random weeks: the reduced read gives pace() exactly what every reading gives it", async () => {
  const [clock] = await ch.client.queryJSON<any>("SELECT toUnixTimestamp64Milli(now64(3)) AS now");
  const now = Number(clock.now);
  // A small deterministic generator, so a failure names a reproducible seed.
  let seed = 20261205;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const credentials: string[] = [], last = new Map<string, number | null>(), resets = new Map<string, number>();
  const rows: ReturnType<typeof row>[] = [];
  for (let k = 0; k < 24; k++) {
    const c = `random-${k}`;
    credentials.push(c);
    // Every fourth account only climbs inside one cycle: its pace never restarts.
    const quiet = k % 4 === 0;
    for (const m of ["weekly", "fable"] as const) {
      // Most weeks cross a reset somewhere in them; some reset inside a minute.
      let reset = Math.floor((now + (20 + rand() * 140) * H) / 1000) * 1000 - 168 * H * (!quiet && rand() < 0.7 ? 1 : 0);
      let level = Math.round(rand() * 40), t = now - (100 + rand() * 80) * H, lastU: number | null = null;
      while (t < now - MIN) {
        const roll = rand();
        if (roll < 0.03) t += (2 + rand() * 20) * H; // a gap: nobody used it, or the collector was down
        else if (roll < 0.08) t += rand() * 50_000; // several requests inside one minute
        else t += rand() * 40 * MIN;
        if (t >= now - MIN) break;
        if (reset <= t) { reset += 168 * H; level = 0; }
        const drift = quiet ? 0.3 + rand() * 0.7 : rand();
        if (drift < 0.06) level = Math.max(0, level - 2 - Math.floor(rand() * 3)); // a drop that restarts the line
        else if (drift < 0.2) level = Math.max(0, level - 1); // one-point header jitter
        else if (drift < 0.55) level = Math.min(100, level + 1);
        const odd = rand();
        const u = odd < 0.02 ? "" : odd < 0.03 ? "1.5" : (level / 100).toFixed(2);
        rows.push(row(c, { at: Math.floor(t), u, reset, meter: m }));
        // The same timestamp re-ingested later with another level: the later ingestion wins in both reads.
        if (rand() < 0.03) rows.push(row(c, { at: Math.floor(t), u: (Math.min(100, level + 1) / 100).toFixed(2), reset, meter: m, later: 5000 }));
        if (u !== "" && u !== "1.5") lastU = level / 100;
      }
      last.set(`${c}/${m}`, lastU);
      resets.set(`${c}/${m}`, reset);
    }
  }
  for (let i = 0; i < rows.length; i += 5000) await ch.client.insert("proxy_usage", rows.slice(i, i + 5000));
  const { out, weekRows, rawRows } = await compare(credentials, now, (c, m) => last.get(`${c}/${m}`) ?? null, (c, m) => resets.get(`${c}/${m}`)!);
  const cuts = new Set(out.map(x => x.raw.cut));
  // The generator reached every kind of restart, and the reduced read sent fewer rows.
  expect([...cuts].sort()).toEqual(["drop", "reset", null].sort() as any);
  expect(weekRows).toBeLessThan(rawRows);
  for (const x of out) expect({ c: x.credential, m: x.meter, pace: x.week }).toEqual({ c: x.credential, m: x.meter, pace: x.raw });
  console.log(`[pace-week] ${out.length} meters, raw ${rawRows} rows, reduced ${weekRows} rows, bound ${PACE_ROW_BOUND}`);
}, 60_000);
