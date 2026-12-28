// What each session file gives to the daily table, kept between runs so that a run reads only the files that changed.
//
// A run compares the store with what the last run saw, and never trusts a time: `ingested_at` is set when an insert
// starts, not when it lands, clocks step, and rows also disappear (retention). So:
// 1. Every partition of session_events has a signature: its parts' names and hashes. Any insert, merge, drop or replace
//    changes it.
// 2. In a partition whose signature changed, every path gets a checksum over its rows, from every column the rule reads
//    except `raw`, which is far too wide for this. An edit of `raw` alone, in place, is left to the daily comparison.
// 3. A path with another checksum in any partition is worked out again from all its rows, by the rule of the full
//    computation (creditedCTEs). Other paths keep their shares.
// 4. The daily rows are the sum of all shares. rollup.ts compares them with usage_daily, as it always did.
//
// A run can see a temporary part. If a partition's signature differs before and after the checksum query, or if the
// checksums read in the shares' own snapshot differ from that query, we forget its signature. The next run checks
// that partition again even if the part has gone. Check the checksum read's own part names too: a temporary
// table exchange can be reversed between the signature reads. Equal names alone cannot detect different contents.
//
// The file is a cache. Nothing is ever added to it, so losing it, an older copy of it, or two runs that write it at once
// cost time and never change a row. Missing, damaged, from other code or for another table: every path is read again.
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ClickHouse } from "../lib/clickhouse";
import { sha256Hex } from "../lib/hash";
import { sqlString } from "../lib/repo";
import { creditedCTEs, readLimits, type Computed } from "./rollup";
import { assertValidDay } from "./store";
import { addDays, DAILY_COUNTERS, israelDay, type DailyCounter } from "./types";

type Counters = Record<DailyCounter | `gits_${DailyCounter}`, number>;
/** One path's part of one daily row. */
export type Share = {
  day: string; harness: string; client: string; project: string; model: string; sessions: string[]; messages: number;
} & Counters;

/** One path's rows in one partition: checksum, last UTC day, number of rows. */
type Seen = [checksum: string, lastDay: string, rows: number];
export type PathName = { machine: string; path: string };
type PathState = PathName & {
  seen: Record<string, Seen>;
  /** Null when they have to be worked out (again), or when the path has no rows in the window. */
  shares: Share[] | null;
};
export type State = {
  /** The code and server that worked the shares out, and the table they came from. */
  origin: string;
  /** Shares hold the days from here on. */
  sinceDay: string;
  /** The last Israel day on which the full computation confirmed the shares. */
  checkedDay: string | null;
  /** When a comparison with it last began (ISO), so that one that fails is not repeated by every run. */
  triedAt: string | null;
  /** Partition → signature at the moment before its checksums were read. */
  partitions: Record<string, string>;
  paths: Map<string, PathState>;
};
type StoredState = Omit<State, "paths"> & { paths: PathState[] };

const FORMAT = 2; // Discard shares cached before signatures were checked on both sides of the checksum read.
const TABLE = "tokenlayer.session_events";
const pathKey = (machine: string, path: string) => `${machine}\0${path}`;
const list = (values: readonly string[]) => values.map(sqlString).join(", ");
export const pathPairs = (paths: readonly PathName[]) => paths.map((p) => `(${sqlString(p.machine)}, ${sqlString(p.path)})`).join(", ");
const COUNTERS = DAILY_COUNTERS.flatMap((c) => [c, `gits_${c}` as const]);

const SIGNATURES_SQL = `SELECT partition_id, hex(sipHash128(arraySort(groupArray((name, hash_of_all_files))))) AS signature,
       groupArrayIf(name, rows > 0) AS parts
FROM system.parts WHERE database = 'tokenlayer' AND table = 'session_events' AND active
GROUP BY partition_id`;

