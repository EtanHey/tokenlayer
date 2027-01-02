import { Database } from "bun:sqlite";
import type { Source, Stopped, Thread } from "./filter";
import { hubRefusal } from "./refusal";
import type { Cut } from "./relaunch";

type Row = {
  thread_id: string; title: string | null; project: string | null; archived_at: string | null; payload: string;
  completed_at: string; model: string | null;
};
type Parent = Pick<Row, "title" | "project" | "archived_at" | "payload"> & { deleted_at: string | null };
type Shell = {
  createdBy?: unknown; settledOverride?: unknown; snoozedUntil?: unknown; limitRecovery?: { snooze?: unknown; autoResume?: unknown } | null;
  lineage?: { parentThreadId?: unknown; relationshipToParent?: unknown };
  /** T3 leaves these out or null when they do not apply. */
  delegatedFrom?: { title?: unknown } | null; launchedFrom?: object | null; linkOrigin?: object | null;
};

const time = (v: unknown) => {
  const ms = typeof v === "string" ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms)) throw Error("T3 state unreadable");
  return ms;
};
const iso = (ms: number) => new Date(ms).toISOString();
/** The hub's name for the model: T3 may add a context size, as in "[1m]". */
const hubModel = (model: string) => model.replace(/\[[^\]]*\]$/, "");
const shell = (payload: string) => {
  const s = JSON.parse(payload) as Shell;
  // `snoozedUntil` may be left out by T3's own contract.
  if (typeof s.createdBy !== "string" || !("settledOverride" in s)) throw Error("T3 state unreadable");
  return s;
};
const child = (s: Shell) => s.lineage?.relationshipToParent === "subagent";
/** Who started a thread, by a positive mark only: `createdBy: "agent"` alone also covers the owner's own command line. */
function sourceOf(id: string, s: Shell): Source {
  if (s.createdBy !== "agent") return s.createdBy === "user" ? "owner" : "system";
  if (child(s)) return "child";
  if (s.delegatedFrom) return "remote child";
  if (s.launchedFrom) return "agent";
  // A move to another Mac makes the thread anew there, whoever's it was.
  if (id.startsWith("thread:import:")) return "moved";
  return s.linkOrigin ? "remote agent" : "outside";
}
// Migration 193 removed the full run indexes. Match the partial fold index and
// keep the thread check as a filter so SQLite cannot walk a whole thread instead.
const itemsOf = (owner: "r" | "s") =>
  `i.run_id = ${owner}.run_id AND i.inline_work_output >= 0 AND +i.thread_id = ${owner}.thread_id`;
/** Somebody pressed Stop, or an agent cancelled it: on this turn, or on the parent's turn that delegated the thread. */
const STOP = `(EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items i
    WHERE ${itemsOf("r")} AND i.type = 'run_interrupt_request' AND i.status <> 'cancelled')
  OR EXISTS (SELECT 1 FROM orchestration_v2_projection_subagents s
    CROSS JOIN orchestration_v2_projection_turn_items i
    WHERE s.child_thread_id = r.thread_id AND ${itemsOf("s")}
      AND i.type = 'run_interrupt_request' AND i.status <> 'cancelled')) AS stop`;
const THREAD = `t.thread_id, t.title, p.title AS project, t.archived_at, t.payload_json AS payload,
  r.completed_at, json_extract(r.payload_json, '$.modelSelection.model') AS model`;
const FROM = `JOIN orchestration_v2_projection_runs r ON r.thread_id = f.thread_id AND r.ordinal = f.ordinal
JOIN orchestration_v2_projection_threads t ON t.thread_id = f.thread_id
LEFT JOIN projection_projects p ON p.project_id = t.project_id
WHERE t.deleted_at IS NULL`;

