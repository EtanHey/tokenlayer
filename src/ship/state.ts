import { closeSync, constants, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { replaceFileSync } from "../lib/atomic-write";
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

function snapshot(path: string, legacyError?: string): ShipState {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as ShipState;
  if (legacyError && parsed.version !== 3) throw Error(legacyError);
  if ([1, 2].includes(parsed.version)) {
    // Older fingerprints and generations cannot safely resume. Replay once with file identities.
    const upgraded: ShipState = { version: 3, files: {}, legacyReplay: Object.keys(parsed.files) };
    saveState(path, upgraded);
    return upgraded;
  }
  if (parsed.version !== 3 || !parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) throw new Error(`unrecognised ship state in ${path}`);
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

const stat = (path: string) => statSync(path, { throwIfNoEntry: false });

/** History reads live snapshots without migrating them. Refuse a fold racing that read. */
function readState(path: string, legacyError?: string) {
  const before = stat(path);
  const state: ShipState = before ? snapshot(path, legacyError) : { version: 3, files: {} };
  const log = path + ".log";
  const data = path.endsWith(".generations") && stat(log)?.size ? readFileSync(log) : Buffer.alloc(0);
  if (legacyError && stat(path)?.ino !== before?.ino) throw Error("ship state changed during read");
  // Only LF commits a record. Count bytes, including any multi-byte path, for tail repair.
  const end = data.lastIndexOf(10) + 1;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let start = 0; start < end;) {
    const next = data.indexOf(10, start);
    const { path: key, checkpoint: cp } = JSON.parse(decoder.decode(data.subarray(start, next)));
    if (typeof key !== "string" || !key || key === "__proto__" || !Number.isSafeInteger(cp?.offset) ||
        cp.offset < 0 || !cp.generation || typeof cp.generation !== "string" || typeof cp.fingerprint !== "string" ||
        (cp.offset > 0 && !/^[a-f0-9]{64}$/.test(cp.fingerprint)) || typeof cp.harnessDecided !== "boolean" ||
        typeof cp.parser?.harness !== "string" || typeof cp.parser.kind !== "string" || !Number.isFinite(cp.parser.lastTsMs) ||
        typeof cp.identity !== "string" || ![cp.inode, cp.mtimeMs, cp.ctimeMs].every(Number.isFinite))
      throw Error("invalid generation reservation");
    state.files[key] = cp;
    start = next + 1;
  }
  return { state, log, end, torn: data.length !== end };
}

export function loadState(path: string, legacyError?: string): ShipState {
  return readState(path, legacyError).state;
}

/** Atomic write: temp file, fsync, rename. */
export function saveState(path: string, state: ShipState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  replaceFileSync(path, JSON.stringify(state), 0o600);
}

/** The caller holds the progress lock through the final fold. A guarded importer keeps
 * its per-write space checks and whole-file rollback protocol. */
export function generationJournal(path: string, guarded?: typeof saveState) {
  const { state, log, end, torn } = readState(path, guarded && "legacy importer state needs reconciliation");
  const dir = dirname(path);
  const bound = () => Math.min(stat(path)?.size ?? 0, 1024 * 1024);
  let bytes = end, limit = bound();
  let first = true;
  const syncDir = () => {
    const fd = openSync(dir, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  };
  const open = () => openSync(log, constants.O_APPEND | constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  function fold() {
    if (!bytes) return;
    // Until the rename is durable, keep every record. Replaying the same last
    // assignment for each path over the new snapshot is idempotent.
    (guarded ?? saveState)(path, state);
    syncDir();
    const fd = open();
    try { ftruncateSync(fd, 0); fsyncSync(fd); } finally { closeSync(fd); }
    bytes = 0;
    limit = bound();
  }
  if (torn) {
    const fd = open();
    try { ftruncateSync(fd, end); fsyncSync(fd); } finally { closeSync(fd); }
  }
  if (guarded || bytes >= limit) fold();
  function reserve(key: string) {
    if (guarded) return guarded(path, state);
    if (first) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const line = JSON.stringify({ path: key, checkpoint: state.files[key] }) + "\n";
    const fd = open();
    try { writeFileSync(fd, line); fsyncSync(fd); } finally { closeSync(fd); }
    // Also covers restart after creation but before the directory sync.
    if (first) { syncDir(); first = false; }
    bytes += Buffer.byteLength(line);
    if (bytes >= limit) fold();
  }
  return { state, reserve, fold };
}
