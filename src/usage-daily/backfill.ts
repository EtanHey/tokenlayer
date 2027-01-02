import type { ClickHouse } from "../lib/clickhouse";
import { reconcileHours } from "./hourly";
import type { ShipRoot } from "../ship/ship";
import type { ZstdSpawner } from "../ship/zst";
import { aggregateLocalRoots, summarizeByClientMonth, summarizeByHarnessMonth } from "./aggregate";
import { assertValidMachine, queryLiveFloor, readExistingDaily, usageDailyExists, writeDailyDiff } from "./store";
import {
  dailyRowKey,
  isActiveDailyRow,
  parseIsoDay,
  counterDrops,
  rowTotalTokens,
  usesAgyLiveFloor,
  type DailyCounter,
  type ClientMonthRow,
  type HarnessMonthRow,
  type MachineLiveFloor,
  type UsageDailyRow,
} from "./types";

export type BackfillOptions = {
  machine: string;
  roots: ShipRoot[];
  clickhouse?: ClickHouse;
  apply: boolean;
  allowPartial?: boolean;
  /** Rewrite whole machine-days (tombstoning all existing in-scope rows before writing). */
  replace?: boolean;
  /** Permit `--replace` to lower a machine-day's total tokens. Requires `replace: true`. */
  allowLower?: boolean;
  since?: string;
  kiroT3StatePath?: string;
  cursorT3StatePath?: string;
  zstdSpawn?: ZstdSpawner;
  onWarning?: (msg: string) => void;
};

export type LowerDayConflict = {
  day: string;
  oldTokens: number;
  newTokens: number;
};

/** One counter of one (day, project, model) group that `--replace` would lower, summed across harness and client. */
export type LowerGroupConflict = {
  day: string;
  project: string;
  model: string;
  counter: DailyCounter;
  oldTokens: number;
  newTokens: number;
};

export const formatLowerGroup = (g: LowerGroupConflict) =>
  `${g.day} project=${g.project} model=${g.model} ${g.counter}: old=${g.oldTokens} new=${g.newTokens}`;

export type BackfillResult = {
  mode: "dry-run" | "apply";
  replace: boolean;
  allowLower: boolean;
  machine: string;
  since: string | null;
  /** First complete live Israel day in session_events for non-antigravity harnesses (backfill writes strictly < cutoffDay). */
  cutoffDay: string | null;
  agyCutoffDay: string | null;
  filesScanned: number;
  filesSkippedBySince: number;
  filesFailed: number;
  failuresByKind: Record<string, number>;
  /** Distinct contributing source paths for the planned (writable) rows. */
  sourcePaths: number;
  totalLocalRows: number;
  plannedRows: number;
  skippedLiveRows: number;
  /** Sorted machine-days skipped because usage_daily already had active rows in backfill scope. */
  skippedExistingDays: string[];
  skippedExistingRows: number;
  /** Sorted machine-days with existing rows rewritten by `--replace`. */
  replacedDays: string[];
  /** Machine-days whose total tokens would decrease under `--replace`. */
  lowerDays: LowerDayConflict[];
  /** Project/model counters `--replace` would lower (an equal day total can still move tokens between groups). */
  lowerGroups: LowerGroupConflict[];
  rowsWritten: number;
  tombstonesWritten: number;
  firstDay: string | null;
  lastDay: string | null;
  /** Harness x month summary across ALL scanned local rows (for dry-run visibility). */
  allByHarnessMonth: HarnessMonthRow[];
  /** Harness x month summary for the planned (writable) rows. */
  plannedByHarnessMonth: HarnessMonthRow[];
  /** Client x month summary across ALL scanned local rows (for dry-run visibility). */
  allByClientMonth: ClientMonthRow[];
  /** Client x month summary for the planned (writable) rows. */
  plannedByClientMonth: ClientMonthRow[];
};

export function isInBackfillScope(
  r: Pick<UsageDailyRow, "day" | "harness" | "client">,
  floor: MachineLiveFloor | undefined,
): boolean {
  if (!floor) return true;
  const cutoff = usesAgyLiveFloor(r) ? floor.agyLiveStartDay : floor.nonAgyLiveStartDay;
  return cutoff === null || r.day < cutoff;
}

export function filterBeforeLiveCutoff(rows: readonly UsageDailyRow[], floor: MachineLiveFloor | undefined): UsageDailyRow[] {
  if (!floor) return [...rows];
  return rows.filter((r) => isInBackfillScope(r, floor));
}

