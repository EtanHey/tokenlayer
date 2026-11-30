import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseTimestampMs, toClickHouseTime } from "../lib/time";
import { parseLine, projectFromCwd, type FileState, type SourceKind } from "./parse";

export const isAntigravity = (kind: SourceKind) => kind === "antigravity-cli" || kind === "t3-antigravity";
export function antigravitySession(dir: string, path: string, kind: SourceKind): string {
  const pattern = kind === "antigravity-cli" ? /^([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/
    : /^[^/]+\/antigravity-acp\/brain\/([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/;
  return pattern.exec(relative(dir, path))?.[1] ?? "";
}

/** Validate lazy SQLite opens before falling back; immutable is only for unavailable normal reads. */
function openWorkspaceDb(path: string): Database {
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    db.query("PRAGMA schema_version").get(); return db;
  } catch {
    db?.close();
    return new Database(`${pathToFileURL(path).href}?immutable=1`, { readonly: true });
  }
}

/** Read only the native binding and workspace fields, never message or conversation tables. */
function t3Cwd(dir: string, session: string): string {
  const dbPath = join(dir, "../../statev2.sqlite");
  if (!existsSync(dbPath)) return "";
  let db: Database | undefined;
  try {
    db = openWorkspaceDb(dbPath);
    const rows = db.query<{ cwd: unknown }, [string]>(`SELECT DISTINCT
      COALESCE(NULLIF(CASE WHEN json_type(t.payload_json, '$.worktreePath') = 'text'
        THEN json_extract(t.payload_json, '$.worktreePath') END, ''), p.workspace_root) AS cwd
      FROM orchestration_v2_projection_provider_threads b
      JOIN orchestration_v2_projection_threads t ON t.thread_id = b.thread_id
      JOIN projection_projects p ON p.project_id = t.project_id
      WHERE b.driver = 'antigravity'
        AND json_extract(b.payload_json, '$.nativeThreadRef.nativeId') = ?
      LIMIT 2`).all(session);
    // Conflicting bindings cannot establish attribution. Missing/older registries stay unknown.
    return rows.length === 1 && typeof rows[0]!.cwd === "string" ? rows[0]!.cwd : "";
  } catch { return ""; }
  finally { db?.close(); }
}

/** Only query workspace metadata, never prompts, auth files or opaque summary blobs. */
export function antigravityCwd(dir: string, path: string, session: string, kind: SourceKind): string {
  if (kind === "t3-antigravity") {
    const meta = join(path, "../../../../../conversations", `${session}.meta`);
    if (!existsSync(meta)) return t3Cwd(dir, session);
    const { cwd } = JSON.parse(readFileSync(meta, "utf8"));
    return typeof cwd === "string" ? cwd : "";
  }
  const dbPath = join(dirname(dir), "conversation_summaries.db");
  if (!existsSync(dbPath)) return "";
  let db: Database | undefined;
  try {
    db = openWorkspaceDb(dbPath);
    const row = db.query("SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ?").get(session) as { workspace_uris: string } | null;
    const uris: unknown = row?.workspace_uris ? JSON.parse(row.workspace_uris) : [];
    const uri = Array.isArray(uris) ? uris.find(u => typeof u === "string" && u.startsWith("file://")) : undefined;
    return uri ? fileURLToPath(uri) : "";
  } catch { return ""; }
  finally { db?.close(); }
}

/** Timestamp carry-forward is persisted only after insertion; a missing initial time fails closed. */
export function parseAntigravity(line: string, state: FileState) {
  const row = parseLine(line);
  const o = row.type === "invalid" ? {} : JSON.parse(line);
  const ts = parseTimestampMs(o.created_at);
  if (ts !== null && ts > 0) state.lastTsMs = ts;
  if (state.lastTsMs <= 0) throw new Error("Antigravity record has no preceding timestamp");
  const uint = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0;
  return { ...row, ts: toClickHouseTime(state.lastTsMs), session_id: state.sessionId, session_alias: "",
    cwd: state.cwd, project: projectFromCwd(state.cwd), model: typeof o.model === "string" ? o.model : "", role: "", message_id: "",
    input_tokens: uint(o.input_tokens), output_tokens: uint(o.output_tokens), cache_read_tokens: uint(o.cache_read_tokens) };
}
