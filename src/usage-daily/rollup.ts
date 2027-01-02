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
import { hoursSQL, reconcileHours, type Hours, type HourShare } from "./hourly";
import { loadState, pathPairs, refreshShares, saveState, sumShares, sweepState, type PathName, type Refreshed, type State } from "./shares";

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
  /**
   * How the full computation compared, when it ran beside the shares. `undecided`: new lines kept arriving in the rows that
   * differed. `failed`: it, or the refresh after it, could not run.
   */
  check: "none" | "same" | "different" | "undecided" | "failed";
  /** Something went wrong that a person should see if it stays. The log line then ends in the word ROLLUP_FAULT. */
  fault: boolean;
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
  hours?: Hours;
  copied: number;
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
    /** Session files to leave out. */
    without?: readonly PathName[];
  } = {},
): string {
  const withoutClause = opts.without?.length ? ` AND (e.machine, e.path) NOT IN (${pathPairs(opts.without)})` : "";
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

  return `WITH ${activeCte}${creditedCTEs(eMachineClause + pathFilter + withoutClause,dayFilter + ownedClause)}
SELECT grouping(day) AS is_total,
       toString(day) AS day,
       machine, harness, client, project, model, copied,
       uniqExact(context_session) AS sessions,
       count() AS messages,
       ${hoursSQL} AS hours,
       sum(input_tokens) AS input_tokens,
       sum(output_tokens) AS output_tokens,
       sum(cache_read_tokens) AS cache_read_tokens,
       sum(cache_creation_tokens) AS cache_creation_tokens,
       sum(reasoning_tokens) AS reasoning_tokens,
       ${DAILY_COUNTERS.map((k) => `sum(gits_${k}) AS gits_${k}`).join(", ")},
       uniqExactIf(tuple(machine, path), NOT copied) AS source_paths
FROM credited
GROUP BY GROUPING SETS ((day, machine, harness, client, project, model, copied), ())
ORDER BY is_total, copied, day, machine, harness, client, project, model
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
           ) AS entrypoint,
           -- A fork writes the copied history first. NULL means no copy, while offset zero is a real line.
           maxIf(toNullable(e.byte_offset), JSONHas(e.raw, 'forkedFrom')) AS copied_through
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
    SELECT fh.machine AS machine, fh.path AS path, ce.copied_through AS copied_through,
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
           ifNull(d.byte_offset <= fm.copied_through, 0) AS copied,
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
           toHour(c.context_ts, 'Asia/Jerusalem') AS wall_hour,
           c.machine AS machine, c.harness AS harness, c.client AS client, c.path AS path,
           c.context_session AS context_session, c.copied AS copied,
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
const NOT_KEPT: RollupRead = { mode: "full", pathsRead: null, check: "none", fault: false };

/** Every row by its key, written the same way whether its numbers came from the server as text or from the shares. */
function comparable(c: Computed): Map<string, string> {
  return new Map(c.rows.map((r) => [
    dailyRowKey(r) + "\0" + r.copied,
    [r.sessions, r.messages, r.source_paths, ...DAILY_COUNTERS.flatMap((k) => [r[k], r[`gits_${k}`]])].map(Number).join(" "),
  ]));
}

/** A comparison that failed or stayed undecided begins again after this long at the earliest. */
const CHECK_AGAIN_MS = 3_600_000;
/** How often one comparison may run the full computation. From the second time on, only for the machines not decided yet. */
const CHECK_ROUNDS = 3;

/** A part of the full computation: some machines, without some session files, in statements of at most `maxText` bytes. */
type Part = { machines: ReadonlySet<string>; without: readonly PathName[]; maxText: number };

/**
 * The rows added up from the stored shares, refreshed first. Once per Israel day (and with `full`) the full computation
 * runs between two refreshes and must agree with one of them, row by row. Lines that arrive meanwhile can make a row differ
 * in all three. Such a row is not decided: the full computation runs again without the files that moved, whose shares this
 * run has just read anew. Unless the comparison ends in `same`, the rows of the full computation are the ones published.
 * An error in the shares never stops the table: that run computes everything, as it would without them.
 */
async function computeFromShares(
  ch: ClickHouse,
  o: {
    file: string; sinceDay: string; today: string; full: boolean;
    owned: (r: Pick<UsageDailyRow, "machine" | "harness" | "client" | "day">) => boolean;
    /** Null when the statement for a part would be too long. */
    computeFull: (part?: Part) => Promise<Computed | null>;
    warn: (msg: string) => void;
  },
): Promise<Computed & { read: RollupRead; hourly?: State }> {
  let fault = false;
  const warn = (what: string, err?: unknown) => {
    fault = true;
    o.warn(`rollup-daily: ${what}${err === undefined ? "" : `: ${err instanceof Error ? err.message : String(err)}`}`);
  };
  const save = (state: State) => {
    // The rows are right without the file. The next run only has more to read.
    try { saveState(o.file, state); } catch (err) { warn(`could not write ${o.file}`, err); }
  };
  const forget = (state: State): State => ({ ...state, checkedDay: o.today, partitions: {}, paths: new Map() });

  sweepState(o.file);
  let first: Refreshed;
  try {
    first = await refreshShares(ch, loadState(o.file), o.sinceDay);
  } catch (err) {
    warn("the changed files could not be read; this run computes everything instead", err);
    return { ...(await o.computeFull())!, read: { ...NOT_KEPT, fault } };
  }
  const result = (c: Computed, check: RollupRead["check"]) =>
    ({ ...c, hourly: c === computed ? first.state : undefined,
      read: { mode: first.rebuilt ? "rebuilt" as const : "changed" as const, pathsRead: first.pathsRead, check, fault } });
  const sinceTried = Date.now() - Date.parse(first.state.triedAt ?? "");
  // A rebuild has just read everything; the run after it does the comparison.
  const due = o.full || (!first.rebuilt && first.state.checkedDay !== o.today && !(sinceTried >= 0 && sinceTried < CHECK_AGAIN_MS));
  // Stored before it begins, so that a run killed in it does not make the next one begin it again.
  if (due) first.state.triedAt = new Date().toISOString();
  save(first.state);
  const computed = sumShares(first.shares.values(), o.owned);
  if (!due) return result(computed, "none");

  let full: Computed;
  try {
    full = (await o.computeFull())!;
  } catch (err) {
    // It may have outgrown its memory limit. Reading every file again, in batches, is a repair as well.
    warn("the full computation failed; the next run reads every file again instead", err);
    save(forget(first.state));
    return result(computed, "failed");
  }

  let [from, reference]: [Refreshed, Computed | null] = [first, full];
  let machines: ReadonlySet<string> | null = null;
  const without = new Map<string, PathName>();
  try {
    for (let round = 1; reference; round++) {
      const to = await refreshShares(ch, from.state, o.sinceDay);
      const rowsOf = (r: Refreshed, keep: (key: string) => boolean) =>
        comparable(sumShares([...r.shares].filter(([key, p]) => keep(key) && (!machines || machines.has(p.machine))).map(([, p]) => p), o.owned));
      const compared = (key: string) => !without.has(key);
      const moved = new Set([...to.moved].filter(compared));
      const [a, b, c] = [rowsOf(from, compared), comparable(reference), rowsOf(to, compared)];
      const open = [...new Set([...a.keys(), ...b.keys(), ...c.keys()])].filter((k) => b.get(k) !== a.get(k) && b.get(k) !== c.get(k));
      if (open.length === 0) {
        save({ ...to.state, checkedDay: o.today });
        return { ...result(sumShares(to.shares.values(), o.owned), "same"), hourly: to.state };
      }
      // A file that moved explains a difference in its own rows, and may explain a row that only the full computation has.
      const touched = new Set([from, to].flatMap((r) => [...rowsOf(r, (key) => moved.has(key)).keys()]));
      const wrong = open.filter((k) => moved.size === 0 || ((a.has(k) || c.has(k)) && !touched.has(k)));
      if (wrong.length > 0) {
        warn(`${wrong.length} row(s) differed from the full computation. Its rows were published; the next run reads every file again. First: ${wrong[0]!.replaceAll("\0", " ")}`);
        save(forget(to.state));
        return result(full, "different");
      }
      save(to.state);
      if (round === CHECK_ROUNDS) break;
      for (const key of moved) without.set(key, (to.shares.get(key) ?? from.shares.get(key))!);
      const undecided = new Set(open.map((k) => k.split("\0")[1]!));
      reference = await o.computeFull({ machines: undecided, without: [...without.values()], maxText: to.maxText });
      [from, machines] = [to, undecided];
    }
  } catch (err) {
    warn("the comparison with the full computation could not end; its rows were published", err);
    return result(full, "failed");
  }
  // It begins again in an hour. A whole day without an answer is worth a look.
  if ((first.state.checkedDay ?? "") < addDays(o.today, -1)) warn("new lines kept arriving in the rows that differ from the full computation; its rows were published");
  return result(full, "undecided");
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

  const fullSQL = (machine: string | undefined, without?: readonly PathName[]) =>
    buildRollupSQL({ windowStartDay, machine, readonly, floors: floor.byMachine, without });
  const computeFull = async (sql: string): Promise<Computed> => {
    const rawRows = await ch.queryJSON<RollupQueryRow & { is_total: string | number }>(sql);
    return {
      rows: rawRows.filter((r) => Number(r.is_total) === 0 && isOwnedByRollup(r)),
      sourcePaths: Number(rawRows.find((r) => Number(r.is_total) === 1)?.source_paths ?? 0),
    };
  };
  // Hours may be missing before the daily rewrite window. Keep those shares too, without widening daily ownership.
  const earliest = [...floor.byMachine.values()].flatMap(m => [m.nonAgyLiveStartDay, m.agyLiveStartDay])
    .filter((d): d is string => d !== null).sort()[0];
  const { rows: ownedRows, sourcePaths: contributingPaths, read, hourly } =
    opts.statePath && windowStartDay && apply && !opts.machine
      ? await computeFromShares(ch, {
          file: opts.statePath, sinceDay: earliest && earliest < windowStartDay ? earliest : windowStartDay, today: floor.todayIl, full: opts.full === true,
          owned: isOwnedByRollup, warn: opts.onWarning ?? (() => {}),
          // One machine after the other: every row and every path belongs to one, and all of them together come close to
          // the statement's memory limit.
          computeFull: async (part) => {
            const statements = [...floor.byMachine.keys()].sort().filter((m) => part?.machines.has(m) ?? true)
              .map((m) => fullSQL(m, part?.without.filter((p) => p.machine === m)));
            if (part && statements.some((sql) => Buffer.byteLength(sql) > part.maxText)) return null;
            const all: Computed = { rows: [], sourcePaths: 0 };
            for (const sql of statements) {
              const one = await computeFull(sql);
              all.rows.push(...one.rows);
              all.sourcePaths += one.sourcePaths;
            }
            return all;
          },
        })
      : { ...(await computeFull(fullSQL(opts.machine))), read: NOT_KEPT, hourly: undefined };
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
  // Copies are evidence for the write plan only, never usage or a project move.
  const originals = ownedRows.filter(r => !r.copied);
  const copied = ownedRows.filter(r => r.copied).map(r => toRow(r, ""));
  const computed = originals.map((r) => toRow(r, "")).sort(compareDailyRows);
  const fromGits = originals.map((r) => toRow(r, "gits_")).filter((r) => DAILY_COUNTERS.some((k) => r[k] > 0));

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
    copied,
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

  function* shares(): Iterable<HourShare> {
    if (!hourly) {
      for (const r of originals) if (r.hours) yield { ...r, hours: r.hours };
      return;
    }
    for (const { machine, shares } of hourly.paths.values()) {
      for (const s of shares ?? []) if (!s.copied) yield { ...s, machine };
    }
  }
  let summary = read;
  try {
    await reconcileHours(ch, shares(), hourly?.sinceDay ?? minCheckDay, opts.machine, r => {
      const m = floor.byMachine.get(r.machine);
      const start = usesAgyLiveFloor(r) ? m?.agyLiveStartDay : m?.nonAgyLiveStartDay;
      return !!start && r.day >= start;
    });
  } catch (err) {
    // Daily writes are complete. Every run reconciles the hours even if the files have not changed.
    summary = { ...read, fault: true };
    opts.onWarning?.(`rollup-daily: usage_hourly will retry next run: ${err instanceof Error ? err.message : String(err)}`);
  }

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
    read: summary,
    rows,
  };
}