/** One checksum per path and partition, over every column creditedCTEs reads except `raw`. NULL counts as the rule counts it. */
const checksums = (rowFilter: string, withParts = false) => `SELECT e._partition_id AS partition, e.machine AS machine, e.path AS path,
       ${withParts ? "groupUniqArray(e._part) AS parts," : ""}
       toString(sum(cityHash64(e.generation, e.byte_offset, e.content_hash, e.ingested_at, e.ts, e.harness, e.session_id, e.cwd,
           e.type, e.role, ifNull(e.model, ''), e.message_id, e.token_total,
           ${DAILY_COUNTERS.map((c) => `ifNull(e.${c}, toUInt64(0))`).join(", ")}))) AS checksum,
       toString(toDate(max(e.ts))) AS last_day, count() AS n
FROM ${TABLE} AS e
WHERE e.ts > toDateTime64(0, 3, 'UTC')${rowFilter}
GROUP BY partition, machine, path`;

export const checksumsSQL = (partitions: readonly string[]) => `${checksums(` AND e._partition_id IN (${list(partitions)})`, true)}
${readLimits()}`;

/** The shares of some paths, and one more row per path (its `day` is empty) with the checksums of the rows they came from. */
export function sharesSQL(paths: readonly PathName[], partitions: readonly string[], sinceDay: string): string {
  const rowFilter = ` AND e._partition_id IN (${list(partitions)}) AND (e.machine, e.path) IN (${pathPairs(paths)})`;
  return `SELECT * FROM (
WITH ${creditedCTEs(rowFilter, `\n      AND toDate(c.context_ts, 'Asia/Jerusalem') >= toDate('${assertValidDay(sinceDay)}')`)}
SELECT machine, path, toString(day) AS day, harness, client, project, model,
       arraySort(groupUniqArray(context_session)) AS sessions,
       count() AS messages,
       ${COUNTERS.map((c) => `sum(${c}) AS ${c}`).join(", ")},
       [] AS seen
FROM credited
GROUP BY machine, path, day, harness, client, project, model
UNION ALL
SELECT machine, path, '' AS day, '' AS harness, '' AS client, '' AS project, '' AS model,
       [] AS sessions,
       0 AS messages,
       ${COUNTERS.map((c) => `0 AS ${c}`).join(", ")},
       groupArray((partition, checksum, last_day, n)) AS seen
FROM (${checksums(rowFilter)})
GROUP BY machine, path
)
${readLimits()}, enable_shared_storage_snapshot_in_query=1`;
}

/** Changes with any edit of the rule, with the server (its functions and time zones) and with the table itself. */
async function originOf(ch: ClickHouse): Promise<{ origin: string; maxText: number }> {
  const [row] = await ch.queryJSON<{ id: string; max_query_size: string | number }>(
    `SELECT concat(toString(uuid), ' ', version()) AS id, getSetting('max_query_size') AS max_query_size FROM system.tables WHERE database = 'tokenlayer' AND name = 'session_events'`,
  );
  if (!row) throw new Error("tokenlayer.session_events does not exist");
  return {
    origin: sha256Hex([FORMAT, checksumsSQL([]), sharesSQL([], [], israelDay(0)), row.id].join("\n")),
    // The client adds its output format to every statement.
    maxText: Number(row.max_query_size) - 1024,
  };
}

async function readSignatures(ch: ClickHouse) {
  const rows = await ch.queryJSON<{ partition_id: string; signature: string; parts: string[] }>(SIGNATURES_SQL);
  return Object.fromEntries(rows.map((r) => [r.partition_id, r]));
}

export function loadState(file: string): State | null {
  try {
    const stored = JSON.parse(readFileSync(file, "utf8")) as StoredState;
    return { ...stored, paths: new Map(stored.paths.map((p) => [pathKey(p.machine, p.path), p])) };
  } catch {
    return null;
  }
}

/** Written beside and renamed: a reader, or a run killed here, finds the old file or the new one, whole. */
export function saveState(file: string, state: State): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ ...state, paths: [...state.paths.values()] } satisfies StoredState));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

/** Remove what saveState left when a run was killed inside it: only this file's own names, and none a run may still write. */
export function sweepState(file: string): void {
  try {
    const own = `${basename(file)}.`;
    for (const name of readdirSync(dirname(file))) {
      if (!name.startsWith(own) || !/^\d+\.[0-9a-f-]{36}\.tmp$/.test(name.slice(own.length))) continue;
      const left = join(dirname(file), name);
      if (Date.now() - statSync(left).mtimeMs > 3_600_000) rmSync(left, { force: true });
    }
  } catch { /* No folder yet, or another run was faster. */ }
}