function threadOf(db: Database) {
  const parent = db.query<Parent, [string]>(`
SELECT t.title, p.title AS project, t.archived_at, t.deleted_at, t.payload_json AS payload FROM orchestration_v2_projection_threads t
LEFT JOIN projection_projects p ON p.project_id = t.project_id WHERE t.thread_id = ?`);
  // T3's event log says the same, but T3 empties it after a while.
  // Sort the matching receipts locally. Unary + keeps SQLite from walking the global sequence index backwards.
  const settle = db.query<{ command_type: string }, [string]>(`
SELECT command_type FROM orchestration_command_receipts WHERE aggregate_kind = 'thread' AND aggregate_id = ?
  AND status = 'accepted' AND command_type IN ('thread.settle', 'thread.auto-settle') ORDER BY +result_sequence DESC LIMIT 1`);
  /**
   * T3 settles a delegated child by itself as soon as its parent has the result, also when that result is "failed". So its
   * own settle says that the run ended, not that the work is done; anybody else's does.
   */
  const settled = (id: string, s: Shell) => s.settledOverride === "settled" &&
    !((child(s) || s.delegatedFrom) && settle.get(id)?.command_type === "thread.auto-settle");
  return (r: Row, model = r.model): Thread => {
    const s = shell(r.payload), above: Thread["above"] = [], seen = new Set<unknown>([r.thread_id]);
    let up: Thread["parent"] = null;
    // Every thread above, to the top. The state file has a parent on the other Mac by its title only.
    for (let at = s; ;) {
      if (at.delegatedFrom) above.push({ title: String(at.delegatedFrom.title ?? ""), project: "" });
      const id = at.lineage?.parentThreadId;
      if (!child(at) || seen.has(id)) break;
      seen.add(id);
      const p = typeof id === "string" ? parent.get(id) : null, first = at === s;
      if (!p || first && p.deleted_at !== null) { up = "missing"; break; }
      at = first ? shell(p.payload) : JSON.parse(p.payload) as Shell; above.push({ title: p.title ?? "", project: p.project ?? "" });
      if (first) up = { settled: at.settledOverride === "settled", archived: p.archived_at !== null };
    }
    if (typeof model !== "string") throw Error("T3 state unreadable");
    return {
      id: r.thread_id, title: r.title ?? "", project: r.project ?? "", source: sourceOf(r.thread_id, s),
      settled: settled(r.thread_id, s), archived: r.archived_at !== null,
      snoozedUntil: s.snoozedUntil == null ? null : time(s.snoozedUntil), snoozedByT3: s.limitRecovery?.snooze === true,
      resumes: s.limitRecovery?.autoResume === true, model: hubModel(model), parent: up, above,
    };
  };
}

/**
 * Threads, delegated children included (`t3 thread list` leaves those out), whose newest failed run ended in the hub's
 * refusal at or after `since`. Reads T3's state file and never writes it. Throws when the file or its shape is not what
 * this expects: a T3 update that moves things must not read as "nothing is stopped".
 */
