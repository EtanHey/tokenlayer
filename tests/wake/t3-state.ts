import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** A T3 state file with only the tables and columns the wake job reads, in the shape of T3 0.1.18-nightly.20261224. */
export const all = (model = "claude-opus-5-6", wait = "14h9m31s") =>
  `All credentials for model ${model} are cooling down via provider claude (last error: rate_limit_error: limit) (retry after ${wait})`;
export const shown = {
  429: (body = all()) => ({ message: `API Error: Request rejected (429) · ${body}`, code: "api_error_429" }),
  401: (body = all()) => ({ message: `Failed to authenticate. API Error: 401 ${body}`, code: "api_error_401" }),
  503: () => ({ message: "API Error: 503 auth_unavailable: no auth available (providers=claude, model=claude-opus-5-6; blocked: quota cooldown (1), other (1)); check Claude", code: "api_error_503" }),
};
export type Fixture = {
  id: string; title?: string; project?: string; createdBy?: string; settled?: boolean; archived?: boolean; deleted?: boolean;
  snoozedUntil?: number | null; parent?: string; relationship?: string; model?: string;
  /** Who settled it, oldest first, for a settled thread. By default somebody did. "refused": T3 turned the command down. */
  settledBy?: ("T3" | "somebody" | "somebody, refused")[];
  /** What T3 notes for a used-up account: whether the snooze is its own, and whether it will go on by itself. */
  recovery?: { snooze?: boolean; autoResume: boolean };
  /** Who started it, for an agent's thread that is no child here. By default a thread here launched it. */
  from?: "agent" | "remote agent" | "outside" | { remoteParent: string };
  /** Fields that T3 left out of this thread. */
  without?: string[];
  /** Oldest first. */
  runs: Run[];
};
type Run = {
  status: string; at: number; message?: string; code?: string;
  /** When it began, when that is not `at`, its end. */
  began?: number;
  /** What T3 adds to a turn its own restart cut. */
  note?: "Server shut down" | "Server restarted";
  /** Somebody asked this turn to stop. */
  stop?: boolean;
  /** T3's continuation of the run with this number (1 is the oldest). */
  continues?: number;
  /** How the agent's part ended, when not like the run. */
  turn?: string;
  /** A question to a person that was still open. */
  asked?: boolean;
};
/** A turn that a relaunch cut, as seen on a real throwaway T3. */
export const cut = (at: number, note: Run["note"] = "Server shut down"): Run => ({ status: "cancelled", at, note });
export function t3State(path: string, threads: Fixture[]) {
  mkdirSync(dirname(path), { recursive: true });
  using db = new Database(path, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  const v2 = "orchestration_v2_projection_";
  const table = (name: string, columns: string) => { db.run(`DROP TABLE IF EXISTS ${name}`); db.run(`CREATE TABLE ${name} (${columns})`); };
  table("projection_projects", "project_id TEXT PRIMARY KEY, title TEXT");
  table(v2 + "threads", "thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT");
  table(v2 + "runs", "run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT, completed_at TEXT, payload_json TEXT");
  table(v2 + "turn_items", "turn_item_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, ordinal INTEGER, type TEXT, status TEXT, payload_json TEXT");
  table(v2 + "run_attempts", "attempt_id TEXT PRIMARY KEY, run_id TEXT, attempt_ordinal INTEGER, status TEXT");
  table(v2 + "provider_turns", "provider_turn_id TEXT PRIMARY KEY, run_attempt_id TEXT, ordinal INTEGER, status TEXT");
  table(v2 + "subagents", "subagent_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, child_thread_id TEXT");
  table("orchestration_command_receipts", "command_id TEXT PRIMARY KEY, aggregate_kind TEXT, aggregate_id TEXT, result_sequence INTEGER, status TEXT, command_type TEXT");
  const iso = (ms: number) => new Date(ms).toISOString();
  for (const t of threads) {
    const project = t.project ?? "work";
    db.run("INSERT OR IGNORE INTO projection_projects VALUES (?, ?)", [project, project]);
    db.run(`INSERT INTO ${v2}threads VALUES (?, ?, ?, ?, ?, ?)`, [t.id, project, t.title ?? t.id,
      t.archived ? iso(0) : null, t.deleted ? iso(0) : null, JSON.stringify({ createdBy: t.createdBy ?? "agent", creationSource: "mcp",
        settledOverride: t.settled ? "settled" : null, snoozedUntil: t.snoozedUntil == null ? null : iso(t.snoozedUntil), limitRecovery: t.recovery ?? null,
        delegatedFrom: typeof t.from === "object" ? { environmentId: "m4", threadId: "far", title: t.from.remoteParent } : null,
        ...(t.parent || (t.from ?? "agent") !== "agent" ? {} : { launchedFrom: { threadId: "lead" } }),
        ...(t.from === "remote agent" ? { linkOrigin: { sessionId: "s", label: "m4" } } : {}),
        lineage: { parentThreadId: t.parent ?? null, relationshipToParent: t.relationship ?? (t.parent ? "subagent" : null) },
      }, (key, value) => t.without?.includes(key) ? undefined : value)]);
    // Newest first, so that only T3's own numbers tell the order.
    if (t.settled) (t.settledBy ?? ["somebody"]).map((by, i) => [by, i] as const).reverse().forEach(([by, i]) =>
      db.run("INSERT INTO orchestration_command_receipts VALUES (?, 'thread', ?, ?, ?, ?)",
        [`settle:${t.id}:${i}`, t.id, i + 1, by.endsWith("refused") ? "rejected" : "accepted", by === "T3" ? "thread.auto-settle" : "thread.settle"]));
    // The parent's first turn delegated it.
    if (t.parent) db.run(`INSERT INTO ${v2}subagents VALUES (?, ?, ?, ?)`, [`task:${t.id}`, t.parent, `${t.parent}:1`, t.id]);
    t.runs.forEach((r, i) => {
      const run = `${t.id}:${i + 1}`;
      db.run(`INSERT INTO ${v2}runs VALUES (?, ?, ?, ?, ?, ?)`, [run, t.id, i + 1, r.status, r.status === "running" || r.status === "queued" ? null : iso(r.at),
        JSON.stringify({ startedAt: r.status === "queued" ? null : iso(r.began ?? r.at), modelSelection: { model: t.model ?? "claude-opus-5-6" }, ...(r.continues ? { restartContinuationOfRunId: `${t.id}:${r.continues}` } : {}) })]);
      db.run(`INSERT INTO ${v2}run_attempts VALUES (?, ?, 1, ?)`, [`attempt:${run}`, run, r.status]);
      db.run(`INSERT INTO ${v2}provider_turns VALUES (?, ?, 1, ?)`, [`turn:${run}`, `attempt:${run}`, r.turn ?? r.status]);
      const item = (n: number, type: string, payload: object, status = "completed", id = `${run}:${n}`) =>
        db.run(`INSERT INTO ${v2}turn_items VALUES (?, ?, ?, ?, ?, ?, ?)`, [id, t.id, run, (i + 1) * 1000 + n, type, status, JSON.stringify(payload)]);
      item(1, "user_message", { text: "do it" });
      if (r.message) item(2, "assistant_message", { text: r.message });
      if (r.code) item(3, "error", { failure: { code: r.code } }, "failed");
      if (r.asked) item(4, "user_input_request", {}, "cancelled");
      if (r.stop) item(5, "run_interrupt_request", { title: "Interrupt requested" }, "completed", `turn-item:run:${run}:signal:interrupt-request`);
      if (r.note) item(6, "system_notice", { title: r.note }, "completed", `turn-item:run:${run}:signal:server-recovery`);
    });
  }
}
