import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { replaceFileSync } from "../lib/atomic-write";
import { fixed, type ClickHouse } from "../lib/clickhouse";
import { sha256Hex } from "../lib/hash";
import {
  compareDailyRows,
  computeLiveFloor,
  dailyMetricsEqual,
  dailyRowKey,
  isActiveDailyRow,
  parseIsoDay,
  type MachineLiveFloor,
  type UsageDailyRow,
  type UsageDailySource,
} from "./types";

const MACHINE_RE = /^[a-zA-Z0-9._-]+$/;

export function assertValidMachine(machine: string): string {
  if (!MACHINE_RE.test(machine)) throw new Error(`invalid machine: ${machine}`);
  return machine;
}

export function assertValidDay(day: string): string {
  const parsed = parseIsoDay(day);
  if (!parsed) throw new Error(`invalid day: ${day}`);
  return parsed;
}

export type LiveFloorResult = {
  nowMs: number;
  todayIl: string;
  byMachine: Map<string, MachineLiveFloor>;
};

type FloorRow = {
  machine: string;
  non_agy_rows: string | number;
  min_utc_day: string;
  min_il_day: string;
  agy_rows: string | number;
  min_agy_il_day: string;
  now_ms: string | number;
  today_il: string;
};

/**
 * Inspect live session_events bounds per machine (read-only).
 * Returns exact liveStartDay boundaries so rollup and backfill never gap or overlap.
 */
export async function queryLiveFloor(
  ch: ClickHouse,
  opts: { machine?: string; readonly?: boolean } = {},
): Promise<LiveFloorResult> {
  fixed(ch, "session_events");
  const machineFilter = opts.machine ? ` AND machine = '${assertValidMachine(opts.machine)}'` : "";
  const settings = opts.readonly ? "SETTINGS readonly=1, max_execution_time=15" : "SETTINGS max_execution_time=15";
  const [clock] = await ch.queryJSON<{ now_ms: string | number; today_il: string }>(
    `SELECT toUnixTimestamp64Milli(now64(3)) AS now_ms, toString(toDate(now(), 'Asia/Jerusalem')) AS today_il ${settings}`,
  );
  const nowMs = Number(clock?.now_ms ?? Date.now());
  const todayIl = String(clock?.today_il ?? "");

  const rows = await ch.queryJSON<FloorRow>(
    `SELECT machine,
            countIf(harness != 'antigravity') AS non_agy_rows,
            toString(minIf(toDate(ts), harness != 'antigravity')) AS min_utc_day,
            toString(minIf(toDate(ts, 'Asia/Jerusalem'), harness != 'antigravity')) AS min_il_day,
            countIf(harness = 'antigravity') AS agy_rows,
            toString(minIf(toDate(ts, 'Asia/Jerusalem'), harness = 'antigravity')) AS min_agy_il_day,
            toUnixTimestamp64Milli(now64(3)) AS now_ms,
            toString(toDate(now(), 'Asia/Jerusalem')) AS today_il
     FROM tokenlayer.session_events
     WHERE ts > toDateTime64(0, 3, 'UTC')${machineFilter}
     GROUP BY machine
     ${settings}`,
  );

  const byMachine = new Map<string, MachineLiveFloor>();
  for (const r of rows) {
    const nonAgyRows = Number(r.non_agy_rows);
    const agyRows = Number(r.agy_rows);
    byMachine.set(
      r.machine,
      computeLiveFloor({
        machine: r.machine,
        nonAgyRows,
        minUtcDay: nonAgyRows > 0 ? r.min_utc_day : null,
        minIlDay: nonAgyRows > 0 ? r.min_il_day : null,
        agyRows,
        minAgyIlDay: agyRows > 0 ? r.min_agy_il_day : null,
        nowMs: Number(r.now_ms || nowMs),
      }),
    );
  }
  return { nowMs, todayIl, byMachine };
}

type StoredDailyRow = {
  day: string;
  machine: string;
  harness: string;
  client: string;
  project: string;
  model: string;
  sessions: string | number;
  messages: string | number;
  input_tokens: string | number;
  output_tokens: string | number;
  cache_read_tokens: string | number;
  cache_creation_tokens: string | number;
  reasoning_tokens: string | number;
  source: UsageDailySource;
  source_paths: string | number;
};

export async function usageDailyExists(
  ch: ClickHouse,
  opts: { readonly?: boolean } = {},
): Promise<boolean> {
  fixed(ch, "usage_daily");
  const settings = opts.readonly ? "SETTINGS readonly=1, max_execution_time=15" : "SETTINGS max_execution_time=15";
  const rows = await ch.queryJSON<{ n: string | number }>(
    `SELECT count() AS n FROM system.tables WHERE database = 'tokenlayer' AND name = 'usage_daily' ${settings}`,
  );
  return Number(rows[0]?.n ?? 0) > 0;
}

