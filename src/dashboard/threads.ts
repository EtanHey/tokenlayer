// Top threads: name each Claude session by its T3 thread title where this Mac can see it.
// The dashboard runs on the M1, so the M1's own T3 state is read here, READ-ONLY (normal open, then an immutable open
// when the WAL sidecars are unavailable, as the shipper does since #241). Only thread ids and titles are read, never
// messages. Any failure means "no title", never a page error.
import { homedir } from "node:os";
import { join } from "node:path";
import { capTitle, THREAD_CAP, THREAD_ID } from "../lib/thread-titles";
import { openWorkspaceDb } from "../lib/sqlite-readonly";
import { displayProject } from "../usage-daily/project";
import type { M4ThreadTitles } from "./m4-threads";

/** One Claude session's T3 binding. Membership is the binding itself: a thread with no title yet, or one deleted in T3
 * while the session still sends requests, is still a T3 thread with an id to copy. */
export type T3Thread = { threadId: string; title: string | null; deleted?: boolean };
export const T3_STATE = join(homedir(), ".t3/userdata/statev2.sqlite");

/** Claude session id → its T3 thread, from one T3 state file. Throws when the file cannot be read. */
export function readT3Threads(path: string, range?: { since: string; until: string }): Map<string, T3Thread> {
  using db = openWorkspaceDb(path);
  const rows = db.query<{ session: unknown; thread_id: unknown; title: unknown; deleted: number }, string[]>(`SELECT
    json_extract(b.payload_json,'$.nativeThreadRef.nativeId') session, t.thread_id, t.title,
    t.deleted_at IS NOT NULL deleted
    FROM orchestration_v2_projection_provider_threads b
    JOIN orchestration_v2_projection_threads t USING(thread_id)
    WHERE b.driver='claudeAgent'${range ? " AND b.updated_at BETWEEN ? AND ? ORDER BY b.updated_at DESC, b.provider_thread_id" : ""}`)
    .iterate(...(range ? [range.since, range.until] : []));
  const out = new Map<string, T3Thread>();
  // Keep the live binding over a deleted one, then prefer a title.
  const rank = (x: T3Thread) => Number(!x.deleted) * 2 + Number(!!x.title);
  for (const { session, thread_id, title, deleted } of rows) {
    if (typeof session !== "string" || !session || typeof thread_id !== "string" || !thread_id) continue;
    if (range && (!THREAD_ID.test(session) || !THREAD_ID.test(thread_id))) continue;
    let clean = typeof title === "string" ? title.trim() : "";
    if (range) clean = capTitle(clean);
    const next: T3Thread = { threadId: thread_id, title: clean || null };
    if (deleted) next.deleted = true;
    const prior = out.get(session);
    if (prior ? rank(next) > rank(prior) : !range || out.size < THREAD_CAP) out.set(session, next);
  }
  return out;
}

/** A briefly cached reader: one read per `ttlMs`. A failed read is null (no titles, and no claim either way about
 * which sessions are T3 threads) for the same period. */
export function t3ThreadSource(path = T3_STATE, ttlMs = 60_000, clock = Date.now) {
  let at = -Infinity, cached: Map<string, T3Thread> | null = null;
  return () => {
    if (clock() - at < ttlMs) return cached;
    try { cached = readT3Threads(path); } catch { cached = null; }
    at = clock();
    return cached;
  };
}

export type SessionRow = { session_id: string; machine?: string | null; harness?: string | null; project?: string | null };
export type ThreadName = {
  title: string;
  /** The quiet second line: project and Mac, or why there is no title. */
  where: string;
  t3: boolean;
  threadId: string | null;
  /** What the copy button copies: the T3 thread id for T3 rows, else the session id; null when there is no id. */
  copy: { value: string; kind: "thread" | "session" } | null;
};

const macName = (m?: string | null) => m ? m.toUpperCase() : null;

/** The row's name and copy target. `threads` holds this Mac's T3 threads (null when its state could not be read).
 * The bounded M4 snapshot can prove membership through a match. The shipper can tag T3 threads as "claude". */
export function threadName(row: SessionRow, threads: Map<string, T3Thread> | null, local = "m1", m4?: M4ThreadTitles): ThreadName {
  const sid = row.session_id ?? "";
  const mac = macName(row.machine), project = displayProject(row.project?.trim() ?? "") || null;
  if (!sid) return { title: "Requests with no session id", where: "the hub could not tell which session sent them",
    t3: false, threadId: null, copy: null };
  // Without a folder the session's own short id keeps rows apart ("M4 session 3f2a9c1e", not six "M4 · no folder").
  const label = (m: string) => project ? `${m} · ${project}` : `${m} session ${sid.slice(0, 8)}`;
  const remote = row.machine === "m4" && local !== "m4";
  const t3 = (remote ? m4?.threads : threads)?.get(sid);
  if (t3) {
    const here = mac ?? macName(local)!;
    const gone = t3.deleted ? ", deleted in T3" : "";
    return t3.title
      ? { title: t3.title, where: [project, `on the ${here}`].filter(Boolean).join(", ") + gone,
        t3: true, threadId: t3.threadId, copy: { value: t3.threadId, kind: "thread" } }
      : { title: label(here), where: `T3 thread on the ${here}, ` + (t3.deleted ? "deleted in T3" : "no title yet"),
        t3: true, threadId: t3.threadId, copy: { value: t3.threadId, kind: "thread" } };
  }
  const session = { value: sid, kind: "session" as const };
  if (!mac) return { title: `Claude session ${sid.slice(0, 8)}`, where: "no Mac or folder recorded",
    t3: false, threadId: null, copy: session };
  if (row.machine === local) return threads
    ? { title: project ? `Claude Code in ${project}` : "Claude Code", where: `on the ${mac}, not a T3 thread`, t3: false, threadId: null, copy: session }
    : { title: label(mac), where: `on the ${mac}, T3 titles unavailable`, t3: false, threadId: null, copy: session };
  const reason = remote ? m4?.reason ?? (m4?.threads ? "no recent title in the M4 snapshot" : "M4 titles unavailable") : "no title yet";
  const where = row.harness === "t3" ? `T3 thread on the ${mac}` : `on the ${mac}`;
  return { title: label(mac), where: remote || row.harness !== "t3" ? `${where}, ${reason}` : where,
    t3: row.harness === "t3", threadId: null, copy: session };
}
