// What each session file gives to the daily table, kept between runs so that a run reads only the files that changed.
//
// A run compares the store with what the last run saw, and never trusts a time: `ingested_at` is set when an insert
// starts, not when it lands, clocks step, and rows also disappear (retention). So:
// 1. Every partition of session_events has a signature: its parts' names and hashes. Any insert, merge, drop or replace
//    changes it.
// 2. In a partition whose signature changed, every path gets a checksum over its rows, from narrow columns, never `raw`.
// 3. A path with another checksum in any partition is worked out again from all its rows, by the rule of the full
//    computation (creditedCTEs). Other paths keep their shares.
// 4. The daily rows are the sum of all shares. rollup.ts compares them with usage_daily, as it always did.
//
// Rows may arrive while a run reads. The signatures are read first, so whatever lands later changes them again for the
// next run: a path may be read twice, never missed.
//
// The file is a cache. Nothing is ever added to it, so losing it, an older copy of it, or two runs that write it at once
// cost time and never change a row. Missing, damaged, from other code or for another table: every path is read again.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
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
type PathState = {
  machine: string;
  path: string;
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
  /** Partition → signature at the moment before its checksums were read. */
  partitions: Record<string, string>;
  paths: Map<string, PathState>;
};
type StoredState = Omit<State, "paths"> & { paths: PathState[] };

const FORMAT = 1;
const TABLE = "tokenlayer.session_events";
const pathKey = (machine: string, path: string) => `${machine}\0${path}`;
const list = (values: readonly string[]) => values.map(sqlString).join(", ");
const COUNTERS = DAILY_COUNTERS.flatMap((c) => [c, `gits_${c}` as const]);

const SIGNATURES_SQL = `SELECT partition_id, hex(sipHash128(arraySort(groupArray((name, hash_of_all_files))))) AS signature
FROM system.parts WHERE database = 'tokenlayer' AND table = 'session_events' AND active
GROUP BY partition_id`;

/** Every stored column the rule reads, except those that are a function of the line itself (`content_hash`). */
export const checksumsSQL = (partitions: readonly string[]) => `SELECT _partition_id AS partition, machine, path,
       toString(sum(cityHash64(generation, byte_offset, content_hash, ingested_at, harness, session_id, cwd, ifNull(model, '')))) AS checksum,
       toString(toDate(max(ts))) AS last_day, count() AS n
FROM ${TABLE}
WHERE ts > toDateTime64(0, 3, 'UTC') AND _partition_id IN (${list(partitions)})
GROUP BY partition, machine, path
${readLimits()}`;

export function sharesSQL(paths: readonly Pick<PathState, "machine" | "path">[], partitions: readonly string[], sinceDay: string): string {
  const pairs = paths.map((p) => `(${sqlString(p.machine)}, ${sqlString(p.path)})`).join(", ");
  return `WITH ${creditedCTEs(
    ` AND e._partition_id IN (${list(partitions)}) AND (e.machine, e.path) IN (${pairs})`,
    `\n      AND toDate(c.context_ts, 'Asia/Jerusalem') >= toDate('${assertValidDay(sinceDay)}')`,
  )}
SELECT machine, path, toString(day) AS day, harness, client, project, model,
       arraySort(groupUniqArray(context_session)) AS sessions,
       count() AS messages,
       ${COUNTERS.map((c) => `sum(${c}) AS ${c}`).join(", ")}
FROM credited
GROUP BY machine, path, day, harness, client, project, model
${readLimits()}`;
}

/** Changes with any edit of the rule, with the server (its functions and time zones) and with the table itself. */
async function originOf(ch: ClickHouse): Promise<string> {
  const [row] = await ch.queryJSON<{ id: string }>(
    `SELECT concat(toString(uuid), ' ', version()) AS id FROM system.tables WHERE database = 'tokenlayer' AND name = 'session_events'`,
  );
  if (!row) throw new Error("tokenlayer.session_events does not exist");
  return sha256Hex([FORMAT, checksumsSQL([]), sharesSQL([], [], israelDay(0)), row.id].join("\n"));
}

