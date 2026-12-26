import { fixed, type ClickHouse } from "../lib/clickhouse";
import { assertValidDay, assertValidMachine, queryLiveFloor, readExistingDaily, writeDailyDiff } from "./store";
import { SESSION_RETENTION_DAYS } from "../lib/session-retention";
import { planRollupWrites, type HeldGroup } from "./plan";
import {
  addDays,
  compareDailyRows,
  DAILY_COUNTERS,
  dailyRowKey,
  T3_ANTIGRAVITY_PATH_SQL,
  usesAgyLiveFloor,
  type DailyCounter,
  type MachineLiveFloor,
  type UsageDailyRow,
} from "./types";
import { formerGitsSQL, repoSQL } from "../lib/repo";
import { foldWorktreeSQL } from "./project";
import { loadState, refreshShares, saveState, sumShares, type State } from "./shares";

export type RollupOptions = {
  /** Number of recent Israel days to recompute (default 7). Ignored when `all: true`. */
  days?: number;
  /** Recompute every complete live day present in session_events. */
  all?: boolean;
  /** Restrict to one machine (default: all machines present in session_events). */
  machine?: string;
  /** When false, compute and report without inserting into ClickHouse. Defaults to true. */
  apply?: boolean;
  /**
   * Where the shares of every session file are kept between runs (shares.ts). With it a run reads only the files that
   * changed. Without it, and always for `all`, one `machine` or a dry run, everything is computed from session_events.
   */
  statePath?: string;
  /** With `statePath`: run the full computation beside it now, not only once per Israel day. */
  full?: boolean;
  onWarning?: (msg: string) => void;
};

/** How the rows of a run came about. */
export type RollupRead = {
  /**
   * `full`: everything, in one statement. `changed`: only the files that changed. `rebuilt`: nothing usable was stored,
   * so every file of the window was read, in batches.
   */
  mode: "full" | "changed" | "rebuilt";
  pathsRead: number | null;
  /** How the full computation compared, when it ran beside the shares. */
  check: "none" | "same" | "different" | "failed";
};

export type RollupResult = {
  mode: "all" | "window";
  applied: boolean;
  windowStartDay: string | null;
  todayIl: string;
  rowsComputed: number;
  rowsWritten: number;
  tombstonesWritten: number;
  firstDay: string | null;
  lastDay: string | null;
  sourcePaths: number;
  /** Stored groups left unchanged because relabelling them could not be proven safe (see plan.ts). */
  heldGroups: HeldGroup[];
  read: RollupRead;
  rows: UsageDailyRow[];
};

export type RollupQueryRow = {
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
  source_paths: string | number;
  /** The part of each counter that the former rule filed under `Gits` (see plan.ts). */
} & Record<`gits_${DailyCounter}`, string | number>;

/** The limits of every heavy read of the rollup. Scheduled runs use the writer, which does not inherit the reader safeguards. */
export function readLimits(readonly = false): string {
  const GiB = 1024 ** 3;
  return "SETTINGS " + (readonly ? "readonly=1, " : "") +
    `max_execution_time=60, max_threads=2, max_memory_usage=${2 * GiB}, ` +
    `max_bytes_before_external_group_by=${GiB / 2}, max_bytes_before_external_sort=${GiB / 2}, ` +
    `max_bytes_ratio_before_external_sort=0, max_temporary_data_on_disk_size_for_query=${8 * GiB}`;
}

/**
 * Deduplicate session_events across unmerged ReplacingMergeTree parts AND replayed generations on
 * (machine, path, byte_offset, content_hash), apply file-level latest harness + client, stream
 * carry-forward context, Claude message_id + Codex token_count crediting, and aggregate per Israel day.
 */
