// The forecast's readings, one reader for the weekly check (src/forecast/weekly.ts) and the dashboard (server.ts,
// vendor-history.ts): the same table columns, the same validity rules and the same conversion into observations.
// The weekly check estimates historical arrival times. The dashboard reads a lossless subset of the readings
// actually received by its frozen origin (see `liveOnly`).
import { MIN, historyFrom, type Observation } from "./seasonal";

/**
 * Keep a reading unless it repeats the one before it (same value, same reported reset, same side of that reset) and a
 * later reading in the same trailing hour follows it. Such a repeat never starts a reset episode, never raises an
 * episode's high and is never an hour's last reading, so the forecast at the present is the same without it. It is
 * not lossless for a past origin (a reading known then may be followed by one known only later), so the weekly
 * replay reads every reading.
 */
const liveOnly = (inner: string, by: string, v: string, reset: string) => `SELECT * EXCEPT (n, state, before, next_slot, slot, live, reset_ms)
 FROM (SELECT *, ${reset} AS reset_ms, ifNull(reset_ms > at, 0) AS live, intDiv(at + 3599999, 3600000) AS slot,
 row_number() OVER previous AS n, tuple(assumeNotNull(${v}), ifNull(toString(reset), ''), live) AS state,
 lagInFrame(state) OVER previous AS before,
 leadInFrame(slot, 1, toInt64(-1)) OVER following AS next_slot
 FROM (${inner})
 WINDOW previous AS (PARTITION BY ${by} ORDER BY at ROWS BETWEEN 1 PRECEDING AND CURRENT ROW),
 following AS (PARTITION BY ${by} ORDER BY at ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING))
 WHERE n = 1 OR before != state OR next_slot != slot`;
/** A reported reset in milliseconds, as `toMs` reads it (seconds or milliseconds; not positive is none). */
const resetMs = (col: string) => `multiIf(toFloat64OrNull(toString(${col})) > 1e11, toFloat64OrNull(toString(${col})),
 toFloat64OrNull(toString(${col})) > 0, toFloat64OrNull(toString(${col})) * 1000, NULL)`;

// ReplacingMergeTree discards the first ingested_at on replay. Estimate historical availability from
// request time, latency and one default drain interval (src/drain/main.ts). A backlog can take longer.
const claudeInner = (from: number, cutoff: number, mode: "live" | "replay", since?: number) => {
  const arrival = mode === "live" ? "ingested_at" : "addMilliseconds(ts, latency_ms + 15000)";
  const knownBy = mode === "live" ? cutoff - 1 : cutoff;
  const order = mode === "live" ? arrival : `tuple(${arrival}, execution_id)`;
  return `SELECT credential, w.1 AS meter, toUnixTimestamp64Milli(ts) AS at,
 argMin(toFloat64OrNull(ratelimit[w.2]), ${order}) AS u, argMin(ratelimit[w.3], ${order}) AS reset,
 toUnixTimestamp64Milli(min(${arrival})) AS available
 FROM tokenlayer.proxy_usage
 ARRAY JOIN [('weekly', 'anthropic-ratelimit-unified-7d-utilization', 'anthropic-ratelimit-unified-7d-reset'),
 ('fable', 'anthropic-ratelimit-unified-7d_oi-utilization', 'anthropic-ratelimit-unified-7d_oi-reset')] AS w
 WHERE ts >= fromUnixTimestamp64Milli(${from}) AND ts < fromUnixTimestamp64Milli(${cutoff})
 AND ${arrival} <= fromUnixTimestamp64Milli(${knownBy})
 AND provider = 'claude' AND mapContains(ratelimit, w.2)${since === undefined ? "" : `
 AND ingested_at >= fromUnixTimestamp64Milli(${since})`}
 GROUP BY credential, meter, ts`;
};
/** Weekly replay includes estimated arrivals through the cutoff, even after replacement merges. */
export const claudeSQL = (from: number, cutoff: number) => `${claudeInner(from, cutoff, "replay")}
 ORDER BY credential, meter, at SETTINGS max_execution_time=60`;
/** The dashboard's Claude readings: the valid ones only, then `liveOnly`. */
export const claudeLiveSQL = (from: number, cutoff: number) => `${liveOnly(`SELECT * FROM (${claudeInner(from, cutoff, "live")})
 WHERE u IS NOT NULL AND isFinite(u) AND u >= 0 AND u * 100 <= 100 AND match(credential, '^[a-f0-9]{16}$')`,
 "credential, meter", "u", resetMs("reset"))}
 ORDER BY credential, meter, at SETTINGS max_execution_time=10`;

/** Claude readings in [from, cutoff) ingested since `since`, every one (the dashboard's top-up between full reads). */
export const claudeTailSQL = (from: number, since: number, cutoff: number) => `${claudeInner(from, cutoff, "live", since)}
 ORDER BY credential, meter, at SETTINGS max_execution_time=10`;

const vendorInner = (from: number, cutoff: number) => `SELECT vendor, window, toUnixTimestamp64Milli(observed_at) AS at,
 pct, toUnixTimestamp64Milli(reset_at) AS reset
 FROM tokenlayer.vendor_usage FINAL
 WHERE observed_at >= fromUnixTimestamp64Milli(${from}) AND observed_at < fromUnixTimestamp64Milli(${cutoff})
 AND pct BETWEEN 0 AND 100`;