export async function readExistingDaily(
  ch: ClickHouse,
  opts: { machine?: string; minDay?: string; maxDay?: string; readonly?: boolean } = {},
): Promise<Map<string, UsageDailyRow>> {
  fixed(ch, "usage_daily");
  const clauses: string[] = [];
  if (opts.machine) clauses.push(`u.machine = '${assertValidMachine(opts.machine)}'`);
  if (opts.minDay) clauses.push(`u.day >= toDate('${assertValidDay(opts.minDay)}')`);
  if (opts.maxDay) clauses.push(`u.day <= toDate('${assertValidDay(opts.maxDay)}')`);
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const settings = opts.readonly ? "SETTINGS readonly=1, max_execution_time=15" : "SETTINGS max_execution_time=15";
  const rows = await ch.queryJSON<StoredDailyRow>(
    `SELECT toString(u.day) AS day, u.machine AS machine, u.harness AS harness, u.client AS client, u.project AS project, u.model AS model,
            u.sessions AS sessions, u.messages AS messages, u.input_tokens AS input_tokens, u.output_tokens AS output_tokens,
            u.cache_read_tokens AS cache_read_tokens, u.cache_creation_tokens AS cache_creation_tokens, u.reasoning_tokens AS reasoning_tokens,
            u.source AS source, u.source_paths AS source_paths
     FROM tokenlayer.usage_daily AS u FINAL
     ${where}
     ${settings}`,
  );
  const out = new Map<string, UsageDailyRow>();
  for (const r of rows) {
    const row: UsageDailyRow = {
      day: r.day,
      machine: r.machine,
      harness: r.harness,
      client: r.client,
      project: r.project,
      model: r.model,
      sessions: Number(r.sessions),
      messages: Number(r.messages),
      input_tokens: Number(r.input_tokens),
      output_tokens: Number(r.output_tokens),
      cache_read_tokens: Number(r.cache_read_tokens),
      cache_creation_tokens: Number(r.cache_creation_tokens),
      reasoning_tokens: Number(r.reasoning_tokens),
      source: r.source,
      source_paths: Number(r.source_paths),
    };
    out.set(dailyRowKey(row), row);
  }
  return out;
}

export type WriteDailyOptions = {
  kind: UsageDailySource;
  statePath?: string;
  onWarning?: (message: string) => void;
  machine: string;
  sinceDay?: string | null;
  cutoffDay?: string | null;
  sourcePaths: number;
  /** Existing rows inside the refreshed window; keys absent from `rows` matching `shouldTombstone` are zeroed. */
  existing: Map<string, UsageDailyRow>;
  shouldTombstone?: (existingRow: UsageDailyRow) => boolean;
  /** Optional per-run nonce override for dedup tokens (defaults to run timestamp + UUID). */
  runNonce?: string;
};

export type WriteDailyResult = {
  rowsWritten: number;
  tombstonesWritten: number;
  firstDay: string | null;
  lastDay: string | null;
};

// The totals don't contain the original window or distinct path count. Keep that
// receipt locally until acknowledged, and stamp every month with one server time.
const batchKeys = (rows: Parameters<typeof dailyRowKey>[0][]) =>
  sha256Hex(JSON.stringify(rows.map(dailyRowKey).sort()));
const writing = new Set<string>();

async function repairReceipts(ch: ClickHouse, prefix: string) {
  const dir = dirname(prefix);
  let names: string[];
  try { names = readdirSync(dir); } catch (err) {
    if (["ENOENT", "ENOTDIR", "EACCES"].includes((err as NodeJS.ErrnoException).code ?? "")) return;
    throw err;
  }
  for (const name of names) {
    if (!name.startsWith(basename(prefix)) || !/^[a-f0-9-]{36}$/.test(name.slice(basename(prefix).length))) continue;
    const file = join(dir, name);
    let saved;
    try { saved = JSON.parse(readFileSync(file, "utf8")); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    // A second rollup can start while the first is still inserting months.
    // Leave its pending receipt alone until that writer finishes or exits.
    const { row, keys, pid } = saved;
    if (writing.has(file)) continue;
    if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) {
      try { process.kill(pid, 0); continue; } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
      }
    }
    if (row.kind !== "rollup" || typeof row.ran_at !== "string" || typeof row.machine !== "string" ||
        !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/.test(row.ran_at)) throw new Error("invalid pending receipt");
    const machine = assertValidMachine(row.machine);
    const stored = await ch.queryJSON<Parameters<typeof dailyRowKey>[0] & { logged: number }>(
      `SELECT day, machine, harness, client, project, model,
        (SELECT count() FROM tokenlayer.usage_daily_runs WHERE kind = 'rollup' AND machine = '${machine}' AND ran_at = '${row.ran_at}') AS logged
       FROM tokenlayer.usage_daily FINAL WHERE source = 'rollup' AND updated_at = '${row.ran_at}'
       ${machine === "all" ? "" : `AND machine = '${machine}'`}`,
    );
    if (stored.length && !Number(stored[0].logged) && stored.length === row.rows_written && batchKeys(stored) === keys) {
      await ch.insert("usage_daily_runs", [row], sha256Hex(name));
    }
    rmSync(file, { force: true });
  }
}