export function stoppedThreads(path: string, since: number, only?: string): Stopped[] {
  using db = new Database(path, { readonly: true });
  // Preserve the old winners for equal ordinals. The old run index was read
  // backwards. After its removal the thread/type index supplied ties in key order.
  const legacy = db.query("SELECT 1 FROM sqlite_schema WHERE name = 'orchestration_v2_projection_turn_items_run_ordinal_idx'").get();
  const newest = legacy ? "i.ordinal DESC, i.rowid DESC" : "i.ordinal DESC, i.type, i.status, i.rowid";
  // Intersect the status index with recent rowids before fetching payloads. Every failure
  // qualifies for the partial last-executed index, whose date follows the null flag.
  const rows = db.query<Row & { run: number; started: string | null; later: number; unstarted: number; stop: number; message: string | null; code: string | null }, Record<string, string>>(`
WITH f AS (
  SELECT k.thread_id, max(r.ordinal) AS ordinal
  FROM orchestration_v2_projection_threads k
  CROSS JOIN orchestration_v2_projection_runs r ON r.thread_id = k.thread_id
  WHERE r.status = 'failed' ${only === undefined ? "" : "AND k.thread_id = $only"}
  AND r.rowid IN (SELECT recent.rowid FROM orchestration_v2_projection_runs recent
    WHERE recent.thread_id = k.thread_id AND (recent.completed_at IS NULL) = 0 AND recent.completed_at >= $since
      AND recent.status <> 'queued' AND NOT (recent.status = 'cancelled' AND json_extract(recent.payload_json, '$.startedAt') IS NULL))
  GROUP BY k.thread_id
)
SELECT ${THREAD}, r.ordinal AS run, json_extract(r.payload_json, '$.startedAt') AS started,
  EXISTS (SELECT 1 FROM orchestration_v2_projection_runs l WHERE l.thread_id = r.thread_id AND l.ordinal > r.ordinal) AS later,
  coalesce((SELECT l.completed_at IS NULL AND json_extract(l.payload_json, '$.startedAt') IS NULL FROM orchestration_v2_projection_runs l
    WHERE l.thread_id = r.thread_id AND l.ordinal > r.ordinal ORDER BY l.ordinal DESC LIMIT 1), 0) AS unstarted,
  ${STOP},
  (SELECT json_extract(i.payload_json, '$.text') FROM orchestration_v2_projection_turn_items i
    WHERE ${itemsOf("r")} AND i.type IN ('assistant_message', 'user_message') ORDER BY ${newest} LIMIT 1) AS message,
  (SELECT json_extract(i.payload_json, '$.failure.code') FROM orchestration_v2_projection_turn_items i
    WHERE ${itemsOf("r")} AND i.type = 'error' ORDER BY ${newest} LIMIT 1) AS code
FROM f ${FROM}`).all({ $since: iso(since), ...(only === undefined ? {} : { $only: only }) });
  const thread = threadOf(db);
  return rows.flatMap((r): Stopped[] => {
    const refusal = hubRefusal(r.message, r.code);
    return refusal ? [{ ...thread(r, refusal.model ?? r.model), latest: !r.later, unstarted: !!r.unstarted, stopped: !!r.stop,
      run: r.run, startedAt: time(r.started ?? r.completed_at), refusedAt: time(r.completed_at), refusal }] : [];
  });
}

/** T3 ends a turn that its own restart cut as `cancelled`, and only then adds this note to it. */
const NOTE = "i.type = 'system_notice' AND i.turn_item_id LIKE '%:signal:server-recovery'";
/**
 * Threads whose newest cut turn was cut by the relaunch: by the old server while it shut down (at or after `previous`,
 * its own start), or by the new one while it started. A Stop, by a person or by the parent, leaves a request on the turn
 * even when the relaunch then cut it; that is how the two are told apart.
 * An earlier restart between observations needs its own evidence. The run must have begun on or after
 * the previous server start, otherwise that server itself could have recovered it during our first look.
 */
