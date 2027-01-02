// Usage limits reads changes and the last sample in each trailing hour.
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

const claudeInner = (from: number, cutoff: number, knownBy: number) => `SELECT credential, w.1 AS meter, toUnixTimestamp64Milli(ts) AS at,
 argMin(toFloat64OrNull(ratelimit[w.2]), ingested_at) AS u, argMin(ratelimit[w.3], ingested_at) AS reset,
 toUnixTimestamp64Milli(min(ingested_at)) AS available
 FROM tokenlayer.proxy_usage
 ARRAY JOIN [('weekly', 'anthropic-ratelimit-unified-7d-utilization', 'anthropic-ratelimit-unified-7d-reset'),
 ('fable', 'anthropic-ratelimit-unified-7d_oi-utilization', 'anthropic-ratelimit-unified-7d_oi-reset')] AS w
 WHERE ts >= fromUnixTimestamp64Milli(${from}) AND ts < fromUnixTimestamp64Milli(${cutoff})
 AND ingested_at <= fromUnixTimestamp64Milli(${knownBy})
 AND provider = 'claude' AND mapContains(ratelimit, w.2)
 GROUP BY credential, meter, ts`;
/** The dashboard's Claude readings: the valid ones only, then `liveOnly`. A past day is asked for with what is known now. */
export const claudeLiveSQL = (from: number, cutoff: number, knownBy = cutoff - 1) => `${liveOnly(`SELECT * FROM (${claudeInner(from, cutoff, knownBy)})
 WHERE u IS NOT NULL AND isFinite(u) AND u >= 0 AND u * 100 <= 100 AND match(credential, '^[a-f0-9]{16}$')`,
 "credential, meter", "u", resetMs("reset"))}
 ORDER BY credential, meter, at SETTINGS max_execution_time=10`;

const vendorInner = (from: number, cutoff: number) => `SELECT vendor, window, toUnixTimestamp64Milli(observed_at) AS at,
 pct, toUnixTimestamp64Milli(reset_at) AS reset
 FROM tokenlayer.vendor_usage FINAL
 WHERE observed_at >= fromUnixTimestamp64Milli(${from}) AND observed_at < fromUnixTimestamp64Milli(${cutoff})
 AND pct BETWEEN 0 AND 100`;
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