export function buildRollupSQL(
  opts: {
    windowStartDay?: string;
    machine?: string;
    readonly?: boolean;
    floors?: ReadonlyMap<string, MachineLiveFloor>;
  } = {},
): string {
  const machineClause = opts.machine ? ` AND machine = '${assertValidMachine(opts.machine)}'` : "";
  const eMachineClause = opts.machine ? ` AND e.machine = '${assertValidMachine(opts.machine)}'` : "";

  let activeCte = "";
  let pathFilter = "";
  let dayFilter = "";
  if (opts.windowStartDay) {
    const startDay = assertValidDay(opts.windowStartDay);
    // Israel is UTC+2/+3 so Israel day D starts at UTC (D-1) 21:00Z/22:00Z; pruning from (D-1) 00:00Z is exact and safe.
    const utcPruneDay = addDays(startDay, -1);
    activeCte = `active_paths AS (
    SELECT DISTINCT machine, path
    FROM tokenlayer.session_events
    WHERE ts >= toDateTime('${utcPruneDay} 00:00:00', 'UTC')${machineClause}
), `;
    pathFilter = `\n      AND (e.machine, e.path) IN (SELECT machine, path FROM active_paths)`;
    dayFilter = `\n      AND toDate(c.context_ts, 'Asia/Jerusalem') >= toDate('${startDay}')`;
  }

  let ownedClause = "";
  if (opts.floors && opts.floors.size > 0) {
    const predicates: string[] = [];
    for (const [m, mf] of opts.floors) {
      const safeM = assertValidMachine(m);
      const agyCond = mf.agyLiveStartDay
        ? `toDate(c.context_ts, 'Asia/Jerusalem') >= toDate('${assertValidDay(mf.agyLiveStartDay)}')`
        : "0";
      const nonAgyCond = mf.nonAgyLiveStartDay
        ? `toDate(c.context_ts, 'Asia/Jerusalem') >= toDate('${assertValidDay(mf.nonAgyLiveStartDay)}')`
        : "0";
      predicates.push(`(c.machine = '${safeM}' AND if(c.harness = 'antigravity' AND c.client != 't3-code', ${agyCond}, ${nonAgyCond}))`);
    }
    ownedClause = `\n      AND (${predicates.join(" OR ")})`;
  }

  return `WITH ${activeCte}${creditedCTEs(eMachineClause + pathFilter, dayFilter + ownedClause)}
SELECT grouping(day) AS is_total,
       toString(day) AS day,
       machine, harness, client, project, model,
       uniqExact(context_session) AS sessions,
       count() AS messages,
       sum(input_tokens) AS input_tokens,
       sum(output_tokens) AS output_tokens,
       sum(cache_read_tokens) AS cache_read_tokens,
       sum(cache_creation_tokens) AS cache_creation_tokens,
       sum(reasoning_tokens) AS reasoning_tokens,
       ${DAILY_COUNTERS.map((k) => `sum(gits_${k}) AS gits_${k}`).join(", ")},
       uniqExact(tuple(machine, path)) AS source_paths
FROM credited
GROUP BY GROUPING SETS ((day, machine, harness, client, project, model), ())
ORDER BY is_total, day, machine, harness, client, project, model
${readLimits(opts.readonly)}`;
}

/**
 * The rule itself: which lines count, and the day, harness, client, project and model each one counts for. It ends in the
 * CTE `credited`, one row per counted line. What a path gives depends on that path's lines alone, and on all of them:
 * context is carried forward, and a message is credited once per path. So any set of whole paths can be worked out alone.
 * `rowFilter` picks the paths (on `session_events AS e`), `dayFilter` the days to keep (on `ctx AS c`).
 */
