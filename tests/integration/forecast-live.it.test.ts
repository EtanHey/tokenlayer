import { afterAll, expect } from "bun:test";
import { beforeAll, test } from "../support/clickhouse-gate";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { applySchema } from "../../src/lib/schema";
import { claudeLiveSQL, vendorLiveSQL, type ClaudeRow, type VendorRow } from "../../src/forecast/history";
import { HOUR, MIN, meter } from "../forecast/fixtures";

let local: LocalClickHouse;
type Sample = { at: number; pct: number; reset: number };
let dipped: Sample[], vendors: Sample[];
const now = Math.floor(Date.now() / MIN) * MIN - 30_000;
const dt = (t: number) => new Date(t).toISOString().replace("T", " ").replace("Z", "");
const A = "aaaaaaaaaaaaaaaa";
const insertClaude = (rows: { at: number; pct: number; reset: number | null }[], lag = 15_000, id = "x", credential = A) =>
  local.client.insert("proxy_usage", rows.map((r, i) => ({ credential, provider: "claude", execution_id: `synthetic-${id}-${i}`, hub: "it",
    ts: dt(r.at), ingested_at: dt(r.at + lag), ratelimit: {
      "anthropic-ratelimit-unified-7d-utilization": (Math.round(r.pct) / 100).toFixed(2),
      "anthropic-ratelimit-unified-7d-reset": r.reset === null ? "" : String(r.reset / 1000) } })));
beforeAll(async () => {
  local = await startLocalClickHouse({ prepare: applySchema });
  // One reading a minute for 31 days, values rounded to whole percents (many repeats), a weekly reset, and in every
  // earlier week a 10-minute dip in the same hour (an intrahour drop the forecast must see).
  const raw = meter({ from: now - 31 * 24 * HOUR, to: now - MIN, everyMin: 1, firstReset: now + 30 * HOUR });
  dipped = raw.map(r => (Math.floor(r.at / MIN) % (168 * 60)) === (Math.floor((now + 20 * HOUR) / MIN) % (168 * 60)) ? { ...r, pct: r.pct - 6 } : r);
  await insertClaude(dipped);
  // Stay inside the 30-day TTL when OPTIMIZE runs.
  vendors = meter({ from: now - 29 * 24 * HOUR + 1000, to: now - MIN, everyMin: 2, firstReset: now + 3 * HOUR, periodH: 5 });
  await local.client.insert("vendor_usage", vendors.map(r => ({ vendor: "codex", observed_at: dt(r.at), pct: Math.round(r.pct), window: "5h", reset_at: dt(r.reset!) })));
  await local.client.exec("OPTIMIZE TABLE tokenlayer.vendor_usage FINAL");
}, 60_000);
afterAll(async () => { await local?.stop(); });

// Compare with the inserted rows, independently of the SQL window functions.
function expected(rows: Sample[]) {
  return rows.filter(({ at, pct, reset }, i) => {
    const prev = rows[i - 1], next = rows[i + 1];
    return !prev || !next || Math.round(prev.pct) !== Math.round(pct) || prev.reset !== reset ||
      Math.ceil(at / HOUR) !== Math.ceil(next.at / HOUR);
  }).map(r => [r.at, Math.round(r.pct), r.reset]);
}

test("live queries preserve changes, intrahour dips, resets and hour ends while dropping repeats", async () => {
  const from = now - 31 * 24 * HOUR;
  const live = await local.client.queryJSON<ClaudeRow>(claudeLiveSQL(from, now + 1));
  expect(live.length).toBeLessThan(dipped.length / 5);
  expect(live.map(r => [Number(r.at), Math.round(Number(r.u) * 100), Number(r.reset) * 1000])).toEqual(expected(dipped));
  const vl = await local.client.queryJSON<VendorRow>(vendorLiveSQL(from, now + 1));
  expect(vl.length).toBeLessThan(vendors.length);
  expect(vl.map(r => [Number(r.at), Number(r.pct), Number(r.reset)])).toEqual(expected(vendors));
}, 60_000);

test("live history sees arrivals through its frozen origin before compression", async () => {
  const origin = Math.floor(now / HOUR) * HOUR + 30 * MIN;
  const credential = "bbbbbbbbbbbbbbbb";
  const row = (minutesAgo: number) => ({ at: origin - minutesAgo * MIN, pct: 50, reset: origin + HOUR });
  const known = [row(4), row(3), row(2)];
  await insertClaude(known.slice(0, 2), 0, "prior", credential);
  await insertClaude([known[2]!], 2 * MIN, "at-cutoff", credential);
  // This identical later reading could displace the last known anchor during full-read compression.
  const late = row(1);
  await insertClaude([late], MIN + 1, "after-cutoff", credential);
  const last = async (at: number) => {
    const rows = await local.client.queryJSON<ClaudeRow>(claudeLiveSQL(origin - 5 * MIN, at + 1));
    const r = rows.filter(r => r.credential === credential).at(-1)!;
    return [Number(r.at), Number(r.available)];
  };
  expect(await last(origin)).toEqual([known[2]!.at, origin]);
  expect(await last(origin + 1)).toEqual([late.at, origin + 1]);
}, 60_000);
