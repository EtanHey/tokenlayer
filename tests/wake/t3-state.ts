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
export function t3State(path: string, threads: Fixture[], schema?: "before" | "after") {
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
  table("orchestration_command_receipts", "command_id TEXT PRIMARY KEY, aggregate_kind TEXT, aggregate_id TEXT, result_sequence INTEGER, status TEXT, command_type TEXT, accepted_at TEXT NOT NULL, error TEXT");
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
      db.run("INSERT INTO orchestration_command_receipts VALUES (?, 'thread', ?, ?, ?, ?, ?, NULL)",
        [`settle:${t.id}:${i}`, t.id, i + 1, by.endsWith("refused") ? "rejected" : "accepted", by === "T3" ? "thread.auto-settle" : "thread.settle", iso(i)]));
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
  db.exec(`ALTER TABLE ${v2}runs ADD COLUMN provider_instance_id TEXT`);
  db.exec(`ALTER TABLE ${v2}turn_items ADD COLUMN inline_work_output INTEGER NOT NULL DEFAULT 0`);
  // Keep the original minimal fixture for tests that assert display order for ties.
  if (!schema) return;
  // T3's complete index definitions on these tables (omit truncated and generated expressions).
  db.exec(`
    CREATE INDEX idx_orch_command_receipts_aggregate ON orchestration_command_receipts(aggregate_kind, aggregate_id);
    CREATE INDEX idx_orch_command_receipts_sequence ON orchestration_command_receipts(result_sequence);
    CREATE INDEX orchestration_command_receipts_legacy_thread_idx ON orchestration_command_receipts(command_type) WHERE command_type = 'legacy' AND aggregate_kind = 'thread';
    ALTER TABLE ${v2}runs ADD COLUMN provider_thread_id TEXT;
    ALTER TABLE ${v2}runs ADD COLUMN model_anchor INTEGER;
    ALTER TABLE ${v2}turn_items ADD COLUMN node_id TEXT;
    ALTER TABLE ${v2}turn_items ADD COLUMN updated_at TEXT;
    ALTER TABLE ${v2}turn_items ADD COLUMN parent_item_id TEXT;
    ALTER TABLE ${v2}turn_items ADD COLUMN provider_turn_id TEXT;
    ALTER TABLE ${v2}run_attempts ADD COLUMN thread_id TEXT;
    ALTER TABLE ${v2}run_attempts ADD COLUMN root_node_id TEXT;
    ALTER TABLE ${v2}provider_turns ADD COLUMN thread_id TEXT;
    ALTER TABLE ${v2}provider_turns ADD COLUMN provider_thread_id TEXT;
    ALTER TABLE ${v2}provider_turns ADD COLUMN node_id TEXT;
    ALTER TABLE ${v2}provider_turns ADD COLUMN payload_json TEXT;
    ALTER TABLE ${v2}subagents ADD COLUMN started_at TEXT;
    ALTER TABLE ${v2}subagents ADD COLUMN provider_thread_id TEXT;
    CREATE INDEX ${v2}subagents_provider_thread_idx ON ${v2}subagents(provider_thread_id, thread_id);
    CREATE INDEX ${v2}runs_thread_instance_idx ON ${v2}runs(thread_id, provider_instance_id, (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC);
    ALTER TABLE ${v2}subagents ADD COLUMN parent_node_id TEXT;
    ALTER TABLE ${v2}subagents ADD COLUMN status TEXT;
    ALTER TABLE ${v2}subagents ADD COLUMN completion_delivery_state TEXT;
    ALTER TABLE ${v2}subagents ADD COLUMN origin TEXT;
    CREATE INDEX ${v2}runs_recovery_idx ON ${v2}runs(status, thread_id) WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting');
    CREATE INDEX ${v2}turn_items_shell_pending_idx ON ${v2}turn_items(thread_id, run_id) WHERE type IN ('command_execution', 'dynamic_tool', 'subagent') AND status NOT IN ('completed', 'interrupted', 'failed', 'cancelled');
    CREATE INDEX ${v2}subagents_thread_idx ON ${v2}subagents(thread_id, started_at, subagent_id);
    CREATE INDEX ${v2}subagents_parent_node_idx ON ${v2}subagents(parent_node_id);
    CREATE INDEX ${v2}subagents_child_thread_idx ON ${v2}subagents(child_thread_id);
    CREATE UNIQUE INDEX ${v2}runs_thread_ordinal_idx ON ${v2}runs(thread_id, ordinal);
    CREATE INDEX ${v2}runs_provider_thread_idx ON ${v2}runs(provider_thread_id);
    CREATE INDEX ${v2}runs_thread_status_idx ON ${v2}runs(thread_id, status);
    CREATE UNIQUE INDEX ${v2}run_attempts_run_ordinal_idx ON ${v2}run_attempts(run_id, attempt_ordinal);
    CREATE INDEX ${v2}run_attempts_thread_idx ON ${v2}run_attempts(thread_id, run_id);
    CREATE INDEX ${v2}provider_turns_thread_idx ON ${v2}provider_turns(thread_id);
    CREATE UNIQUE INDEX ${v2}provider_turns_thread_ordinal_idx ON ${v2}provider_turns(provider_thread_id, ordinal);
    CREATE INDEX ${v2}turn_items_node_ordinal_idx ON ${v2}turn_items(node_id, ordinal);
    CREATE INDEX IF NOT EXISTS ${v2}turn_items_user_message_idx ON ${v2}turn_items(thread_id, ordinal, turn_item_id) WHERE type = 'user_message';
    CREATE INDEX ${v2}turn_items_failed_error_idx ON ${v2}turn_items( thread_id, run_id, node_id, updated_at DESC, ordinal DESC, turn_item_id DESC ) WHERE type = 'error' AND status = 'failed';
    CREATE INDEX orchestration_v2_provider_turns_codex_native_id_idx ON ${v2}provider_turns ( json_extract(payload_json, '$.nativeTurnRef.nativeId') ) WHERE json_extract(payload_json, '$.nativeTurnRef.driver') = 'codex';
    CREATE INDEX ${v2}turn_items_stop_request_idx ON ${v2}turn_items(thread_id, run_id) WHERE type = 'run_interrupt_request';
    CREATE INDEX IF NOT EXISTS ${v2}turn_items_waiting_link_idx ON ${v2}turn_items(thread_id, updated_at DESC, turn_item_id DESC) WHERE type = 'link_request' AND status = 'waiting';
    CREATE INDEX ${v2}turn_items_active_ordinal_idx ON ${v2}turn_items(thread_id, ordinal, turn_item_id) WHERE status IN ('pending', 'running', 'waiting');
    CREATE INDEX ${v2}subagents_settled_idx ON ${v2}subagents(thread_id, status, completion_delivery_state, run_id);
    CREATE INDEX ${v2}runs_delegated_delivery_idx ON ${v2}runs(thread_id) WHERE CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object' ELSE 0 END;
    CREATE INDEX IF NOT EXISTS ${v2}turn_items_conversation_idx ON ${v2}turn_items(thread_id, ordinal, type, run_id) WHERE type NOT IN ( 'command_execution', 'reasoning', 'file_change', 'file_search', 'web_search', 'dynamic_tool' );
    CREATE INDEX IF NOT EXISTS ${v2}runs_last_executed_idx ON ${v2}runs( thread_id, (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC ) WHERE status <> 'queued' AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL);
    CREATE INDEX IF NOT EXISTS ${v2}turn_items_thread_type_idx ON ${v2}turn_items(thread_id, type, status);
    CREATE INDEX IF NOT EXISTS ${v2}runs_run_status_idx ON ${v2}runs(run_id, status);
    CREATE INDEX ${v2}provider_turns_attempt_idx ON ${v2}provider_turns(run_attempt_id);
    CREATE INDEX IF NOT EXISTS ${v2}turn_items_message_ordinal_idx ON ${v2}turn_items( thread_id, json_extract(payload_json, '$.messageId'), ordinal ) WHERE type IN ('user_message', 'assistant_message') AND json_valid(payload_json);
    CREATE INDEX IF NOT EXISTS ${v2}turn_items_usage_limit_idx ON ${v2}turn_items(thread_id) WHERE type = 'error' AND status = 'failed' AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.failure.class') = 'usage_limit' ELSE 0 END;
    CREATE INDEX IF NOT EXISTS ${v2}subagents_routable_idx ON ${v2}subagents(thread_id, subagent_id) WHERE origin = 'provider_native' AND status = 'completed';
    CREATE INDEX IF NOT EXISTS ${v2}runs_delegated_task_idx ON ${v2}runs(thread_id, json_extract(payload_json, '$.delegatedTaskId')) WHERE json_valid(payload_json) AND json_extract(payload_json, '$.delegatedTaskId') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ${v2}runs_hidden_items_idx ON ${v2}runs(thread_id, status, run_id) WHERE status IN ('rolled_back', 'queued', 'cancelled');
    CREATE INDEX IF NOT EXISTS ${v2}run_attempts_superseded_idx ON ${v2}run_attempts(thread_id, run_id, root_node_id) WHERE status = 'superseded';
    CREATE INDEX ${v2}runs_scheduled_prompt_idx ON ${v2}runs(thread_id, json_extract(payload_json, '$.userMessageId'), ordinal) WHERE json_valid(payload_json) AND json_extract(payload_json, '$.userMessageId') GLOB 'scheduled-task-message:*';
    CREATE INDEX ${v2}runs_restart_continuation_idx ON ${v2}runs( thread_id, json_extract(payload_json, '$.restartContinuationOfRunId'), ordinal ) WHERE json_valid(payload_json) AND json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ${v2}runs_fresh_context_idx ON ${v2}runs(thread_id, ordinal) WHERE json_valid(payload_json) AND json_extract(payload_json, '$.freshContext') = 1;
    CREATE INDEX IF NOT EXISTS ${v2}run_attempts_root_latest_idx ON ${v2}run_attempts( run_id, root_node_id, attempt_ordinal DESC, attempt_id, status );
    CREATE INDEX ${v2}runs_model_anchor_idx ON ${v2}runs(thread_id, (completed_at IS NULL), completed_at, ordinal) WHERE status = 'completed' AND model_anchor = 1;
    CREATE INDEX ${v2}runs_started_idx ON ${v2}runs(thread_id, json_extract(payload_json, '$.startedAt'), ordinal) WHERE status = 'completed' AND json_valid(payload_json);
    CREATE INDEX IF NOT EXISTS ${v2}run_attempts_live_idx ON ${v2}run_attempts(thread_id, root_node_id) WHERE status IN ('pending','starting','running','waiting');
    CREATE INDEX IF NOT EXISTS ${v2}provider_turns_live_idx ON ${v2}provider_turns(thread_id, node_id) WHERE status IN ('starting','running','waiting');
    CREATE INDEX IF NOT EXISTS ${v2}provider_turns_node_idx ON ${v2}provider_turns(node_id);
    CREATE INDEX IF NOT EXISTS ${v2}subagents_running_native_idx ON ${v2}subagents(thread_id) WHERE origin = 'provider_native' AND status = 'running';
    CREATE INDEX IF NOT EXISTS ${v2}subagents_id_thread_idx ON ${v2}subagents(subagent_id, thread_id);
  `);
  if (schema === "before") db.exec(`
    CREATE INDEX ${v2}turn_items_recovery_idx ON ${v2}turn_items(thread_id) WHERE type IN ('command_execution', 'dynamic_tool', 'subagent') AND status IN ('pending', 'running', 'waiting');
    CREATE INDEX ${v2}turn_items_thread_run_idx ON ${v2}turn_items(thread_id, run_id);
    CREATE INDEX ${v2}turn_items_thread_ordinal_idx ON ${v2}turn_items(thread_id, ordinal, turn_item_id);
    CREATE INDEX ${v2}turn_items_run_ordinal_idx ON ${v2}turn_items(run_id, ordinal);
    CREATE INDEX ${v2}turn_items_provider_turn_idx ON ${v2}turn_items(provider_turn_id);
    CREATE INDEX ${v2}turn_items_active_run_idx ON ${v2}turn_items(thread_id, run_id) WHERE status IN ('pending', 'running', 'waiting');
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS ${v2}turn_items_window_ordinal_idx ON ${v2}turn_items( thread_id, ordinal, turn_item_id, run_id, type, status, node_id, inline_work_output ) WHERE inline_work_output >= 0;
    CREATE INDEX IF NOT EXISTS ${v2}turn_items_fold_run_idx ON ${v2}turn_items( run_id, ordinal, turn_item_id, thread_id, type, status, node_id, parent_item_id, inline_work_output ) WHERE inline_work_output >= 0;
  `);
}