export function creditedCTEs(rowFilter: string, dayFilter: string): string {
  return `dedup AS (
    SELECT e.machine AS machine, e.path AS path, e.byte_offset AS byte_offset, e.content_hash AS content_hash,
           argMax(e.harness, e.ingested_at) AS ev_harness,
           max(e.ingested_at) AS max_ing,
           any(e.ts) AS ev_ts,
           argMax(e.session_id, e.ingested_at) AS ev_session_id,
           argMax(e.cwd, e.ingested_at) AS ev_cwd,
           any(e.type) AS ev_type,
           any(e.role) AS ev_role,
           argMax(coalesce(e.model, ''), e.ingested_at) AS ev_model,
           any(e.message_id) AS ev_message_id,
           any(coalesce(e.input_tokens, toUInt64(0))) AS input_tokens,
           any(coalesce(e.output_tokens, toUInt64(0))) AS output_tokens,
           any(coalesce(e.cache_read_tokens, toUInt64(0))) AS cache_read_tokens,
           any(coalesce(e.cache_creation_tokens, toUInt64(0))) AS cache_creation_tokens,
           any(coalesce(e.reasoning_tokens, toUInt64(0))) AS reasoning_tokens,
           any(e.token_total) AS ev_token_total
    FROM tokenlayer.session_events AS e
    WHERE e.ts > toDateTime64(0, 3, 'UTC')${rowFilter}
    GROUP BY e.machine, e.path, e.byte_offset, e.content_hash
), file_harness AS (
    SELECT machine, path, argMax(ev_harness, tuple(max_ing, byte_offset)) AS harness,
           countIf(ev_type IN ('event_msg', 'turn_context', 'response_item', 'session_meta')) AS codex_lines
    FROM dedup
    GROUP BY machine, path
), claude_ep AS (
    SELECT e.machine AS machine, e.path AS path,
           argMinIf(
               JSONExtractString(e.raw, 'entrypoint'),
               tuple(e.byte_offset, e.content_hash),
               JSONExtractString(e.raw, 'entrypoint') != ''
           ) AS entrypoint
    FROM tokenlayer.session_events AS e
    WHERE e.ts > toDateTime64(0, 3, 'UTC')
      AND e.harness IN ('claude', 't3')
      AND e.type IN ('user', 'assistant')${rowFilter}
    GROUP BY e.machine, e.path
), codex_orig AS (
    SELECT e.machine AS machine, e.path AS path,
           argMinIf(
               JSONExtractString(e.raw, 'payload', 'originator'),
               tuple(e.byte_offset, e.content_hash),
               JSONExtractString(e.raw, 'payload', 'originator') != ''
           ) AS originator
    FROM tokenlayer.session_events AS e
    WHERE e.ts > toDateTime64(0, 3, 'UTC')
      AND e.type = 'session_meta'${rowFilter}
    GROUP BY e.machine, e.path
), file_meta AS (
    SELECT fh.machine AS machine, fh.path AS path,
           multiIf(
               co.originator = 'T3 Code' OR (fh.harness = 't3' AND fh.codex_lines > 0), 'codex',
               fh.harness = 't3' AND match(fh.path, '${T3_ANTIGRAVITY_PATH_SQL}'), 'antigravity',
               fh.harness IN ('t3', 'claude') AND coalesce(ce.entrypoint, '') = 'sdk-ts', 'claude',
               fh.harness
           ) AS harness,
           multiIf(
               co.originator = 'T3 Code' OR (fh.harness = 't3' AND fh.codex_lines > 0), 't3-code',
               fh.harness IN ('t3', 'claude') AND coalesce(ce.entrypoint, '') = 'sdk-ts', 'agent-sdk',
               fh.harness IN ('t3', 'claude') AND coalesce(ce.entrypoint, '') = 't3-code', 't3-stamped',
               fh.harness = 't3', 't3-code',
               fh.harness = 'antigravity', 'agy',
               fh.harness = 'claude-cloud', 'claude-cloud',
               fh.harness = 'kiro', 'kiro',
               fh.harness = 'claude', multiIf(
                   coalesce(ce.entrypoint, '') = 'cli', 'claude-code',
                   coalesce(ce.entrypoint, '') = 'sdk-cli', 'claude-code-scripted',
                   coalesce(ce.entrypoint, '') = 't3-code', 't3-code',
                   'other'
               ),
               fh.harness = 'codex', multiIf(
                   coalesce(co.originator, '') = 'codex-tui', 'codex-cli',
                   coalesce(co.originator, '') IN ('codex_exec', 'codex_sdk_ts'), 'codex-scripted',
                   coalesce(co.originator, '') = 'Codex Desktop', 'codex-desktop',
                   'other'
               ),
               'other'
           ) AS client
    FROM file_harness AS fh
    LEFT JOIN claude_ep AS ce USING (machine, path)
    LEFT JOIN codex_orig AS co USING (machine, path)
), token_credit AS (
    SELECT machine, path, byte_offset, content_hash,
           ev_token_total != lagInFrame(ev_token_total, 1, '') OVER (
               PARTITION BY machine, path ORDER BY byte_offset, content_hash
               ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
           ) AS credit
    FROM dedup
    WHERE ev_type = 'event_msg' AND ev_role = 'token_count' AND ev_message_id = ''
), msg_credit AS (
    SELECT machine, path, byte_offset, content_hash,
           row_number() OVER (PARTITION BY machine, path, ev_message_id ORDER BY byte_offset, content_hash) = 1 AS credit
    FROM dedup
    WHERE ev_message_id != ''
), ctx AS (
    SELECT d.machine AS machine, fm.harness AS harness, fm.client AS client, d.path AS path,
           d.byte_offset AS byte_offset, d.content_hash AS content_hash,
           d.ev_type AS ev_type, d.ev_message_id AS ev_message_id, d.ev_role AS ev_role,
           d.input_tokens AS input_tokens, d.output_tokens AS output_tokens,
           d.cache_read_tokens AS cache_read_tokens, d.cache_creation_tokens AS cache_creation_tokens,
           d.reasoning_tokens AS reasoning_tokens,
           coalesce(anyLast(nullIf(d.ev_session_id, '')) OVER w, d.path) AS context_session,
           coalesce(anyLast(nullIf(d.ev_cwd, '')) OVER w, '') AS context_cwd,
           countIf(d.ev_cwd != '') OVER (PARTITION BY d.machine, d.path) AS recorded_cwds,
           coalesce(anyLast(nullIf(d.ev_model, '')) OVER w, '') AS context_model,
           d.ev_ts AS context_ts
    FROM dedup AS d
    INNER JOIN file_meta AS fm USING (machine, path)
    WINDOW w AS (PARTITION BY d.machine, d.path ORDER BY d.byte_offset, d.content_hash ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
), credited AS (
    SELECT toDate(c.context_ts, 'Asia/Jerusalem') AS day,
           c.machine AS machine, c.harness AS harness, c.client AS client, c.path AS path,
           c.context_session AS context_session,
           ${repoSQL("c.context_cwd", "if(c.recorded_cwds = 0, c.path, '')")} AS repo,
           ${foldWorktreeSQL("repo")} AS project,
           ${formerGitsSQL("c.context_cwd")} AS from_gits,
           ${DAILY_COUNTERS.map((k) => `if(from_gits, c.${k}, toUInt64(0)) AS gits_${k}`).join(", ")},
           c.context_model AS model,
           c.input_tokens AS input_tokens, c.output_tokens AS output_tokens,
           c.cache_read_tokens AS cache_read_tokens, c.cache_creation_tokens AS cache_creation_tokens,
           c.reasoning_tokens AS reasoning_tokens
    FROM ctx AS c
    LEFT JOIN msg_credit AS mc USING (machine, path, byte_offset, content_hash)
    LEFT JOIN token_credit AS tc USING (machine, path, byte_offset, content_hash)
    WHERE multiIf(c.ev_message_id != '', mc.credit, c.ev_type = 'event_msg' AND c.ev_role = 'token_count', tc.credit, 1) = 1
      AND (c.input_tokens + c.output_tokens + c.cache_read_tokens + c.cache_creation_tokens + c.reasoning_tokens > 0 OR c.ev_type = 'kiro:usage_summary')${dayFilter}
)`;
}

