// Top threads: name each Claude session by its T3 thread title where this Mac can see it.
// The dashboard runs on the M1, so the M1's own T3 state is read here, READ-ONLY (normal open, then an immutable open
// when the WAL sidecars are unavailable, as the shipper does since #241). Only thread ids and titles are read, never
// messages. Any failure means "no title", never a page error.
// TODO(phase B): the M4's usage writer adds a thread-title map to the file it already sends every 60 s; until then
// M4 threads carry a session label ("M4 · <project>").
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { openWorkspaceDb } from "../lib/sqlite-readonly";

/** One Claude session's T3 binding. Membership is the binding itself: a thread with no title yet, or one deleted in T3
 * while the session still sends requests, is still a T3 thread with an id to copy. */
export type T3Thread = { threadId: string; title: string | null; deleted?: boolean };
export const T3_STATE = join(homedir(), ".t3/userdata/statev2.sqlite");

/** Claude session id → its T3 thread, from one T3 state file. Throws when the file cannot be read. */
export function readT3Threads(path: string): Map<string, T3Thread> {
  if (!existsSync(path)) throw Error("T3 state not found");
  let db: Database | undefined;
  try {
    db = openWorkspaceDb(path);
    const rows = db.query<{ session: unknown; thread_id: unknown; title: unknown; deleted: unknown }, []>(`SELECT
      json_extract(b.payload_json, '$.nativeThreadRef.nativeId') AS session, t.thread_id, t.title,
      t.deleted_at IS NOT NULL AS deleted
      FROM orchestration_v2_projection_provider_threads b
      JOIN orchestration_v2_projection_threads t ON t.thread_id = b.thread_id
      WHERE b.driver = 'claudeAgent'`).all();
    const out = new Map<string, T3Thread>();
    // A session bound twice keeps its best binding: a live thread over a deleted one, a titled one over a blank one.
    const rank = (x: T3Thread) => (x.deleted ? 0 : 2) + (x.title ? 1 : 0);
    for (const r of rows) {
      if (typeof r.session !== "string" || !r.session || typeof r.thread_id !== "string" || !r.thread_id) continue;
      const title = typeof r.title === "string" && r.title.trim() ? r.title.trim() : null;
      const next: T3Thread = r.deleted ? { threadId: r.thread_id, title, deleted: true } : { threadId: r.thread_id, title };
      const prior = out.get(r.session);
      if (!prior || rank(next) > rank(prior)) out.set(r.session, next);
    }
    return out;
  } finally { db?.close(); }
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
 * Only this Mac's state can prove a session is NOT a T3 thread: the shipper's harness tag says "claude" for some T3
 * threads, so it is trusted only when it says "t3". M4 rows carry a session label until phase B. */
export function threadName(row: SessionRow, threads: Map<string, T3Thread> | null, local = "m1"): ThreadName {
  const sid = row.session_id ?? "";
  const mac = macName(row.machine), project = row.project?.trim() || null;
  if (!sid) return { title: "Requests with no session id", where: "the hub could not tell which session sent them",
    t3: false, threadId: null, copy: null };
  // Without a folder the session's own short id keeps rows apart ("M4 session 3f2a9c1e", not six "M4 · no folder").
  const label = (m: string) => project ? `${m} · ${project}` : `${m} session ${sid.slice(0, 8)}`;
  const t3 = threads?.get(sid);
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
  return { title: label(mac), where: row.harness === "t3" ? `T3 thread on the ${mac}` : `on the ${mac}, no title yet`,
    t3: row.harness === "t3", threadId: null, copy: session };
}
