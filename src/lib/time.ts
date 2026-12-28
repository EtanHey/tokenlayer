// ClickHouse DateTime64(3, 'UTC') supports years 1900 through 2299.
const minMs = Date.UTC(1900, 0);
const endMs = Date.UTC(2300, 0);

/** Parse an RFC 3339 timestamp (any precision/offset) or epoch value into storable ms, or null. */
export function parseTimestampMs(value: unknown): number | null {
  let ms: number;
  if (typeof value === "number") {
    ms = value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  } else {
    if (typeof value !== "string" || !value.trim()) return null;
    // Date.parse rejects >3 fractional digits on some engines; trim to milliseconds.
    ms = Date.parse(value.trim().replace(/(\.\d{3})\d+/, "$1"));
  }
  return ms >= minMs && ms < endMs ? ms : null;
}

/** Format epoch ms as ClickHouse DateTime64(3) text in UTC: `YYYY-MM-DD hh:mm:ss.sss`. */
export function toClickHouseTime(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").replace("Z", "");
}