export type Computed = { rows: RollupQueryRow[]; sourcePaths: number };
const NOT_KEPT: RollupRead = { mode: "full", pathsRead: null, check: "none" };

/** Every row by its key, written the same way whether its numbers came from the server as text or from the shares. */
function comparable(c: Computed): Map<string, string> {
  return new Map(c.rows.map((r) => [
    dailyRowKey(r),
    [r.sessions, r.messages, r.source_paths, ...DAILY_COUNTERS.flatMap((k) => [r[k], r[`gits_${k}`]])].map(Number).join(" "),
  ]));
}

/**
 * The rows added up from the stored shares, refreshed first. Once per Israel day (and with `full`) the full computation
 * runs between two refreshes. A row that both refreshes agree on had no arrivals in between, so the full computation must
 * agree as well. If it does not, its rows are the ones published and the next run works every share out again.
 */
async function computeFromShares(
  ch: ClickHouse,
  o: {
    file: string; sinceDay: string; today: string; full: boolean;
    owned: (r: Pick<UsageDailyRow, "machine" | "harness" | "client" | "day">) => boolean;
    computeFull: () => Promise<Computed>;
    warn: (msg: string) => void;
  },
): Promise<Computed & { read: RollupRead }> {
  const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
  const save = (state: State) => {
    // The rows are right without the file. The next run only has more to read.
    try { saveState(o.file, state); } catch (err) { o.warn(`rollup-daily: could not write ${o.file}: ${message(err)}`); }
  };
  const forget = (state: State): State => ({ ...state, checkedDay: o.today, partitions: {}, paths: new Map() });

  const first = await refreshShares(ch, loadState(o.file), o.sinceDay);
  const computed = sumShares(first.shares.values(), o.owned);
  const read: RollupRead = { mode: first.rebuilt ? "rebuilt" : "changed", pathsRead: first.pathsRead, check: "none" };
  save(first.state);
  // A rebuild has just read everything; the run after it does the comparison.
  if (!o.full && (first.rebuilt || first.state.checkedDay === o.today)) return { ...computed, read };

  let full: Computed;
  try {
    full = await o.computeFull();
  } catch (err) {
    // It may have outgrown its memory limit. Reading every file again, in batches, is a repair as well.
    o.warn(`rollup-daily: the full computation failed; the next run reads every file again instead: ${message(err)}`);
    save(forget(first.state));
    return { ...computed, read: { ...read, check: "failed" } };
  }
  const second = await refreshShares(ch, first.state, o.sinceDay);
  const later = sumShares(second.shares.values(), o.owned);
  const [a, b, c] = [comparable(computed), comparable(full), comparable(later)];
  const wrong = [...new Set([...a.keys(), ...b.keys(), ...c.keys()])].filter((k) => a.get(k) === c.get(k) && a.get(k) !== b.get(k));
  if (wrong.length > 0) {
    o.warn(`rollup-daily: ${wrong.length} row(s) differed from the full computation. Its rows were published; the next run reads every file again. First: ${wrong[0]!.replaceAll("\0", " ")}`);
    save(forget(second.state));
    return { ...full, read: { ...read, check: "different" } };
  }
  save({ ...second.state, checkedDay: o.today });
  return { ...later, read: { ...read, check: "same" } };
}

