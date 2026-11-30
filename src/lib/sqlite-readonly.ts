import { Database } from "bun:sqlite";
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
    return new Database(`${pathToFileURL(path).href}?immutable=1`, { readonly: true });
  }
}
