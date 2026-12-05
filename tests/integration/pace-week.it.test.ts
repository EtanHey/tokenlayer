// The 7 d pace read (paceSQL(168)) on real ClickHouse: it sends each run of identical readings as its two ends, and
// pace() on those rows must equal pace() on every reading of the same week (the unreduced query). Synthetic weeks
// with drops inside a minute (#309 review B1/B2), resets inside a minute, gaps, jitter, duplicate timestamps re-ingested
// later, unusable levels and both meters. No hub, no live data.
import { afterAll, expect } from "bun:test";
import { applySchema } from "../../src/lib/schema";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { meter, pace, paceSQL, samplesFrom, PACE_ROW_BOUND, type PaceMark } from "../../src/dashboard/overview";
import { createHandler } from "../../src/dashboard/server";
import { labelHash } from "../../src/lib/hash";
import { fakeHub, state } from "../fable/fixtures";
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

async function compare(credentials: string[], now: number, current: (c: string, m: "weekly" | "fable") => number | null,
  reset: (c: string, m: "weekly" | "fable") => number, observedAt: (c: string, m: "weekly" | "fable") => number = () => now - 30_000) {
  // The live reading's timestamps, as the server sends them (marks only take hex credential ids).
  const marks: PaceMark[] = credentials.filter(c => /^[a-f0-9]{16}$/.test(c))
    .map(c => ({ credential: c, weekly: observedAt(c, "weekly"), fable: observedAt(c, "fable") }));
  const [week, raw] = await Promise.all([ch.client.queryJSON<any>(paceSQL(168, marks)), ch.client.queryJSON<any>(rawWeek())]);
  const out: { credential: string; meter: string; week: any; raw: any }[] = [];
  for (const c of credentials) for (const m of ["weekly", "fable"] as const) {
    const u = current(c, m);
    const q = meter({ utilization: u, status: "allowed", reset: String(Math.floor(reset(c, m) / 1000)),
      observed_at: u === null ? null : new Date(observedAt(c, m)).toISOString() }, now);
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
  const rand = () => {
    // xorshift32, as used by the ship-rewrite property tests.
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 2 ** 32;
  };
  const credentials: string[] = [], last = new Map<string, number | null>(), resets = new Map<string, number>(), observed = new Map<string, number>();
  const rows: ReturnType<typeof row>[] = [];
  const twins = new Set<ReturnType<typeof row>>(); // readings re-ingested later at an existing timestamp
  for (let k = 0; k < 24; k++) {
    const c = (0x1000000000000000n + BigInt(k)).toString(16); // a hex id, so the read takes its marks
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
        if (rand() < 0.03) {
          const twin = row(c, { at: Math.floor(t), u: (Math.min(100, level + 1) / 100).toFixed(2), reset, meter: m, later: 5000 });
          rows.push(twin); twins.add(twin);
        }
        if (u !== "" && u !== "1.5") lastU = level / 100;
      }
      last.set(`${c}/${m}`, lastU);
      resets.set(`${c}/${m}`, reset);
      // The live reading: half the meters at a stored usable reading's own timestamp (often inside a run of identical
      // readings), the rest at a timestamp nothing was stored at, carrying the level of the reading before it.
      const usable = rows.filter(r => r.credential === c && (PREFIX[m] + "utilization") in r.ratelimit && !twins.has(r) &&
        /^0\.\d\d$|^1\.00$/.test(r.ratelimit[PREFIX[m] + "utilization"]));
      if (usable.length) {
        const pick = usable[Math.floor(rand() * usable.length)]!, at = Date.parse(pick.ts.replace(" ", "T") + "Z");
        const stored = rand() < 0.5;
        // A re-ingested twin at the same timestamp wins in both reads: take the winning level.
        const twin = rows.find(r => r.credential === c && r.ts === pick.ts && twins.has(r) && (PREFIX[m] + "utilization") in r.ratelimit);
        const u = Number((twin ?? pick).ratelimit[PREFIX[m] + "utilization"]);
        observed.set(`${c}/${m}`, stored ? at : at + 1);
        last.set(`${c}/${m}`, u);
        resets.set(`${c}/${m}`, Number(pick.ratelimit[PREFIX[m] + "reset"]) * 1000);
      }
    }
  }
  for (let i = 0; i < rows.length; i += 5000) await ch.client.insert("proxy_usage", rows.slice(i, i + 5000));
  const { out, weekRows, rawRows } = await compare(credentials, now, (c, m) => last.get(`${c}/${m}`) ?? null, (c, m) => resets.get(`${c}/${m}`)!,
    (c, m) => observed.get(`${c}/${m}`) ?? now - 30_000);
  const cuts = new Set(out.map(x => x.raw.cut));
  // The generator reached every kind of restart, and the reduced read sent fewer rows.
  expect([...cuts].sort()).toEqual(["drop", "reset", null].sort() as any);
  expect(weekRows).toBeLessThan(rawRows);
  for (const x of out) expect({ c: x.credential, m: x.meter, pace: x.week }).toEqual({ c: x.credential, m: x.meter, pace: x.raw });
  console.log(`[pace-week] ${out.length} meters, raw ${rawRows} rows, reduced ${weekRows} rows, bound ${PACE_ROW_BOUND}`);
}, 60_000);