export async function backfillDaily(opts: BackfillOptions): Promise<BackfillResult> {
  const machine = assertValidMachine(opts.machine);
  const since = opts.since ? parseIsoDay(opts.since) : null;
  const replace = opts.replace === true;
  const allowLower = opts.allowLower === true;
  if (opts.since && !since) throw new Error(`invalid --since date: ${opts.since}`);
  if (allowLower && !replace) throw new Error("--allow-lower requires --replace");
  if (opts.apply && !opts.clickhouse) {
    throw new Error("--apply requires ClickHouse configuration");
  }
  if (replace && !opts.clickhouse) {
    throw new Error("--replace requires ClickHouse configuration");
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

  // An unreadable file can span multiple days. Once written, a day is skipped on ordinary retries.
  if (opts.apply && agg.filesFailed && opts.allowPartial !== true) {
    const kinds = Object.entries(agg.failuresByKind).sort().map(([kind, n]) => `${kind}=${n}`).join(", ");
    throw new Error(`refusing --apply: files_failed=${agg.filesFailed} (${kinds}). Repair and retry, or pass --allow-partial to accept incomplete days.`);
  }

  const beforeCutoff = filterBeforeLiveCutoff(agg.rows, floor);
  const beforeCutoffDays = beforeCutoff.map((r) => r.day).sort();
  const minBeforeCutoff = beforeCutoffDays[0];
  const maxBeforeCutoff = beforeCutoffDays.at(-1);

  let existing = new Map<string, UsageDailyRow>();
  if (opts.clickhouse && beforeCutoff.length > 0) {
    const canRead = opts.apply || (await usageDailyExists(opts.clickhouse, { readonly: true }));
    if (canRead) {
      existing = await readExistingDaily(opts.clickhouse, {
        machine,
        minDay: minBeforeCutoff,
        maxDay: maxBeforeCutoff,
        readonly: !opts.apply,
      });
    }
  }

  const existingInScopeDays = new Set<string>();
  const oldTokensByDay = new Map<string, number>();
  for (const prev of existing.values()) {
    if (prev.machine !== machine) continue;
    if (!isActiveDailyRow(prev)) continue;
    if (!isInBackfillScope(prev, floor)) continue;
    existingInScopeDays.add(prev.day);
    oldTokensByDay.set(prev.day, (oldTokensByDay.get(prev.day) ?? 0) + rowTotalTokens(prev));
  }

  let planned: UsageDailyRow[];
  const skippedExistingDaySet = new Set<string>();
  let skippedExistingRows = 0;
  const replacedDays: string[] = [];
  const lowerDays: LowerDayConflict[] = [];
  const lowerGroups: LowerGroupConflict[] = [];

  if (!replace) {
    planned = [];
    for (const r of beforeCutoff) {
      if (existingInScopeDays.has(r.day)) {
        skippedExistingDaySet.add(r.day);
        skippedExistingRows++;
      } else {
        planned.push(r);
      }
    }
  } else {
    planned = beforeCutoff;
    const newTokensByDay = new Map<string, number>();
    for (const r of planned) {
      newTokensByDay.set(r.day, (newTokensByDay.get(r.day) ?? 0) + rowTotalTokens(r));
    }
    for (const day of [...newTokensByDay.keys()].sort()) {
      if (!existingInScopeDays.has(day)) continue;
      replacedDays.push(day);
      const oldTokens = oldTokensByDay.get(day) ?? 0;
      const newTokens = newTokensByDay.get(day) ?? 0;
      if (newTokens < oldTokens) {
        lowerDays.push({ day, oldTokens, newTokens });
      }
    }
    // An equal day total can still move tokens to another project or model: check every counter of every
    // (day, project, model) group across harness and client, so relabelling who ran is the only change allowed.
    const replacedSet = new Set(replacedDays);
    const groupOf = (r: UsageDailyRow) => `${r.day}\0${r.project}\0${r.model}`;
    const oldInScope = [...existing.values()].filter(
      (prev) => prev.machine === machine && replacedSet.has(prev.day) && isActiveDailyRow(prev) && isInBackfillScope(prev, floor),
    );
    for (const d of counterDrops(oldInScope, planned.filter((r) => replacedSet.has(r.day)), groupOf)) {
      const [day, project, model] = d.group.split("\0") as [string, string, string];
      lowerGroups.push({ day, project, model, counter: d.counter, oldTokens: d.oldTokens, newTokens: d.newTokens });
    }
    if ((lowerDays.length > 0 || lowerGroups.length > 0) && !allowLower && opts.apply) {
      const details = [
        ...lowerDays.map((d) => `  ${machine} ${d.day}: old=${d.oldTokens} new=${d.newTokens} (delta=${d.newTokens - d.oldTokens})`),
        ...lowerGroups.map((g) => `  ${machine} ${formatLowerGroup(g)}`),
      ].join("\n");
      throw new Error(
        `refusing --replace: would lower stored tokens on ${lowerDays.length} machine-day(s) and ${lowerGroups.length} project/model counter(s) for ${machine} (pass --allow-lower to override):\n${details}`,
      );
    }
  }

  const skippedExistingDays = [...skippedExistingDaySet].sort();
  const plannedFileIds = new Set<number>();
  for (const r of planned) {
    const ids = agg.fileIdsByRowKey.get(dailyRowKey(r));
    if (ids) for (const id of ids) plannedFileIds.add(id);
  }
  const plannedDays = planned.map((r) => r.day).sort();
  const firstDay = plannedDays[0] ?? null;
  const lastDay = plannedDays.at(-1) ?? null;

  let rowsWritten = 0;
  let tombstonesWritten = 0;
  if (opts.apply && opts.clickhouse && planned.length > 0) {
    const targetDays = new Set(planned.map((r) => r.day));
    // The local backfill has daily totals only. Retire the old detail before replacing even an equal total.
    if (replace) await reconcileHours(opts.clickhouse, [], firstDay ?? undefined, machine,
      r => targetDays.has(r.day) && isInBackfillScope(r, floor), true);
    const res = await writeDailyDiff(opts.clickhouse, planned, {
      kind: "backfill",
      machine,
      sinceDay: since,
      cutoffDay: floor?.nonAgyLiveStartDay ?? null,
      sourcePaths: plannedFileIds.size,
      existing,
      shouldTombstone: replace
        ? (prev) => prev.machine === machine && targetDays.has(prev.day) && isInBackfillScope(prev, floor)
        : undefined,
    });
    rowsWritten = res.rowsWritten;
    tombstonesWritten = res.tombstonesWritten;
  }

  return {
    mode: opts.apply ? "apply" : "dry-run",
    replace,
    allowLower,
    machine,
    since,
    cutoffDay: floor?.nonAgyLiveStartDay ?? null,
    agyCutoffDay: floor?.agyLiveStartDay ?? null,
    filesScanned: agg.filesScanned,
    filesSkippedBySince: agg.filesSkippedBySince,
    filesFailed: agg.filesFailed,
    failuresByKind: agg.failuresByKind,
    sourcePaths: plannedFileIds.size,
    totalLocalRows: agg.rows.length,
    plannedRows: planned.length,
    skippedLiveRows: agg.rows.length - beforeCutoff.length,
    skippedExistingDays,
    skippedExistingRows,
    replacedDays,
    lowerDays,
    lowerGroups,
    rowsWritten,
    tombstonesWritten,
    firstDay,
    lastDay,
    allByHarnessMonth: summarizeByHarnessMonth(agg.rows),
    plannedByHarnessMonth: summarizeByHarnessMonth(planned),
    allByClientMonth: summarizeByClientMonth(agg.rows),
    plannedByClientMonth: summarizeByClientMonth(planned),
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

export function formatClientMonthTable(rows: readonly ClientMonthRow[]): string {
  if (!rows.length) return "  (none)";
  const header = "  client                 month    days  sessions  messages     input_tok    output_tok     cache_read    cache_write   reasoning";
  const lines = rows.map(
    (r) =>
      `  ${r.client.padEnd(21)}  ${r.month}  ${String(r.days).padStart(4)}  ${String(r.sessions).padStart(8)}  ${String(r.messages).padStart(8)}  ${String(r.input_tokens).padStart(12)}  ${String(r.output_tokens).padStart(12)}  ${String(r.cache_read_tokens).padStart(13)}  ${String(r.cache_creation_tokens).padStart(13)}  ${String(r.reasoning_tokens).padStart(10)}`,
  );
  return [header, ...lines].join("\n");
}