/** Codex, Grok Build and Antigravity readings. The table keeps no receipt time, so these replays are estimates. */
export const vendorSQL = (from: number, cutoff: number) => `${vendorInner(from, cutoff)}
 ORDER BY vendor, window, at SETTINGS max_execution_time=60`;
/** The dashboard's vendor readings, per vendor and window, then `liveOnly`. */
export const vendorLiveSQL = (from: number, cutoff: number) => `${liveOnly(vendorInner(from, cutoff), "vendor, window", "pct",
  resetMs("reset"))}
 ORDER BY vendor, window, at SETTINGS max_execution_time=10`;

export type ClaudeRow = { credential: string; meter: string; at: unknown; u: unknown; reset: unknown; available: unknown };
export type VendorRow = { vendor: string; window: string | null; at: unknown; pct: unknown; reset: unknown };

export const toMs = (v: unknown) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 1e11 ? n : n * 1000;
};
/** One Claude row as an observation, or null when it is not a valid reading. Known no later than `cutoff`. */
export function claudeObservation(r: ClaudeRow, cutoff: number): Observation | null {
  const at = Number(r.at), available = Number(r.available), pct = r.u === null || r.u === undefined || r.u === "" ? NaN : Number(r.u) * 100;
  if (!/^[a-f0-9]{16}$/.test(r.credential) || (r.meter !== "weekly" && r.meter !== "fable") ||
      !Number.isSafeInteger(at) || !Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  const knownAt = Math.max(at, Number.isFinite(available) ? available : at);
  if (knownAt > cutoff) return null;
  return { at, available: knownAt, pct, reset: toMs(r.reset) };
}
/** One vendor row as an observation (known at its own time), or null. */
export function vendorObservation(r: VendorRow): Observation | null {
  const at = Number(r.at), pct = Number(r.pct);
  if (!Number.isSafeInteger(at) || r.pct === null || !Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  return { at, available: at, pct, reset: toMs(r.reset) };
}
/** Keep the earliest-known version of each timestamp; drop a timestamp whose versions disagree at one receipt. */
export function dedupe<R extends Observation>(rows: R[]): R[] {
  rows.sort((a, b) => a.at - b.at || a.available - b.available);
  const out: R[] = [];
  for (let i = 0; i < rows.length;) {
    let j = i + 1, tied = false;
    while (j < rows.length && rows[j]!.at === rows[i]!.at) {
      if ((rows[j]!.pct !== rows[i]!.pct || rows[j]!.reset !== rows[i]!.reset) && rows[j]!.available === rows[i]!.available) tied = true;
      j++;
    }
    if (!tied) out.push(rows[i]!);
    i = j;
  }
  return out;
}
/** Readings grouped by series key, each deduplicated and in time order. */
export function groupObservations<T>(rows: T[], key: (r: T) => string | null, read: (r: T) => Observation | null) {
  const out = new Map<string, Observation[]>();
  for (const r of rows) {
    const k = key(r), o = k === null ? null : read(r);
    if (k === null || !o) continue;
    const list = out.get(k) ?? [];
    list.push(o);
    out.set(k, list);
  }
  for (const [k, list] of out) out.set(k, dedupe(list));
  return out;
}

type Query = { queryJSON<T>(sql: string): Promise<T[]> };
const claudeKey = (r: ClaudeRow) => `${r.credential}/${r.meter}`;
/**
 * The dashboard's Claude readings at `now`, keyed `<credential>/<meter>`: a full `claudeLiveSQL` read every
 * `fullEvery`, and between full reads only the rows ingested since the last read (every row, uncompressed). A new row
 * dated before a meter's newest cached reading (a late, out-of-order arrival) forces a full read, so the set always
 * equals what a full read at `now` would return, up to dropped repeats. Null when the read fails.
 */
export function liveClaudeHistory(ch: Query, fullEvery = 15 * MIN) {
  let cache: { rows: Map<string, Observation[]>; readAt: number; fullAt: number } | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  const full = async (now: number) => {
    const rows = await ch.queryJSON<ClaudeRow>(claudeLiveSQL(historyFrom(now), now + 1));
    cache = { rows: groupObservations(rows, claudeKey, r => claudeObservation(r, now)), readAt: now, fullAt: now };
    return cache.rows;
  };
  const read = async (now: number): Promise<Map<string, Observation[]>> => {
    if (!cache || now - cache.fullAt > fullEvery || now < cache.readAt) return full(now);
    const tail = groupObservations(await ch.queryJSON<ClaudeRow>(claudeTailSQL(historyFrom(now), cache.readAt - MIN, now + 1)),
      claudeKey, r => claudeObservation(r, now));
    const merged = new Map(cache.rows);
    for (const [key, rows] of tail) {
      const have = merged.get(key) ?? [], seen = new Set(have.map(r => r.at)), last = have.at(-1)?.at ?? -Infinity;
      const added = rows.filter(r => !seen.has(r.at));
      if (added.some(r => r.at < last)) return full(now);
      merged.set(key, [...have, ...added]);
    }
    cache = { rows: merged, readAt: now, fullAt: cache.fullAt };
    return merged;
  };
  return (now: number): Promise<Map<string, Observation[]> | null> => {
    const next = chain.then(() => read(now)).catch(() => { cache = null; return null; });
    chain = next;
    return next;
  };
}