/** The rows of one read bound its memory. */
const BATCH_ROWS = 250_000;

/** Whole paths, cut so that a read stays under BATCH_ROWS, and its finished `statement` under `maxText` bytes. */
export function batches(paths: readonly PathState[], statement: (batch: readonly PathState[]) => string, maxText: number): PathState[][] {
  const byRows: PathState[][] = [];
  let rows = 0;
  // In table order, so that a batch reads neighbouring rows.
  for (const p of [...paths].sort((a, b) => (pathKey(a.machine, a.path) < pathKey(b.machine, b.path) ? -1 : 1))) {
    const n = Object.values(p.seen).reduce((sum, s) => sum + s[2], 0);
    if (!byRows.length || rows + n > BATCH_ROWS) {
      byRows.push([]);
      rows = 0;
    }
    byRows.at(-1)!.push(p);
    rows += n;
  }
  const cut = (batch: PathState[]): PathState[][] => {
    if (batch.length < 2 || Buffer.byteLength(statement(batch)) <= maxText) return [batch];
    const half = batch.length >> 1;
    return [...cut(batch.slice(0, half)), ...cut(batch.slice(half))];
  };
  return byRows.flatMap(cut);
}

type ShareRow = {
  machine: string; path: string; day: string; harness: string; client: string; project: string; model: string; sessions: string[]; messages: string | number;
  seen: [partition: string, checksum: string, lastDay: string, rows: string | number][];
} & Record<keyof Counters, string | number>;

export type Refreshed = {
  /** To store. Never the state that was passed in. */
  state: State;
  /** Every path's shares as of this run. */
  shares: Map<string, PathState>;
  /** True when nothing usable was stored. */
  rebuilt: boolean;
  pathsRead: number;
  /** The paths whose rows are not the ones the stored state saw, also those that are gone. */
  moved: Set<string>;
  /** The longest statement this server takes, in bytes. */
  maxText: number;
};

