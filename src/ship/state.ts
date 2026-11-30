import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { FileState } from "./parse";

/** Checkpoint for one file: identity (inode, mtime, prefix fingerprint, generation), shipped offset, parser carry-forward. */
export type FileCheckpoint = {
  /** Physical compressed representation; offset/fingerprint remain decoded coordinates. */
  compressed?: { size: number; fingerprint: string; complete: boolean };
  /** Persist retention filtering across bounded generation replays and retries. */
  retentionReplay?: boolean;
  inode: number;
  identity: string;
  /** Absent only on legacy dev-dependent identities; exact value, never rounded. */
  birthtimeMs?: number;
  /** One-time legacy fallback: the previous birth time was unknown. */
  migratedBy?: "inode+prefix";
  /** mtime when last checked; an unchanged size, inode and mtime skips the file without reading it. */
  mtimeMs: number;
  ctimeMs: number;
  offset: number;
  /** sha256 of all bytes in [0, offset). */
  fingerprint: string;
  /** File identity, extended by a revision hash on in-place rewrites; part of the session_events key. */
  generation: string;
  /** False while the file head has no line that decides the harness (detection is retried). */
  harnessDecided: boolean;
  parser: FileState;
};

/** Retry admission is independent of the last acknowledged checkpoint and generation. */
export type FileFailure = { failures: number; nextRetryAt: number; lastErrorClass: string; source?: "store" | "file" };

export type ShipState = {
  version: 3;
  files: Record<string, FileCheckpoint>;
  failures?: Record<string, FileFailure>;
  legacyReplay?: string[];
};

export function loadState(path: string): ShipState {
  if (!existsSync(path)) return { version: 3, files: {} };
  const parsed = JSON.parse(readFileSync(path, "utf8")) as ShipState;
  if ([1, 2].includes(parsed.version)) {
    // Older fingerprints and generations cannot safely resume. Replay once with file identities.
    const upgraded: ShipState = { version: 3, files: {}, legacyReplay: Object.keys(parsed.files) };
    saveState(path, upgraded);
    return upgraded;
  }
  if (parsed.version !== 3 || typeof parsed.files !== "object") throw new Error(`unrecognised ship state in ${path}`);
  // Retry metadata is optional and must never wedge otherwise usable checkpoints.
  if (parsed.failures !== undefined) {
    if (!parsed.failures || typeof parsed.failures !== "object" || Array.isArray(parsed.failures)) {
      delete parsed.failures;
    } else {
      for (const [path, record] of Object.entries(parsed.failures)) {
        if (!record || !Number.isSafeInteger(record.failures) || record.failures < 1 ||
            !Number.isFinite(record.nextRetryAt) || typeof record.lastErrorClass !== "string") {
          delete parsed.failures[path];
        } else if (record.source !== "store" && record.source !== "file") {
          // Older records have no stage. Keep their backoff conservatively.
          delete record.source;
        }
      }
    }
  }
  return parsed;
}

/** Atomic write: temp file, fsync, rename. */
export function saveState(path: string, state: ShipState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, JSON.stringify(state));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}