async function readSignatures(ch: ClickHouse): Promise<Record<string, string>> {
  const rows = await ch.queryJSON<{ partition_id: string; signature: string }>(SIGNATURES_SQL);
  return Object.fromEntries(rows.map((r) => [r.partition_id, r.signature]));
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

/** Bounds of one read: its rows bound the memory, its text stays under the server's max_query_size (256 KiB). */
const BATCH_ROWS = 250_000;
const BATCH_TEXT = 100_000;

export function batches(paths: readonly PathState[]): PathState[][] {
  const out: PathState[][] = [];
  let rows = 0;
  let text = 0;
  // In table order, so that a batch reads neighbouring rows.
  for (const p of [...paths].sort((a, b) => (pathKey(a.machine, a.path) < pathKey(b.machine, b.path) ? -1 : 1))) {
    const n = Object.values(p.seen).reduce((sum, s) => sum + s[2], 0);
    const size = Buffer.byteLength(sqlString(p.machine) + sqlString(p.path)) + 6;
    if (!out.length || rows + n > BATCH_ROWS || text + size > BATCH_TEXT) {
      out.push([]);
      rows = 0;
      text = 0;
    }
    out.at(-1)!.push(p);
    rows += n;
    text += size;
  }
  return out;
}

type ShareRow = { machine: string; path: string; day: string; harness: string; client: string; project: string; model: string; sessions: string[]; messages: string | number }
  & Record<keyof Counters, string | number>;

export type Refreshed = {
  /** To store. Never the state that was passed in. */
  state: State;
  /** Every path's shares as of this run. */
  shares: Map<string, PathState>;
  /** True when nothing usable was stored. */
  rebuilt: boolean;
  pathsRead: number;
};

/** Bring the stored shares up to what session_events holds now, for the days from `sinceDay` on. */
export async function refreshShares(ch: ClickHouse, stored: State | null, sinceDay: string): Promise<Refreshed> {
  const origin = await originOf(ch);
  const usable = stored !== null && stored.origin === origin && stored.sinceDay <= sinceDay ? stored : null;
  const before = await readSignatures(ch);
  const known = usable?.partitions ?? {};
  const changed = Object.keys(before).filter((id) => known[id] !== before[id]).sort();
  const reread = new Set([...changed, ...Object.keys(known).filter((id) => !(id in before))]);

  const sums = new Map<string, { machine: string; path: string; seen: Record<string, Seen> }>();
  if (changed.length > 0) {
    const rows = await ch.queryJSON<{ partition: string; machine: string; path: string; checksum: string; last_day: string; n: string | number }>(checksumsSQL(changed));
    for (const r of rows) {
      const key = pathKey(r.machine, r.path);
      const entry = sums.get(key) ?? { machine: r.machine, path: r.path, seen: {} };
      entry.seen[r.partition] = [r.checksum, r.last_day, Number(r.n)];
      sums.set(key, entry);
    }
  }

  // An event of Israel day D is on UTC day D-1 or D, so a path without rows from D-1 on has no share in the window.
  const firstUtcDay = addDays(sinceDay, -1);
  const isActive = (p: PathState) => Object.values(p.seen).some((s) => s[1] >= firstUtcDay);
  const paths = new Map<string, PathState>();
  for (const key of new Set([...(usable?.paths.keys() ?? []), ...sums.keys()])) {
    const old = usable?.paths.get(key);
    const now = sums.get(key);
    const seen: Record<string, Seen> = { ...now?.seen };
    let same = old !== undefined;
    for (const [id, s] of Object.entries(old?.seen ?? {})) {
      if (reread.has(id)) same &&= now?.seen[id]?.[0] === s[0];
      else seen[id] = s;
    }
    for (const id of Object.keys(now?.seen ?? {})) same &&= old?.seen[id] !== undefined;
    if (Object.keys(seen).length === 0) continue;
    const { machine, path } = (now ?? old)!;
    const next: PathState = { machine, path, seen, shares: same ? old!.shares : null };
    if (!isActive(next)) next.shares = null;
    else if (next.shares) next.shares = next.shares.filter((s) => s.day >= sinceDay);
    paths.set(key, next);
  }

  const toRead = [...paths.values()].filter((p) => p.shares === null && isActive(p));
  for (const batch of batches(toRead)) {
    const partitions = [...new Set(batch.flatMap((p) => Object.keys(p.seen)))].sort();
    for (const p of batch) p.shares = [];
    for (const r of await ch.queryJSON<ShareRow>(sharesSQL(batch, partitions, sinceDay))) {
      paths.get(pathKey(r.machine, r.path))!.shares!.push({
        day: r.day, harness: r.harness, client: r.client, project: r.project, model: r.model, sessions: r.sessions, messages: Number(r.messages),
        ...(Object.fromEntries(COUNTERS.map((c) => [c, Number(r[c])])) as Counters),
      });
    }
  }

  const state: State = { origin, sinceDay, checkedDay: usable?.checkedDay ?? null, partitions: before, paths };
  if (toRead.length > 0) {
    // A part of already expired rows can land and be dropped again whole within minutes, which brings an older partition
    // back to the signature it had. If one changed while the shares were read, its paths are read again next time.
    const after = await readSignatures(ch);
    const moved = (id: string) => after[id] !== before[id];
    const read = new Set(toRead);
    state.paths = new Map([...paths].map(([key, p]) =>
      read.has(p) && Object.entries(p.seen).some(([id, s]) => s[1] < firstUtcDay && moved(id)) ? [key, { ...p, shares: null }] : [key, p]));
  }
  return { state, shares: paths, rebuilt: usable === null, pathsRead: toRead.length };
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
