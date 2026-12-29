import { closeSync, constants, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { replaceFileSync } from "../lib/atomic-write";
import { held, stamp } from "../lib/state-lock";
import { writeErr } from "../lib/egress";
import { sha256Hex } from "../lib/hash";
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
export type FileFailure = {
  failures: number;
  nextRetryAt: number;
  lastErrorClass: string;
  source?: "store" | "file";
  /** No successful stat has established pickup eligibility yet. */
  statOnly?: boolean;
};

export type ShipState = {
  version: 3;
  files: Record<string, FileCheckpoint>;
  failures?: Record<string, FileFailure>;
  legacyReplay?: string[];
};

function snapshot(path: string, parsed: ShipState, legacyError?: string): ShipState {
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
const reported = new Map<string, string>();

/** History reads live snapshots without migrating them. Refuse a fold racing that read. */
export function readState(path: string, legacyError?: string, daemon?: boolean) {
  const lock = daemon && held.get(path);
  const id = lock && stamp(path);
  const before = stat(path);
  const text = before ? readFileSync(path, "utf8") : undefined;
  const parsed = text === undefined ? undefined : JSON.parse(text) as ShipState;
  const state: ShipState = parsed === undefined ? { version: 3, files: {} } : snapshot(path, parsed, legacyError);
  const journal = path.endsWith(".generations");
  // A legacy upgrade just replaced the bytes on disk.
  const digest = journal && text !== undefined ? sha256Hex(parsed === state ? text : JSON.stringify(state)) : "missing";
  const log = path + ".log";
  const data = journal && stat(log)?.size ? readFileSync(log) : Buffer.alloc(0);
  if (journal && legacyError && stat(path)?.ino !== before?.ino) throw Error("ship journal changed during read");
  // Only LF commits a record. Count bytes, including any multi-byte path, for tail repair.
  const end = data.lastIndexOf(10) + 1;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const records = new Map<string, FileCheckpoint>();
  const superseded = new Map<string, Set<string>>();
  let base: string | undefined;
  for (let start = 0, line = 1; start < end; line++) {
    const next = data.indexOf(10, start);
    const invalid = () => Error(`${log}:${line}: invalid generation reservation`);
    let record;
    try { record = JSON.parse(decoder.decode(data.subarray(start, next))); } catch { throw invalid(); }
    const { path: key, checkpoint: cp, snapshot: id, previous } = record ?? {};
    if (id !== "missing" && (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))) throw invalid();
    base ??= id;
    if (id !== base) throw invalid();
    if (typeof key !== "string" || !key || key === "__proto__" || !Number.isSafeInteger(cp?.offset) ||
        cp.offset < 0 || !cp.generation || typeof cp.generation !== "string" || typeof cp.fingerprint !== "string" ||
        (cp.offset > 0 && !/^[a-f0-9]{64}$/.test(cp.fingerprint)) || typeof cp.harnessDecided !== "boolean" ||
        typeof cp.parser?.harness !== "string" || typeof cp.parser.kind !== "string" || !Number.isFinite(cp.parser.lastTsMs) ||
        typeof cp.identity !== "string" || ![cp.inode, cp.mtimeMs, cp.ctimeMs].every(Number.isFinite))
      throw invalid();
    if (previous !== undefined) {
      if (typeof previous !== "string" || !previous) throw invalid();
      if (!superseded.has(key)) superseded.set(key, new Set());
      superseded.get(key)!.add(previous);
    }
    records.set(key, cp);
    start = next + 1;
  }
  // A previous binary may have advanced v3 without knowing about this log.
  // A crash after our own rename already has every last record in the snapshot.
  let unmatched = false;
  if (base && base !== digest) {
    const different = [...records].filter(([key, cp]) => JSON.stringify(state.files[key]) !== JSON.stringify(cp));
    if (different.length) {
      // A missing snapshot can be rebuilt from acknowledged progress. An older
      // restore cannot prove a lost reply safe: keep the log and require recovery.
      const progress = loadState(path.slice(0, -".generations".length), "legacy progress needs reconciliation");
      for (const [key, cp] of different) {
        const current = state.files[key] ?? progress.files[key];
        if (!current || (current.generation === cp.generation
          ? current.offset < cp.offset || (current.offset === cp.offset && current.fingerprint !== cp.fingerprint)
          : !state.files[key] || superseded.get(key)?.has(current.generation) || current.generation !== progress.files[key]?.generation))
          throw Error(`${log} does not match ${path}. Restore the matching snapshot. See docs/telemetry.md#journal-recovery`);
      }
      unmatched = true;
      if (reported.get(log) !== base) {
        writeErr(`Ignoring ${log}: snapshot changed. The writer will preserve it as ${log}.unmatched-<id>.`);
        reported.set(log, base);
      }
    }
  } else {
    for (const [key, cp] of records) state.files[key] = cp;
  }
  const save = !lock ? saveState : () => {
    const data = JSON.stringify(state);
    // U+FFFD could stand for invalid UTF-8. Never skip on a lossy comparison.
    if (id && (lock.id ??= id) === id && text === data && !text.includes("\uFFFD")
      && held.get(path) === lock && stamp(path) === id) return;
    // Invalidate before publication, including across passes if it throws.
    lock.id = "";
    write(path, data);
    lock.id = stamp(path);
  };
  return { state, save, log, end, digest, unmatched, folded: base && base !== digest && !unmatched, torn: data.length !== end };
}

export function loadState(path: string, legacyError?: string): ShipState {
  return readState(path, legacyError).state;
}

/** Atomic write: temp file, fsync, rename. Only the locked comparison already serialized its input. */
export const saveState: (path: string, state: ShipState) => void = write;
function write(path: string, data: ShipState | string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  replaceFileSync(path, typeof data === "string" ? data : JSON.stringify(data), 0o600);
}

/** The caller holds the progress lock through the final fold. A guarded importer keeps
 * its per-write space checks and whole-file rollback protocol. */
export function generationJournal(path: string, guarded?: typeof saveState) {
  const { state, log, end, digest, unmatched, folded, torn } = readState(path, guarded && "legacy importer state needs reconciliation");
  let base: string | undefined = digest;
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
    // Until the rename is durable, keep every record.
    (guarded ?? saveState)(path, state);
    syncDir();
    const fd = open();
    try { ftruncateSync(fd, 0); fsyncSync(fd); } finally { closeSync(fd); }
    bytes = 0;
    base = undefined;
    limit = bound();
  }
  if (unmatched) {
    renameSync(log, log + ".unmatched-" + crypto.randomUUID());
    syncDir();
    bytes = 0;
  } else if (folded || torn) {
    if (folded) { syncDir(); bytes = 0; }
    const fd = open();
    try { ftruncateSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  }
  if (guarded || bytes >= limit) fold();
  function reserve(key: string, acknowledged?: string) {
    if (guarded) return guarded(path, state);
    if (first) mkdirSync(dir, { recursive: true, mode: 0o700 });
    base ??= sha256Hex(readFileSync(path, "utf8"));
    // A restored snapshot and progress may agree because both predate a rewrite.
    const checkpoint = state.files[key];
    const previous = checkpoint.generation === acknowledged ? undefined : acknowledged;
    const line = JSON.stringify({ path: key, checkpoint, snapshot: base, previous }) + "\n";
    const fd = open();
    try { writeFileSync(fd, line); fsyncSync(fd); } finally { closeSync(fd); }
    // Also covers restart after creation but before the directory sync.
    if (first) { syncDir(); first = false; }
    bytes += Buffer.byteLength(line);
    if (bytes >= limit) fold();
  }
  return { state, reserve, fold };
}