export function cutThreads(path: string, previous: number, startedAt: number, only?: string): (Cut & { earlierRestart: boolean; laterRestart: boolean })[] {
  using db = new Database(path, { readonly: true });
  // Last-executed omits cancellations without a start. Instead enumerate each thread's
  // provider instances from the covering index, then seek by date within each (including NULL).
  const rows = db.query<Row & { run: number; earlier: number; subsequent: number; later: number; continued: number; continuation: number; stop: number; turn: string | null; asked: number }, Record<string, string>>(`
WITH f AS (
  SELECT k.thread_id, max(r.ordinal) AS ordinal,
    max(CASE WHEN json_extract(i.payload_json, '$.title') = 'Server restarted'
      AND json_extract(r.payload_json, '$.startedAt') >= $boot
      AND json_extract(r.payload_json, '$.startedAt') < r.completed_at THEN r.ordinal END) AS subsequent,
    max(CASE WHEN r.completed_at < $started AND json_extract(i.payload_json, '$.title') = 'Server restarted' THEN r.ordinal END) AS earlier
  FROM orchestration_v2_projection_threads k
  CROSS JOIN orchestration_v2_projection_runs r ON r.thread_id = k.thread_id
  CROSS JOIN orchestration_v2_projection_turn_items i ON ${itemsOf("r")} AND ${NOTE}
  WHERE r.status = 'cancelled' ${only === undefined ? "" : "AND k.thread_id = $only"}
    AND r.rowid IN (
      SELECT recent.rowid FROM (
        SELECT DISTINCT provider_instance_id FROM orchestration_v2_projection_runs instances
        WHERE instances.thread_id = k.thread_id
      ) providers
      CROSS JOIN orchestration_v2_projection_runs recent
      WHERE recent.thread_id = k.thread_id AND recent.provider_instance_id IS providers.provider_instance_id
        AND (recent.completed_at IS NULL) = 0 AND recent.completed_at >= $previous)
    AND (json_extract(i.payload_json, '$.title') = 'Server shut down' OR r.completed_at >= $started
      OR (json_extract(i.payload_json, '$.title') = 'Server restarted'
        AND json_extract(r.payload_json, '$.startedAt') >= $previous
        AND json_extract(r.payload_json, '$.startedAt') < r.completed_at))
  GROUP BY k.thread_id
)
SELECT ${THREAD}, r.ordinal AS run, f.earlier IS r.ordinal AS earlier, f.subsequent IS r.ordinal AS subsequent,
  EXISTS (SELECT 1 FROM orchestration_v2_projection_runs l WHERE l.thread_id = r.thread_id AND l.ordinal > r.ordinal) AS later,
  EXISTS (SELECT 1 FROM orchestration_v2_projection_runs l WHERE l.thread_id = r.thread_id AND l.ordinal > r.ordinal
    AND json_extract(l.payload_json, '$.restartContinuationOfRunId') = r.run_id) AS continued,
  json_extract(r.payload_json, '$.restartContinuationOfRunId') IS NOT NULL AS continuation,
  ${STOP},
  (SELECT v.status FROM orchestration_v2_projection_provider_turns v JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = v.run_attempt_id
    WHERE a.run_id = r.run_id ORDER BY a.attempt_ordinal DESC, v.ordinal DESC LIMIT 1) AS turn,
  EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items i WHERE ${itemsOf("r")} AND i.status <> 'completed'
    AND i.type IN ('approval_request', 'user_input_request', 'secret_request')) AS asked
FROM f ${FROM}`).all({ $previous: iso(previous), $boot: iso(startedAt), $started: iso(Math.max(previous, startedAt - 5 * 60_000)), ...(only === undefined ? {} : { $only: only }) });
  const thread = threadOf(db);
  return rows.map(r => ({ ...thread(r), earlierRestart: !!r.earlier, laterRestart: !!r.subsequent,
    run: r.run, latest: !r.later, cutAt: time(r.completed_at), byT3: !!r.continued, continuation: !!r.continuation,
    stopped: !!r.stop, over: r.turn !== null && ["completed", "failed", "interrupted"].includes(r.turn), asked: !!r.asked }));
}

/** A lost reply stays unresolved even past the scan windows. A gap in the projection proves nothing. */
export function outcome(path: string, id: string, run: number): "continued" | "ended" | "unconfirmed" {
  using db = new Database(path, { readonly: true });
  const row = db.query<Row & { run: number; stop: number; deleted_at: string | null }, [string]>(`
SELECT ${THREAD}, r.ordinal AS run, t.deleted_at, ${STOP}
FROM orchestration_v2_projection_runs r
JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
LEFT JOIN projection_projects p ON p.project_id = t.project_id
WHERE r.thread_id = ? ORDER BY r.ordinal DESC LIMIT 1`).get(id);
  if (!row || row.run < run) return "unconfirmed";
  if (row.run > run) return "continued";
  if (row.stop || row.deleted_at !== null || row.archived_at !== null) return "ended";
  const t = threadOf(db)(row);
  return t.settled || t.parent && t.parent !== "missing" && (t.parent.settled || t.parent.archived) ? "ended" : "unconfirmed";
}
