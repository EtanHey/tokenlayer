import type { ClickHouse } from "../lib/clickhouse";
import type { ShipRoot } from "../ship/ship";
import type { ZstdSpawner } from "../ship/zst";
import { aggregateLocalRoots, summarizeByHarnessMonth } from "./aggregate";
import { assertValidMachine, queryLiveFloor, readExistingDaily, writeDailyDiff } from "./store";
import { dailyRowKey, parseIsoDay, type HarnessMonthRow, type MachineLiveFloor, type UsageDailyRow } from "./types";

export type BackfillOptions = {
  machine: string;
  roots: ShipRoot[];
  clickhouse?: ClickHouse;
  apply: boolean;
  since?: string;
  kiroT3StatePath?: string;
  cursorT3StatePath?: string;
  zstdSpawn?: ZstdSpawner;
  onWarning?: (msg: string) => void;
};

export type BackfillResult = {
  mode: "dry-run" | "apply";
  machine: string;
  since: string | null;
  /** First complete live Israel day in session_events for non-antigravity harnesses (backfill writes strictly < cutoffDay). */
  cutoffDay: string | null;
  agyCutoffDay: string | null;
  filesScanned: number;
  filesSkippedBySince: number;
  filesFailed: number;
  /** Distinct contributing source paths for the planned (backfillable) rows. */
  sourcePaths: number;
  totalLocalRows: number;
  plannedRows: number;
  skippedLiveRows: number;
  rowsWritten: number;
  firstDay: string | null;
  lastDay: string | null;
  /** Harness x month summary across ALL scanned local rows (for dry-run visibility). */
  allByHarnessMonth: HarnessMonthRow[];
  /** Harness x month summary for the strictly historical (< live cutoff) planned rows. */
  plannedByHarnessMonth: HarnessMonthRow[];
};

export function filterBeforeLiveCutoff(rows: readonly UsageDailyRow[], floor: MachineLiveFloor | undefined): UsageDailyRow[] {
  if (!floor) return [...rows];
  return rows.filter((r) => {
    const cutoff = r.harness === "antigravity" ? floor.agyLiveStartDay : floor.nonAgyLiveStartDay;
    return cutoff === null || r.day < cutoff;
  });
}

export async function backfillDaily(opts: BackfillOptions): Promise<BackfillResult> {
  const machine = assertValidMachine(opts.machine);
  const since = opts.since ? parseIsoDay(opts.since) : null;
  if (opts.since && !since) throw new Error(`invalid --since date: ${opts.since}`);
  if (opts.apply && !opts.clickhouse) {
    throw new Error("--apply requires ClickHouse configuration");
  }

  let floor: MachineLiveFloor | undefined;
  if (opts.clickhouse) {
    const live = await queryLiveFloor(opts.clickhouse, { machine, readonly: !opts.apply });
    floor = live.byMachine.get(machine);
  }

  const agg = await aggregateLocalRoots({
    machine,
    roots: opts.roots,
    since: since ?? undefined,
    kiroT3StatePath: opts.kiroT3StatePath,
    cursorT3StatePath: opts.cursorT3StatePath,
    zstdSpawn: opts.zstdSpawn,
    onWarning: opts.onWarning,
  });

  const planned = filterBeforeLiveCutoff(agg.rows, floor);
  const plannedFileIds = new Set<number>();
  for (const r of planned) {
    const ids = agg.fileIdsByRowKey.get(dailyRowKey(r));
    if (ids) for (const id of ids) plannedFileIds.add(id);
  }
  const plannedDays = planned.map((r) => r.day).sort();
  const firstDay = plannedDays[0] ?? null;
  const lastDay = plannedDays.at(-1) ?? null;

  let rowsWritten = 0;
  if (opts.apply && opts.clickhouse && planned.length > 0) {
    const existing = await readExistingDaily(opts.clickhouse, {
      machine,
      minDay: firstDay ?? undefined,
      maxDay: lastDay ?? undefined,
    });
    const res = await writeDailyDiff(opts.clickhouse, planned, {
      kind: "backfill",
      machine,
      sinceDay: since,
      cutoffDay: floor?.nonAgyLiveStartDay ?? null,
      sourcePaths: plannedFileIds.size,
      existing,
    });
    rowsWritten = res.rowsWritten;
  }

  return {
    mode: opts.apply ? "apply" : "dry-run",
    machine,
    since,
    cutoffDay: floor?.nonAgyLiveStartDay ?? null,
    agyCutoffDay: floor?.agyLiveStartDay ?? null,
    filesScanned: agg.filesScanned,
    filesSkippedBySince: agg.filesSkippedBySince,
    filesFailed: agg.filesFailed,
    sourcePaths: plannedFileIds.size,
    totalLocalRows: agg.rows.length,
    plannedRows: planned.length,
    skippedLiveRows: agg.rows.length - planned.length,
    rowsWritten,
    firstDay,
    lastDay,
    allByHarnessMonth: summarizeByHarnessMonth(agg.rows),
    plannedByHarnessMonth: summarizeByHarnessMonth(planned),
  };
}

export function formatHarnessMonthTable(rows: readonly HarnessMonthRow[]): string {
  if (!rows.length) return "  (none)";
  const header = "  harness       month    days  sessions  messages     input_tok    output_tok     cache_read    cache_write   reasoning";
  const lines = rows.map(
    (r) =>
      `  ${r.harness.padEnd(12)}  ${r.month}  ${String(r.days).padStart(4)}  ${String(r.sessions).padStart(8)}  ${String(r.messages).padStart(8)}  ${String(r.input_tokens).padStart(12)}  ${String(r.output_tokens).padStart(12)}  ${String(r.cache_read_tokens).padStart(13)}  ${String(r.cache_creation_tokens).padStart(13)}  ${String(r.reasoning_tokens).padStart(10)}`,
  );
  return [header, ...lines].join("\n");
}
