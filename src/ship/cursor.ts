import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { relative } from "node:path";
import { projectFromCwd, type FileState } from "./parse";
import { parseTimestampMs, toClickHouseTime } from "../lib/time";

/** Cursor's project directory encoding is lossy. Prefer exact registry paths over decoding. */
export const cursorEncode = (cwd: string) => cwd.replace(/[^a-zA-Z0-9-]/g, "-").replace(/^-/, "");
export function cursorWorkspaces(path?: string, exists: (path: string) => boolean = existsSync): Map<string, string> {
  const byKey = new Map<string, string>();
  if (!path || !exists(path)) return byKey;
  const db = new Database(path, { readonly: true });
  try {
    const has = (name: string) => !!db.query("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
    const collect = (sql: string) => {
      for (const { cwd } of db.query<{ cwd: unknown }, []>(sql).iterate()) {
        if (typeof cwd !== "string" || !cwd.startsWith("/")) continue;
        const key = cursorEncode(cwd), previous = byKey.get(key);
        // A collision stays ambiguous even if the original path appears again.
        if (previous === undefined) byKey.set(key, cwd);
        else if (previous !== cwd) byKey.set(key, "");
      }
    };
    if (has("projection_projects")) collect("SELECT workspace_root AS cwd FROM projection_projects");
    if (has("orchestration_v2_projection_threads")) collect("SELECT json_extract(payload_json, '$.worktreePath') AS cwd FROM orchestration_v2_projection_threads WHERE json_valid(payload_json)");
  } finally { db.close(); }
  return byKey;
}

export function cursorIdentity(root: string, path: string, workspaces = new Map<string, string>()) {
  const match = /^([^/]+)\/agent-transcripts\/([^/]+)\/([^/]+)\.jsonl$/.exec(relative(root, path));
  if (!match || match[2] !== match[3]) return null;
  const key = match[1];
  // The encoding collapses slash, dot and underscore to hyphens: even an
  // apparently conventional repository root cannot be decoded unambiguously.
  const cwd = workspaces.get(key) ?? "";
  return { sessionId: match[2], cwd };
}

/** Inspect metadata only. raw remains the untouched line, like Claude/Codex/Kiro. */
export function parseCursor(line: string, state: FileState) {
  let o: Record<string, unknown> = {};
  let valid = false;
  try {
    const value: unknown = JSON.parse(line);
    if (value && typeof value === "object" && !Array.isArray(value)) { o = value as Record<string, unknown>; valid = true; }
  } catch {}
  const role = o.role === "user" || o.role === "assistant" ? o.role : "";
  return { ts: toClickHouseTime(parseTimestampMs(o.timestamp) ?? 0), session_id: state.sessionId, session_alias: "",
    project: projectFromCwd(state.cwd), cwd: state.cwd, type: valid ? "cursor:message" : "invalid", role,
    model: null, message_id: "", input_tokens: null, output_tokens: null, cache_read_tokens: null,
    cache_creation_tokens: null, reasoning_tokens: null, raw: line };
}