export async function rollupDaily(ch: ClickHouse, opts: RollupOptions = {}): Promise<RollupResult> {
  fixed(ch, "session_events");
  fixed(ch, "usage_daily");
  const all = opts.all === true;
  const days = opts.days ?? 7;
  if (!all && (!Number.isSafeInteger(days) || days < 1 || days > 3650)) {
    throw new Error(`invalid --days value: ${days}`);
  }
  const apply = opts.apply !== false;
  const readonly = !apply;

  const floor = await queryLiveFloor(ch, { machine: opts.machine, readonly });
  if (floor.byMachine.size === 0) {
    return {
      mode: all ? "all" : "window",
      applied: apply,
      windowStartDay: all ? null : addDays(floor.todayIl, -(days - 1)),
      todayIl: floor.todayIl,
      rowsComputed: 0,
      rowsWritten: 0,
      tombstonesWritten: 0,
      firstDay: null,
      lastDay: null,
      sourcePaths: 0,
      heldGroups: [],
      read: NOT_KEPT,
      rows: [],
    };
  }

  const windowStartDay = all ? undefined : addDays(floor.todayIl, -(days - 1));
  // Exclude any TTL-truncated partial boundary Israel day (owned by backfill-daily).
  const isOwnedByRollup = (r: Pick<UsageDailyRow, "machine" | "harness" | "client" | "day">): boolean => {
    const mf = floor.byMachine.get(r.machine);
    if (!mf) return false;
    if (windowStartDay && r.day < windowStartDay) return false;
    const minLiveDay = usesAgyLiveFloor(r) ? mf.agyLiveStartDay : mf.nonAgyLiveStartDay;
    return minLiveDay !== null && r.day >= minLiveDay;
  };

  const computeFull = async (machine: string | undefined): Promise<Computed> => {
    const rawRows = await ch.queryJSON<RollupQueryRow & { is_total: string | number }>(
      buildRollupSQL({ windowStartDay, machine, readonly, floors: floor.byMachine }),
    );
    return {
      rows: rawRows.filter((r) => Number(r.is_total) === 0 && isOwnedByRollup(r)),
      sourcePaths: Number(rawRows.find((r) => Number(r.is_total) === 1)?.source_paths ?? 0),
    };
  };
  const { rows: ownedRows, sourcePaths: contributingPaths, read } =
    opts.statePath && windowStartDay && apply && !opts.machine
      ? await computeFromShares(ch, {
          file: opts.statePath, sinceDay: windowStartDay, today: floor.todayIl, full: opts.full === true,
          owned: isOwnedByRollup, warn: opts.onWarning ?? (() => {}),
          // One machine after the other: every row and every path belongs to one, and all of them together come close to
          // the statement's memory limit.
          computeFull: async () => {
            const all: Computed = { rows: [], sourcePaths: 0 };
            for (const machine of [...floor.byMachine.keys()].sort()) {
              const one = await computeFull(machine);
              all.rows.push(...one.rows);
              all.sourcePaths += one.sourcePaths;
            }
            return all;
          },
        })
      : { ...(await computeFull(opts.machine)), read: NOT_KEPT };
  const toRow = (r: RollupQueryRow, prefix: "" | "gits_"): UsageDailyRow => ({
    day: r.day,
    machine: r.machine,
    harness: r.harness,
    client: r.client,
    project: r.project,
    model: r.model,
    sessions: Number(r.sessions),
    messages: Number(r.messages),
    input_tokens: Number(r[`${prefix}input_tokens`]),
    output_tokens: Number(r[`${prefix}output_tokens`]),
    cache_read_tokens: Number(r[`${prefix}cache_read_tokens`]),
    cache_creation_tokens: Number(r[`${prefix}cache_creation_tokens`]),
    reasoning_tokens: Number(r[`${prefix}reasoning_tokens`]),
    source: "rollup",
    source_paths: Number(r.source_paths),
  });
  const computed = ownedRows.map((r) => toRow(r, "")).sort(compareDailyRows);
  const fromGits = ownedRows.map((r) => toRow(r, "gits_")).filter((r) => DAILY_COUNTERS.some((k) => r[k] > 0));

  // Query existing rows across the refreshed range to diff and cleanly tombstone vanished keys (e.g. late harness changes).
  const minLiveFloors = [...floor.byMachine.values()]
    .flatMap((m) => [m.nonAgyLiveStartDay, m.agyLiveStartDay])
    .filter((d): d is string => d !== null)
    .sort();
  const minCheckDay = windowStartDay
    ? minLiveFloors[0] && windowStartDay > minLiveFloors[0]
      ? windowStartDay
      : minLiveFloors[0] ?? windowStartDay
    : minLiveFloors[0];

  const existing = await readExistingDaily(ch, {
    machine: opts.machine,
    minDay: minCheckDay,
    readonly,
  });

  const plan = planRollupWrites({
    computed,
    fromGits,
    existing: existing.values(),
    owned: isOwnedByRollup,
    retainedFromDay: addDays(floor.todayIl, -(SESSION_RETENTION_DAYS - 2)),
  });
  const rows = plan.rows;
  const heldGroups = plan.held;

  const distinctDays = rows.map((r) => r.day).sort();
  const firstDay = distinctDays[0] ?? null;
  const lastDay = distinctDays.at(-1) ?? null;
  const sourcePaths = rows.length > 0 ? contributingPaths : 0;

  if (!apply) {
    return {
      mode: all ? "all" : "window",
      applied: false,
      windowStartDay: windowStartDay ?? null,
      todayIl: floor.todayIl,
      rowsComputed: rows.length,
      rowsWritten: 0,
      tombstonesWritten: 0,
      firstDay,
      lastDay,
      sourcePaths,
      heldGroups,
      read,
      rows,
    };
  }

  const writeRes = await writeDailyDiff(ch, rows, {
    kind: "rollup",
    machine: opts.machine ?? "all",
    sinceDay: windowStartDay ?? null,
    cutoffDay: null,
    sourcePaths,
    existing,
    shouldTombstone: plan.tombstone,
  });

  return {
    mode: all ? "all" : "window",
    applied: true,
    windowStartDay: windowStartDay ?? null,
    todayIl: floor.todayIl,
    rowsComputed: rows.length,
    rowsWritten: writeRes.rowsWritten,
    tombstonesWritten: writeRes.tombstonesWritten,
    firstDay: writeRes.firstDay,
    lastDay: writeRes.lastDay,
    sourcePaths,
    heldGroups,
    read,
    rows,
  };
}
