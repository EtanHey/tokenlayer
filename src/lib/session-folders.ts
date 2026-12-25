import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fixed, type ClickHouse } from "./clickhouse";

/**
 * tokenlayer.session_folder_days (schema/016): the folders each session worked in, per UTC day. Its view fills it from
 * every insert into session_events; the rows from before the view are filled in once, here.
 */
export const SESSION_FOLDERS_SCHEMA = "016_session_folder_days.sql";
const TABLE = "tokenlayer.session_folder_days";
const VIEW_ID = "(SELECT toString(uuid) FROM system.tables WHERE database = 'tokenlayer' AND name = 'mv_session_folder_days')";
/**
 * 1 when the table knows every folder session_events has: its view exists and the fill completed for that very view.
 * A dropped or recreated view (inserts may have passed it by) reads 0 until the next fill. Never DETACH the view: attached
 * again it keeps its uuid and reads 1, although it missed every insert in between. Drop it, then fill.
 */
export const FOLDERS_READY_SQL = `(SELECT count() > 0 FROM ${TABLE} WHERE day = toDate(0) AND session_id = '' AND folder = ${VIEW_ID})`;

const statements = () => readFileSync(join(import.meta.dir, "../../schema", SESSION_FOLDERS_SCHEMA), "utf8")
  .replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean);

/** The view's own SELECT over the rows already in session_events, so the two cannot drift apart. */
export function fillFoldersSQL(): string {
  const ddl = statements();
  const select = ddl.find(s => s.startsWith("CREATE MATERIALIZED VIEW"))?.match(/\bAS\s+(SELECT[\s\S]+)$/)?.[1];
  // Older rows would expire in the small table at once (Antigravity rows stay in session_events for ever).
  const keep = ddl.find(s => s.startsWith("CREATE TABLE"))?.match(/\bTTL day \+ INTERVAL (\d+) DAY\b/)?.[1];
  if (!select?.includes("\nWHERE ") || !keep) throw new Error(`${SESSION_FOLDERS_SCHEMA} no longer has the view and expiry this fill is built from`);
  return `INSERT INTO ${TABLE} ${select.replace("\nWHERE ", `\nWHERE ts >= now64(3) - INTERVAL ${keep} DAY AND `)}`;
}

const INSERTS_SQL = `SELECT query_id FROM system.processes WHERE query_kind = 'Insert' AND positionCaseInsensitive(query, 'session_events') > 0`;

/**
 * While session-repartition.ts moves the days (its archive's two names), session_events holds only some of them, and a
 * back-out would bring the others back without an insert, past the view. A fill from then must not count as complete.
 */
async function refuseMidRepartition(ch: ClickHouse): Promise<void> {
  const [archive] = await ch.queryJSON<{ name: string }>(`SELECT name FROM system.tables
    WHERE database = 'tokenlayer' AND name IN ('session_events_monthly', 'session_events_daily_next')`);
  if (archive) throw new Error(`session folders not filled: tokenlayer.${archive.name} exists, so schema:repartition has not finished. Finish it or back it out, then run schema:folders. The page keeps its full read until then`);
}

/**
 * Fill the table from the rows already in session_events, once per view. Order matters: the view exists first, so every
 * later insert reaches the table by itself; an insert that began before the view does not, so those are waited out
 * before the fill reads. Overlap is harmless (minimum and maximum). Until the last line the page keeps its full read.
 */
export async function fillSessionFolders(ch: ClickHouse, o: { waitMs?: number; pollMs?: number } = {}): Promise<"already filled" | "filled"> {
  fixed(ch, "session_events");
  const [state] = await ch.queryJSON<{ view: string | null; ready: number }>(`SELECT ${VIEW_ID} AS view, ${FOLDERS_READY_SQL} AS ready`);
  if (!state?.view) throw new Error(`mv_session_folder_days is missing; apply schema/${SESSION_FOLDERS_SCHEMA} first`);
  if (Number(state.ready)) return "already filled";
  await refuseMidRepartition(ch);
  const running = async () => (await ch.queryJSON<{ query_id: string }>(INSERTS_SQL)).map(r => r.query_id);
  let before = await running();
  for (const deadline = Date.now() + (o.waitMs ?? 120_000); before.length;) {
    if (Date.now() >= deadline) {
      throw new Error(`session folders not filled: ${before.length} session_events insert(s) from before the view still run; rerun schema:folders. The page keeps its full read until then`);
    }
    await Bun.sleep(o.pollMs ?? 250);
    const now = new Set(await running());
    before = before.filter(id => now.has(id));
  }
  await ch.exec(fillFoldersSQL(), { timeout: false });
  await refuseMidRepartition(ch); // The swap may have come before the fill's read.
  await ch.exec(`INSERT INTO ${TABLE} (day, session_id, folder) VALUES (toDate(0), '', '${state.view}')`);
  return "filled";
}

/** Create the table and its view if they are missing, then fill. */
export async function applySessionFolders(ch: ClickHouse): Promise<"already filled" | "filled"> {
  fixed(ch, "session_events");
  for (const statement of statements()) await ch.exec(statement);
  return fillSessionFolders(ch);
}

if (import.meta.main) {
  const { installErrorHandlers, writeOut } = await import("./egress");
  installErrorHandlers();
  const { ClickHouse } = await import("./clickhouse");
  const started = Date.now();
  writeOut(`session folders: ${await applySessionFolders(ClickHouse.fromEnv())} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
}