/**
 * Diff computed rows against existing `usage_daily FINAL`, write only changed/new rows (and zeroed
 * tombstones for vanished keys in refreshed rollup or `--replace` backfill windows) grouped per monthly
 * partition with per-run dedup tokens, and record one run-provenance row if anything changed.
 * A rerun with no changes writes only a missing receipt for a completed batch.
 */
export async function writeDailyDiff(
  ch: ClickHouse,
  rows: readonly UsageDailyRow[],
  opts: WriteDailyOptions,
): Promise<WriteDailyResult> {
  fixed(ch, "usage_daily");
  fixed(ch, "usage_daily_runs");
  const prefix = opts.statePath && `${opts.statePath}.receipt-${sha256Hex(ch.config.url)}-`;
  if (prefix) await repairReceipts(ch, prefix);

  const nextByKey = new Map<string, UsageDailyRow>();
  for (const r of rows) nextByKey.set(dailyRowKey(r), r);

  const toWrite: UsageDailyRow[] = [];
  for (const r of rows) {
    const prev = opts.existing.get(dailyRowKey(r));
    if (prev && dailyMetricsEqual(prev, r)) continue;
    toWrite.push(r);
  }

  let tombstonesWritten = 0;
  if (opts.shouldTombstone) {
    for (const [key, prev] of opts.existing) {
      if (nextByKey.has(key)) continue;
      if (!isActiveDailyRow(prev)) continue;
      if (!opts.shouldTombstone(prev)) continue;
      toWrite.push({
        day: prev.day,
        machine: prev.machine,
        harness: prev.harness,
        client: prev.client,
        project: prev.project,
        model: prev.model,
        sessions: 0,
        messages: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        reasoning_tokens: 0,
        source: opts.kind,
        source_paths: 0,
      });
      tombstonesWritten++;
    }
  }

  const daySource = rows.length ? rows : toWrite;
  const days = daySource.map((r) => r.day).sort();
  const firstDay = days[0] ?? null;
  const lastDay = days.at(-1) ?? null;

  if (toWrite.length === 0) {
    return { rowsWritten: 0, tombstonesWritten: 0, firstDay, lastDay };
  }

  // Group writes by monthly partition (YYYY-MM) so each insert touches 1 partition.
  // Include a per-run nonce in the dedup token so A -> B -> A transitions within the 10k window are never dropped,
  // while retries of the same insert call keep the same token and ReplacingMergeTree absorbs duplicates.
  const byMonth = new Map<string, UsageDailyRow[]>();
  for (const r of [...toWrite].sort(compareDailyRows)) {
    const month = r.day.slice(0, 7);
    const list = byMonth.get(month) ?? [];
    list.push(r);
    byMonth.set(month, list);
  }

  const runNonce = opts.runNonce ?? `${Date.now()}:${crypto.randomUUID()}`;
  const runRow = {
    kind: opts.kind,
    machine: opts.machine,
    since_day: opts.sinceDay ?? null,
    cutoff_day: opts.cutoffDay ?? null,
    first_day: firstDay,
    last_day: lastDay,
    source_paths: opts.sourcePaths,
    rows_written: toWrite.length,
  };
  let pending: string | undefined;
  let stamp: string | undefined;
  if (prefix) {
    const [{ at }] = await ch.queryJSON<{ at: string }>("SELECT toString(now64(3, 'UTC')) AS at");
    const file = prefix + crypto.randomUUID();
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      replaceFileSync(file, JSON.stringify({ row: { ...runRow, ran_at: at }, keys: batchKeys(toWrite), pid: process.pid }), 0o600);
      writing.add(file);
      pending = file;
      stamp = at;
    } catch {
      opts.onWarning?.("could not write pending rollup receipt");
    }
  }
  try {
    for (const [month, batch] of [...byMonth].sort(([a], [b]) => a.localeCompare(b))) {
      const token = sha256Hex(`usage-daily:v2:${opts.kind}:${opts.machine}:${month}:${runNonce}:${JSON.stringify(batch)}`);
      await ch.insert("usage_daily", stamp ? batch.map(r => ({ ...r, updated_at: stamp })) : batch, token);
    }
    await ch.insert("usage_daily_runs", [stamp ? { ...runRow, ran_at: stamp } : runRow], pending ? sha256Hex(basename(pending)) : undefined);
    if (pending) rmSync(pending, { force: true });
  } finally {
    if (pending) writing.delete(pending);
  }

  return { rowsWritten: toWrite.length, tombstonesWritten, firstDay, lastDay };
}