/** Bring the stored shares up to what session_events holds now, for the days from `sinceDay` on. */
export async function refreshShares(ch: ClickHouse, stored: State | null, sinceDay: string): Promise<Refreshed> {
  const { origin, maxText } = await originOf(ch);
  const usable = stored !== null && stored.origin === origin && stored.sinceDay <= sinceDay ? stored : null;
  const before = await readSignatures(ch);
  const partitions = Object.fromEntries(Object.entries(before).map(([id, row]) => [id, row.signature]));
  const known = usable?.partitions ?? {};
  const unchanged = (id: string) => id in before && known[id] === before[id]!.signature;
  const changed = Object.keys(before).filter((id) => !unchanged(id)).sort();

  const sums = new Map<string, PathName & { seen: Record<string, Seen> }>();
  if (changed.length > 0) {
    const rows = await ch.queryJSON<{ partition: string; machine: string; path: string; checksum: string; last_day: string; n: string | number; parts: string[] }>(checksumsSQL(changed));
    const after = await readSignatures(ch);
    for (const id of Object.keys(before)) {
      if (before[id]!.signature !== after[id]?.signature) delete partitions[id];
    }
    const observed = new Map(changed.map(id => [id, new Set<string>()]));
    for (const r of rows) {
      for (const name of r.parts) observed.get(r.partition)!.add(name);
      const key = pathKey(r.machine, r.path);
      const entry = sums.get(key) ?? { machine: r.machine, path: r.path, seen: {} };
      entry.seen[r.partition] = [r.checksum, r.last_day, Number(r.n)];
      sums.set(key, entry);
    }
    for (const [id, names] of observed) {
      // Missing timestamps are stored at the epoch. Such parts can be invisible to
      // the checksum WHERE clause in either the daily or the old monthly layout.
      if (id === "19700101" || id === "197001") continue;
      const expected = before[id]!.parts;
      if (names.size !== expected.length || expected.some(name => !names.has(name))) delete partitions[id];
    }
  }

  // An event of Israel day D is on UTC day D-1 or D, so a path without rows from D-1 on has no share in the window.
  const firstUtcDay = addDays(sinceDay, -1);
  const isActive = (p: PathState) => Object.values(p.seen).some((s) => s[1] >= firstUtcDay);
  const paths = new Map<string, PathState>();
  const moved = new Set<string>();
  for (const key of new Set([...(usable?.paths.keys() ?? []), ...sums.keys()])) {
    const old = usable?.paths.get(key);
    const now = sums.get(key);
    const seen: Record<string, Seen> = { ...now?.seen };
    let same = old !== undefined;
    for (const [id, s] of Object.entries(old?.seen ?? {})) {
      if (unchanged(id)) seen[id] = s;
      else same &&= now?.seen[id]?.[0] === s[0];
    }
    for (const id of Object.keys(now?.seen ?? {})) same &&= old?.seen[id] !== undefined;
    if (!same) moved.add(key);
    if (Object.keys(seen).length === 0) continue;
    const { machine, path } = (now ?? old)!;
    const next: PathState = { machine, path, seen, shares: same ? old!.shares : null };
    if (!isActive(next)) next.shares = null;
    else if (next.shares) next.shares = next.shares.filter((s) => s.day >= sinceDay);
    paths.set(key, next);
  }

  const toRead = [...paths.values()].filter((p) => p.shares === null && isActive(p));
  const statement = (batch: readonly PathState[]) =>
    sharesSQL(batch, [...new Set(batch.flatMap((p) => Object.keys(p.seen)))].sort(), sinceDay);
  for (const batch of batches(toRead, statement, maxText)) {
    const rows = await ch.queryJSON<ShareRow>(statement(batch));
    const expected = batch.map((p) => p.seen);
    for (const p of batch) Object.assign(p, { seen: {}, shares: [] });
    for (const r of rows) {
      const p = paths.get(pathKey(r.machine, r.path))!;
      if (r.day === "") p.seen = Object.fromEntries(r.seen.map(([id, checksum, lastDay, n]) => [id, [checksum, lastDay, Number(n)]]));
      else p.shares!.push({
        day: r.day, harness: r.harness, client: r.client, project: r.project, model: r.model, sessions: r.sessions, messages: Number(r.messages),
        ...(Object.fromEntries(COUNTERS.map((c) => [c, Number(r[c])])) as Counters),
      });
    }
    // Rows came or went since the checksums were read. If they are undone before the next run, the parts look as they did.
    for (const [i, p] of batch.entries()) {
      for (const id of new Set([...Object.keys(expected[i]!), ...Object.keys(p.seen)])) {
        if (expected[i]![id]?.[0] !== p.seen[id]?.[0]) delete partitions[id];
      }
    }
  }

  const state: State = { origin, sinceDay, checkedDay: usable?.checkedDay ?? null, triedAt: usable?.triedAt ?? null, partitions, paths };
  return { state, shares: paths, rebuilt: usable === null, pathsRead: toRead.length, moved, maxText };
}

/** The rows of the full computation, added up from the shares that `owned` admits. */
export function sumShares(
  shares: Iterable<PathState>,
  owned: (r: { day: string; machine: string; harness: string; client: string }) => boolean,
): Computed {
  type Labels = Pick<Share, "day" | "harness" | "client" | "project" | "model"> & { machine: string };
  const groups = new Map<string, { row: Labels & Counters; sessions: Set<string>; paths: number; messages: number }>();
  let sourcePaths = 0;
  for (const { machine, shares: own } of shares) {
    let counts = false;
    for (const s of own ?? []) {
      if (!owned({ day: s.day, machine, harness: s.harness, client: s.client })) continue;
      counts = true;
      const key = [s.day, machine, s.harness, s.client, s.project, s.model].join("\0");
      let g = groups.get(key);
      if (!g) {
        const zero = Object.fromEntries(COUNTERS.map((c) => [c, 0])) as Counters;
        const labels = { day: s.day, machine, harness: s.harness, client: s.client, project: s.project, model: s.model };
        g = { row: { ...labels, ...zero }, sessions: new Set(), paths: 0, messages: 0 };
        groups.set(key, g);
      }
      for (const id of s.sessions) g.sessions.add(id);
      for (const c of COUNTERS) g.row[c] += s[c];
      g.messages += s.messages;
      g.paths++;
    }
    if (counts) sourcePaths++;
  }
  return {
    rows: [...groups.values()].map((g) => ({ ...g.row, sessions: g.sessions.size, messages: g.messages, source_paths: g.paths })),
    sourcePaths,
  };
}
