import { Database, constants } from "bun:sqlite";
import { pathToFileURL } from "node:url";

/**
 * Open another app's SQLite file read-only. A normal read-only open is tried first and validated with a real query
 * (opens are lazy); only when that fails (a WAL database whose -shm sidecar is missing or not writable) does it fall back
 * to an immutable URI. Never writes, never creates sidecars on the fallback path.
 */
export function openWorkspaceDb(path: string): Database {
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    db.query("PRAGMA schema_version").get(); return db;
  } catch {
    db?.close();
    // SQLITE_OPEN_URI explicitly: Bun's bundled SQLite (Linux) treats a "file:" name literally without it; macOS's system
    // SQLite parses URIs by default, which is why the options form only ever worked there.
    return new Database(`${pathToFileURL(path).href}?immutable=1`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
  }
}
