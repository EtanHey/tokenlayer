import type { ClickHouse } from "../lib/clickhouse";
import { sha256Hex } from "../lib/hash";
import { assertValidDay, assertValidMachine } from "./store";
import { DAILY_COUNTERS, dailyRowKey, type DailyCounter, type UsageDailyRow } from "./types";
import { readLimits } from "./rollup";

type Key = Pick<UsageDailyRow, "day" | "machine" | "harness" | "client" | "project" | "model">;
type Row = Key & Record<DailyCounter, number> & { hour: number };
// sumMap returns sorted hour numbers followed by one parallel array per counter.
export type Hours = [number[], ...(string | number)[][]];
export type HourShare = Key & { hours: Hours };
export const hoursSQL = `sumMap([wall_hour], ${DAILY_COUNTERS.map(k => `[credited.${k}]`).join(", ")})`;
const keyOf = (r: Row) => dailyRowKey(r) + "\0" + r.hour;
const zero = (r: Key, hour: number): Row => ({
  day: r.day, machine: r.machine, harness: r.harness, client: r.client, project: r.project, model: r.model, hour,
  input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0,
});

/** Re-read both small tables even on a cache hit. A stopped writer can leave the shares ahead of either table. */
export async function reconcileHours(ch: ClickHouse, shares: Iterable<HourShare>, since: string | undefined,
  machine: string | undefined, owned: (r: Key) => boolean, clear = false) {
  const where = [since && `day >= '${assertValidDay(since)}'`, machine && `machine = '${assertValidMachine(machine)}'`].filter(Boolean);
  const filter = where.length ? "WHERE " + where.join(" AND ") : "";
  const keys = "day, machine, harness, client, project, model";
  const counters = DAILY_COUNTERS.join(", ");
  const stored = await ch.queryJSON<Row>(`SELECT ${keys}, hour, ${counters} FROM tokenlayer.usage_hourly FINAL ${filter}
    UNION ALL SELECT ${keys}, toUInt8(24) AS hour, ${counters} FROM tokenlayer.usage_daily FINAL ${filter}
    ${readLimits()}, enable_shared_storage_snapshot_in_query=1`);
  const before = new Map<string, Row>(), daily = new Map<string, Row>();
  for (const r of stored) {
    if (!owned(r)) continue;
    if (r.hour === 24) daily.set(dailyRowKey(r), r);
    else if (DAILY_COUNTERS.some(k => Number(r[k]))) before.set(keyOf(r), r);
  }
  const next = new Map<string, Row>(), totals = new Map<string, Row>();
  for (const r of shares) {
    if (!owned(r)) continue;
    const key = dailyRowKey(r);
    const sum = totals.get(key) ?? zero(r, 24);
    totals.set(key, sum);
    for (const [i, hour] of r.hours[0].entries()) {
      const id = key + "\0" + hour;
      const row = next.get(id) ?? zero(r, hour);
      next.set(id, row);
      DAILY_COUNTERS.forEach((k, j) => {
        const n = Number(r.hours[j + 1]![i]);
        row[k] += n;
        sum[k] += n;
      });
    }
  }
  const writes = new Map<string, Row[]>();
  for (const id of new Set([...before.keys(), ...next.keys()])) {
    const prev = before.get(id), row = next.get(id) ?? zero(prev!, prev!.hour);
    const key = dailyRowKey(row), truth = daily.get(key), sum = totals.get(key);
    // A held daily row or a partial history cannot be reconstructed. Preserve its last complete breakdown.
    if (!clear && truth && DAILY_COUNTERS.some(k => Number(truth[k]) !== (sum?.[k] ?? 0))) continue;
    const value = truth ? row : zero(row, row.hour);
    if (DAILY_COUNTERS.every(k => Number(prev?.[k] ?? 0) === value[k])) continue;
    const month = row.day.slice(0, 7), batch = writes.get(month) ?? [];
    batch.push(value);
    writes.set(month, batch);
  }
  for (const batch of writes.values()) {
    await ch.insert("usage_hourly", batch, sha256Hex(`usage-hourly:${crypto.randomUUID()}:${JSON.stringify(batch)}`));
  }
}