// Lead replay (#309 R2): whether a reading was stored at the live reading's timestamp is read from the data. Same-value
// readings at -5/-4/-3/-2 h, then 21%: a live 20% at -3 h is stored (5 readings), at -3.5 h it is not (6 readings).
const runWeek = (now: number, c: string, reset: number) => [
  { at: now - 5 * H, u: "0.20" }, { at: now - 4 * H, u: "0.20" }, { at: now - 3 * H, u: "0.20" },
  { at: now - 2 * H, u: "0.20" }, { at: now - 36_000, u: "0.21" },
].flatMap(r => [row(c, { ...r, reset }), row(c, { ...r, reset, meter: "fable" })]);

test("a live reading at a stored run reading's timestamp counts once; at an empty one it is added, as every reading says", async () => {
  const [clock] = await ch.client.queryJSON<any>("SELECT toUnixTimestamp64Milli(now64(3)) AS now");
  const now = Number(clock.now), next = Math.floor((now + 6 * H) / 1000) * 1000;
  const present = "00000000000000a1", absent = "00000000000000a2";
  await ch.client.insert("proxy_usage", [...runWeek(now, present, next), ...runWeek(now, absent, next)]);
  const at = (c: string) => now - (c === present ? 3 : 3.5) * H;
  const { out } = await compare([present, absent], now, () => 0.2, () => next, c => at(c));
  for (const x of out) expect({ c: x.credential, m: x.meter, pace: x.week }).toEqual({ c: x.credential, m: x.meter, pace: x.raw });
  expect(out.filter(x => x.credential === present).map(x => x.week.readings)).toEqual([5, 5]);
  expect(out.filter(x => x.credential === absent).map(x => x.week.readings)).toEqual([6, 6]);
  // Without its mark the same read would hide the stored -3 h reading inside the run, and count the live one again.
  const unmarked = await ch.client.queryJSON<any>(paceSQL(168));
  expect(samplesFrom(unmarked, present, "weekly").some(s => s.at === at(present))).toBe(false);
});

test("the dashboard's 7 d pace (/api/overview?window=7d) counts the same readings as every stored reading", async () => {
  const [clock] = await ch.client.queryJSON<any>("SELECT toUnixTimestamp64Milli(now64(3)) AS now");
  const now = Number(clock.now), next = Math.floor((now + 6 * H) / 1000) * 1000;
  // fakeHub's accounts are "a" and "b": "a" is live at a stored reading's timestamp, "b" at an empty one.
  const hub = fakeHub(), id = (x: string) => labelHash(x);
  await ch.client.insert("proxy_usage", [...runWeek(now, id("a"), next), ...runWeek(now, id("b"), next)]);
  for (const [o, h] of [[hub.obs[0]!, 3], [hub.obs[1]!, 3.5]] as const) {
    const q = { observed_at: new Date(now - h * H).toISOString(), signals: {
      "anthropic-ratelimit-unified-7d-utilization": "0.2", "anthropic-ratelimit-unified-7d-status": "allowed",
      "anthropic-ratelimit-unified-7d-reset": String(next / 1000),
      "anthropic-ratelimit-unified-7d_oi-utilization": "0.2", "anthropic-ratelimit-unified-7d_oi-status": "allowed",
      "anthropic-ratelimit-unified-7d_oi-reset": String(next / 1000) } };
    o.quota = q as any; o.model_quotas = { "claude-fable-5-2": q } as any;
  }
  const dir = mkdtempSync(tmpdir() + "/pace-week-api-");
  try {
    writeFileSync(dir + "/state", JSON.stringify(state()));
    const handler = createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "test", path: dir + "/state", hub: hub as any, ch: ch.client });
    const res = await handler(new Request("https://dash.test/api/overview?window=7d", { headers: { "Tailscale-User-Login": "owner" } }));
    expect(res.status).toBe(200);
    const body = await res.json();
    const raw = await ch.client.queryJSON<any>(rawWeek());
    for (const [x, readings] of [["a", 5], ["b", 6]] as const) {
      const b = body.burn.find((r: any) => r.credential === id(x));
      const account = body.accounts.find((r: any) => r.credential === id(x));
      for (const w of ["weekly", "fable"] as const) {
        const every = pace(samplesFrom(raw, id(x), w), account[w], Date.parse(body.as_of), 168);
        expect({ x, w, readings: b[w].readings, span: b[w].span_min, rate: b[w].per_hour, cut: b[w].cut, from: b[w].data_from })
          .toEqual({ x, w, readings, span: every.span_min, rate: every.per_hour, cut: every.cut, from: every.data_from });
        expect(b[w].words).toContain(`(${readings} readings)`);
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
