import { retainSessionRow } from "../lib/session-retention";
import { redactText } from "../lib/redact";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync, type Stats } from "node:fs";
import { folderReader, isSessionPath, registryReader, type DiscoveryCache, type Entry } from "./discovery";
import { join, resolve, sep } from "node:path";
import { RAW_BYTES, type ClickHouse } from "../lib/clickhouse";
import { redactArchiveLine } from "./archive-redact";
import { StoreUnreachableError } from "../lib/clickhouse-retry";
import { sha256Hex } from "../lib/hash";
import { detectHarness, newFileState, parseLine, type Harness, type SourceKind } from "./parse";
import { generationJournal, readState, type saveState, type FileCheckpoint } from "./state";
import { boundedRowsBytes, MAX_SERIALIZED_BATCH_BYTES } from "../lib/row-size";
import { recordLimit } from "./record-limit";
import { readCompleteLines } from "./tail";
import { compressedHash, inspectZstd, readZstd, spawnZstd, type ZstdSpawner } from "./zst";
import { sanitizeOutput } from "../lib/egress";
import { antigravityCwd, antigravitySession, isAntigravity, parseAntigravity } from "./antigravity";

import { cursorIdentity, cursorWorkspaces, parseCursor } from "./cursor";
import { kiroMetadata, kiroSession, kiroT3Sessions, parseKiro } from "./kiro";

export type ShipRoot = { kind: SourceKind; dir: string };

// The deadline lives only in this daemon. Losing the cache makes outstanding checks due immediately.
type Progress = FileCheckpoint & { verifyPrefix?: boolean };
type Prefix = Pick<FileCheckpoint, "identity" | "generation" | "offset" | "fingerprint"> & {
  verified: number; size: number; hash: ReturnType<typeof createHash>; tail: Buffer;
};
const VERIFY_INTERVAL_MS = 10 * 60_000;
const MAX_PREFIXES = 64;
const TAIL_BYTES = 64 * 1024;

export type ShipOptions = {
  cache?: DiscoveryCache & { prefixes?: Map<string, Prefix> };
  /** Persist per-file retry deadlines for the daemon; one-shot callers default to immediate retry. */
  fileFailureBackoff?: boolean;
  /** Wall clock seam for persisted per-file retry deadlines. */
  now?: () => number;
  /** File metadata seam for reboot/rotation verification; defaults to statSync. */
  stat?: (path: string) => Stats;
  zstd?: { spawn?: ZstdSpawner; fingerprint?: typeof compressedHash };
  kiroT3StatePath?: string;
  cursorT3StatePath?: string;
  machine: string;
  roots: ShipRoot[];
  clickhouse: ClickHouse;
  statePath: string;
  /** Optional guarded checkpoint writer; daemon defaults to the existing atomic writer. */
  writeState?: typeof saveState;
  /** Physical paths inside roots; only these paths bypass the pickup cutoff. */
  files?: string[];
  /** Maximum records acknowledged in this pass; defaults to unlimited. */
  maxLines?: number;
  /** Stop admission before every insert; already acknowledged progress is saved. */
  shouldStop?: () => boolean;
  /** Files without a checkpoint whose mtime is older than this are skipped. */
  sinceMs?: number;
  /** Throughput cap in bytes/s across the whole run; 0 disables it. */
  rateBytesPerSec?: number;
  /** Approximate bytes per insert batch. */
  batchBytes?: number;
  /** Explicit importer bound; unset callers retain legacy plain/zstd reader bounds. */
  maxRecordBytes?: number;
  /** Importer preflight before token stringify; no daemon setting exposes this. */
  maxBatchJsonBytes?: number;
  /** Optional per-batch record bound, independent of the byte window. */
  batchLines?: number;
  /** Persist the checkpoint at most this often (and always at the end). */
  saveEveryMs?: number;
  log?: (msg: string) => void;
};

export type ShipResult = { files: number; lines: number; bytes: number; resets: number; deferred?: number; deferredStore?: number; sessionInserted?: boolean };

const HEAD_LINES_BYTES = 64 * 1024;
let warnedMissingZstd = false;

/** Shared discovery and logical identity for plain files and Codex compressed rollouts. */
export { isSessionPath };
export const logicalSessionPath = (path: string) => path.endsWith(".jsonl.zst") ? path.slice(0, -4) : path;
export const ownsSessionPath = (path: string, compressed: boolean, plainExists = existsSync) =>
  isSessionPath(path, compressed) && (path === logicalSessionPath(path) || !plainExists(logicalSessionPath(path)));

export function listJsonl(dir: string, compressed = false, read = folderReader(undefined, Date.now),
  onError?: (code: string) => void, reportForFiles?: readonly string[], found?: Map<string, Entry>): string[] {
  const out: string[] = [];
  function visit(folder: string) {
    let entries;
    try {
      entries = read(folder).entries;
    } catch (err) {
      // Only a failed ancestor can hide a selected file. Keep discovery and ownership unchanged.
      if (reportForFiles) {
        const prefix = join(resolve(folder), sep);
        if (!reportForFiles.some(file => resolve(file).startsWith(prefix))) return;
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") onError?.(code && /^E[A-Z0-9]+$/.test(code) ? code : "unknown");
      return;
    }
    for (const e of entries) {
      const p = join(folder, e.name);
      if (e.isDirectory()) visit(p);
      else if (ownsSessionPath(p, compressed)) {
        found?.set(p, e);
        out.push(p);
      }
    }
  }
  visit(dir);
  return out;
}

function readAt(path: string, position: number, len: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(len);
    const n = readSync(fd, buf, 0, len, position);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

function headLines(path: string): string[] {
  return readAt(path, 0, HEAD_LINES_BYTES).toString("utf8").split("\n").slice(0, -1);
}

/** A full check always streams the entire acknowledged prefix, including the middle. */
function prefixHash(path: string | number, end: number, start = 0, hash = createHash("sha256"), tail?: Buffer) {
  const fd = typeof path === "number" ? path : openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (let pos = start; pos < end;) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, end - pos), pos);
      if (!n) throw new Error("file shortened during prefix verification");
      hash.update(buf.subarray(0, n));
      pos += n;
      // Capture the overlap with [end - tail.length, end), including across short reads.
      if (tail && pos > end - tail.length) {
        const offset = pos - n - (end - tail.length);
        buf.copy(tail, Math.max(0, offset), Math.max(0, -offset), n);
      }
    }
    return hash;
  } finally { if (typeof path === "string") closeSync(fd); }
}

const legacyIdentity = (st: Stats) => sha256Hex(`${st.dev}:${st.ino}:${st.birthtimeMs}`).slice(0, 16);
const identity = (st: Stats) => sha256Hex(`${st.ino}:${st.birthtimeMs}`).slice(0, 16);
const matchesIdentity = (cp: FileCheckpoint, st: Stats) => cp.birthtimeMs !== undefined
  ? cp.inode === st.ino && cp.birthtimeMs === st.birthtimeMs && cp.identity === identity(st)
  : cp.identity === legacyIdentity(st) || cp.inode === st.ino;

const defaultHarness = (kind: SourceKind): Harness => (kind === "claude" ? "claude" : "codex");

function freshCheckpoint(kind: SourceKind, st: Stats, decided: Harness | null): FileCheckpoint {
  return {
    inode: st.ino,
    birthtimeMs: st.birthtimeMs,
    identity: identity(st),
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    offset: 0,
    fingerprint: "",
    // Row keys and insert tokens retain their baseline formula; only checkpoint
    // matching uses the dev-free identity. Accepted checkpoints keep this generation.
    generation: legacyIdentity(st),
    harnessDecided: decided !== null,
    // Claude/Codex keep line-local columns; Antigravity seeds its context in fresh().
    parser: newFileState(kind, decided ?? defaultHarness(kind), Math.trunc(st.birthtimeMs || st.mtimeMs)),
  };
}

/** Ship each file independently, save acknowledged progress, then report aggregate failures. */
export async function shipOnce(opts: ShipOptions): Promise<ShipResult> {
  if (opts.maxLines !== undefined && (!Number.isSafeInteger(opts.maxLines) || opts.maxLines < 0)) throw Error("invalid maxLines");
  if (opts.batchLines !== undefined && (!Number.isSafeInteger(opts.batchLines) || opts.batchLines < 1)) throw Error("invalid batchLines");
  const maxRecordBytes = opts.maxRecordBytes;
  if (maxRecordBytes !== undefined) recordLimit(maxRecordBytes);
  if (opts.maxBatchJsonBytes !== undefined && (!Number.isSafeInteger(opts.maxBatchJsonBytes) || opts.maxBatchJsonBytes < 1 || opts.maxBatchJsonBytes > MAX_SERIALIZED_BATCH_BYTES)) throw Error("invalid maxBatchJsonBytes");
  const now = opts.now ?? Date.now;
  // As with the final fold, only the daemon keeps a cache. A guarded writer always wins.
  const { state, save } = readState(opts.statePath, undefined, !!opts.cache);
  const write = opts.writeState ?? save;
  const cache = opts.cache ?? {};
  const prefixes = opts.cache && (opts.cache.prefixes ??= new Map<string, Prefix>());
  if (prefixes?.size) {
    const time = now();
    for (const [path, p] of prefixes) {
      if (time < p.verified || time - p.verified >= VERIFY_INTERVAL_MS) prefixes.delete(path);
    }
  }
  // Slots belong to a cached listing. Relisting a changed folder admits every name immediately.
  const time = now();
  const elapsed = time - (cache.lastPass ?? time);
  if (elapsed < 0 || elapsed >= 60_000) cache.folders = undefined;
  cache.lastPass = time;
  const turn = cache.turn = (cache.turn ?? 0) + 1;
  let slot = 0;
  const readFolder = folderReader(opts.cache, now);
  let zstd: string | null | undefined;
  const spawn = opts.zstd?.spawn ?? ((path: string) => spawnZstd(path, zstd!));
  const missing = new Set<string>();
  const cursorRegistry = registryReader(cache.cursor, opts.cursorT3StatePath, cursorWorkspaces, value => cache.cursor = value, now, missing);
  const kiroRegistry = registryReader(cache.kiro, opts.kiroT3StatePath, kiroT3Sessions, value => cache.kiro = value, now, missing);
  let cursorUnavailable = false;
  // Separate write-ahead generation record retains revision lineage across progress checkpoint loss.
  const journal = generationJournal(`${opts.statePath}.generations`, opts.writeState);
  const generations = journal.state;
  let journalFailed = false;
  const reserve = (path: string, acknowledged?: string) => {
    try { journal.reserve(path, acknowledged); }
    catch (error) { journalFailed = true; throw error; }
  };
  const rate = opts.rateBytesPerSec ?? 5 * 1024 * 1024;
  const batchBytes = opts.batchBytes ?? 4 * 1024 * 1024;
  const saveEveryMs = opts.saveEveryMs ?? 5000;
  const result: ShipResult = { files: 0, lines: 0, bytes: 0, resets: 0 };
  const started = performance.now();
  let lastSave = performance.now();
  let dirty = false;
  const failures: unknown[] = [];
  const folders = new Map<string, number>();
  const countFolder = (code: string) => folders.set(code, (folders.get(code) ?? 0) + 1);

  const flush = () => {
    write(opts.statePath, state);
    lastSave = performance.now();
    dirty = false;
  };

  const deferFailure = (path: string, source: "file" | "store", lastErrorClass: string, detail: string, statOnly = false) => {
    const count = (state.failures?.[path]?.failures ?? 0) + 1;
    const nextRetryAt = now() + Math.min(30_000 * 2 ** Math.min(count - 1, 6), 30 * 60_000);
    (state.failures ??= {})[path] = { failures: count, nextRetryAt, source, lastErrorClass, ...(statOnly && { statOnly }) };
    dirty = true;
    opts.log?.(`file failure; next retry at ${new Date(nextRetryAt).toISOString()}: ${redactText(path)}; ${detail}`);
  };

  try {
    for (const root of opts.roots) {
      const found = opts.cache && new Map<string, Entry>();
      for (const physical of listJsonl(root.dir, root.kind === "codex", readFolder, countFolder, opts.files, found)) {
        if (opts.shouldStop?.() || result.lines >= (opts.maxLines ?? Infinity)) {
          if (failures.length) throw new AggregateError(failures, "ship failed for some files");
          return result;
        }
        if (opts.files && !opts.files.includes(physical)) continue;
        const path = logicalSessionPath(physical);
        const failure = state.failures?.[path];
        const entry = found?.get(physical);
        const due = entry?.due;
        if (due && due > turn && !failure && !opts.files) continue;
        if (entry) entry.due = undefined;
        const retryAt = failure?.nextRetryAt;
        const admissionNow = now();
        // A future clock jump or foreign writer must not defer a file beyond the cap.
        if (opts.fileFailureBackoff && retryAt !== undefined && admissionNow < retryAt && retryAt <= admissionNow + 30 * 60_000) {
          result.deferred = (result.deferred ?? 0) + 1;
          if (failure?.source === "store") result.deferredStore = (result.deferredStore ?? 0) + 1;
          continue;
        }
        const clearFailure = () => {
          if (state.failures?.[path]) { delete state.failures[path]; dirty = true; }
        };
        const agy = isAntigravity(root.kind);
        const cursor = root.kind === "cursor";
        const kiro = root.kind === "kiro";
        const session = kiro ? kiroSession(root.dir, physical) : agy ? antigravitySession(root.dir, physical, root.kind) : "";
        if ((agy || kiro) && !session) continue;
        const compressed = physical.endsWith(".zst");
        if (compressed && zstd === undefined) zstd = Bun.which("zstd");
        if (compressed && !zstd) {
          if (!warnedMissingZstd) {
            opts.log?.(sanitizeOutput("warning: zstd CLI missing from PATH; skipping compressed rollouts (checkpoints unchanged)"));
            warnedMissingZstd = true;
          }
          continue;
        }
        let st: Stats;
        try {
          st = (opts.stat ?? statSync)(physical);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "ENOENT" || code === "ENOTDIR") { clearFailure(); continue; }
          // Only the retry log names the redacted path. Never copy the raw stat message.
          const label = typeof code === "string" && /^E[A-Z0-9]+$/.test(code) ? code : "unknown";
          const error = new Error(`file stat failed: ${label}`);
          failures.push(error);
          // A failed stat cannot establish eligibility or revoke a prior admission.
          if (opts.fileFailureBackoff) deferFailure(path, "file", error.name, error.message, !failure || failure.statOnly);
          continue;
        }
        // Only unchanged or pre-cutoff files qualify. Never postpone a failed read or replay.
        const idle = () => {
          if (entry && admissionNow - Math.max(st.mtimeMs, st.ctimeMs) > 86_400_000) {
            entry.due = turn + (due ? 6 : 1 + slot++ % 6);
          }
        };
        // Restore only unacknowledged mutations if processing this file fails.
        let inserting = false;
        let goodCheckpoint = state.files[path];
        const acknowledged = goodCheckpoint?.generation;
        try {
          // The reboot test seam can supply a synthetic checkpoint identity.
          const original = opts.stat && !compressed ? statSync(physical) : st;
          let cp: Progress | undefined = state.files[path];
          const recorded = generations.files[path];
          const replay = !cp || (recorded && (recorded.generation !== cp.generation || recorded.offset > cp.offset));
          if (replay && recorded) cp = structuredClone(recorded);
          let cursorPaths;
          if (cursor && !cursorUnavailable) {
            try { cursorPaths = cursorRegistry(physical, st); }
            catch {
              cursorUnavailable = true;
              opts.log?.("warning: Cursor workspace registry unavailable; cwd/project unknown for this pass");
            }
          }
          const cursorMeta = cursor ? cursorIdentity(root.dir, physical, cursorPaths) : null;
          if (cursor && !cursorMeta) continue;
          const kiroHarness = kiro && (kiroRegistry(physical, st).has(session) || cp?.parser.harness === "t3") ? "t3" : "kiro";
          const admittedRetry = opts.fileFailureBackoff && failure && !failure.statOnly;
          if (!cp && !opts.files?.includes(physical) && !state.legacyReplay?.includes(path) && !admittedRetry && opts.sinceMs !== undefined && st.mtimeMs < opts.sinceMs) {
            if (failure?.statOnly) clearFailure();
            idle();
            continue;
          }
          if (compressed && cp?.compressed?.complete && cp.compressed.size === st.size && cp.birthtimeMs !== undefined && matchesIdentity(cp, st) && cp.mtimeMs === st.mtimeMs && cp.ctimeMs === st.ctimeMs && !replay) { clearFailure(); idle(); continue; }
          const packedHash = compressed ? await (opts.zstd?.fingerprint ?? compressedHash)(physical) : undefined;
          const decoded = compressed ? await inspectZstd(physical, cp?.offset ?? 0, spawn, maxRecordBytes) : undefined;
          const size = decoded?.size ?? st.size;
          const decideHarness = () => {
            if (decoded) return detectHarness(root.kind, decoded.head);
            const fixed = detectHarness(root.kind, []);
            if (!fixed) return detectHarness(root.kind, headLines(path));
            // A reset to empty reaches EOF without a batch read. Still surface read errors.
            if (size === 0) readAt(path, 0, 1);
            return fixed;
          };
          const fresh = () => {
            const checkpoint = freshCheckpoint(root.kind, st, decideHarness());
            if (cp?.retentionReplay) checkpoint.retentionReplay = true;
            if (agy) Object.assign(checkpoint.parser, { sessionId: session, cwd: antigravityCwd(root.dir, path, session, root.kind), lastTsMs: 0 });
            if (cursorMeta) Object.assign(checkpoint.parser, cursorMeta);
            if (kiro) Object.assign(checkpoint.parser, { sessionId: session, ...kiroMetadata(path, cp?.parser), harness: kiroHarness });
            if (decoded) checkpoint.generation = decoded.digest.slice(0, 16);
            return checkpoint;
          };
          // Bootstrap the journal for checkpoints created before this version, including unchanged files.
          if (cp && (!recorded || (cp.generation === recorded.generation && cp.offset > recorded.offset))) {
            generations.files[path] = structuredClone(cp);
            reserve(path, acknowledged);
          }
          // A registry correction replays from zero. Verify the old offset first so
          // a pending middle edit cannot be replayed under the old generation.
          const attributionChanged = (file: FileCheckpoint) =>
            (cursorMeta && file.parser.cwd !== cursorMeta.cwd) || (kiro && file.parser.harness !== kiroHarness);
          const cached = prefixes?.get(path);
          const stable = cp && !compressed && !cp.compressed && !replay && !state.failures?.[path] && !attributionChanged(cp)
            && cp.birthtimeMs !== undefined && matchesIdentity(cp, st);
          const warm = stable && cached && st.size >= cached.size && st.size >= cp.offset
            && cached.identity === cp.identity && cached.generation === cp.generation
            && cached.offset === cp.offset && cached.fingerprint === cp.fingerprint
            && admissionNow >= cached.verified && admissionNow - cached.verified < VERIFY_INTERVAL_MS;
          if (!cp) {
            if (st.size === 0) { clearFailure(); continue; }
          } else if (stable && (!cp.verifyPrefix || warm) && st.size === cp.offset
            && st.mtimeMs === cp.mtimeMs && st.ctimeMs === cp.ctimeMs) {
            if (!cp.verifyPrefix) idle();
            continue;
          }

          // Keep the acknowledged object for rollback. Only a working copy may be mutated below.
          if (cp && cp === goodCheckpoint) cp = structuredClone(cp);
          // Take the entry out until this file succeeds. A retry must verify the complete prefix.
          prefixes?.delete(path);
          let tail: Buffer = Buffer.alloc(0);
          const full = (end: number) => {
            if (prefixes) tail = Buffer.allocUnsafe(Math.min(end, TAIL_BYTES));
            return prefixHash(path, end, 0, undefined, prefixes && tail);
          };
          const reuse = warm && readAt(path, cached.offset - cached.tail.length, cached.tail.length).equals(cached.tail);
          let hash = createHash("sha256");
          const sameFile = cp && size >= cp.offset && (matchesIdentity(cp, st) || root.kind === "codex");
          if (reuse) {
            hash = cached.hash.copy();
            tail = cached.tail;
          } else if (sameFile) hash = decoded?.prefix ?? full(cp.offset);
          const prefixMatches = !cp || cp.offset === 0 || hash.copy().digest("hex") === cp.fingerprint;
          // Legacy identities cannot use the metadata-only shortcut: verify the entire
          // acknowledged prefix before upgrading, including the authorized reboot fallback.
          if (cp && sameFile && prefixMatches && cp.birthtimeMs === undefined) {
            if (cp.identity !== legacyIdentity(st) && cp.inode === st.ino) {
              cp.migratedBy = "inode+prefix";
              opts.log?.(redactText(`migrate inode+prefix (legacy birth time UNKNOWN) file ${path}`));
            }
            cp.identity = identity(st);
            cp.inode = st.ino;
            cp.birthtimeMs = st.birthtimeMs;
            // Preserve the journal's verified offset and generation, even when ahead
            // of acknowledged progress. A later checkpoint loss must not migrate again.
            generations.files[path] = structuredClone(cp);
            reserve(path, acknowledged);
          }
          const migratedBy = cp?.migratedBy;
          if (cp && (!sameFile || !prefixMatches)) {
            opts.log?.(redactText(`reset ${path}: rotated or truncated`));
            const revision = matchesIdentity(cp, st)
              ? sha256Hex(`${cp.generation}:${(decoded?.digest ?? prefixHash(path, st.size).digest("hex"))}`).slice(0, 16)
              : fresh().generation;
            cp = fresh();
            cp.generation = revision;
            cp.retentionReplay = true;
            hash = createHash("sha256");
            result.resets++;
          } else if (cp && replay) {
            // The journal ran ahead of acknowledged progress on the same generation: an insert failed, or the
            // process stopped between the write-ahead record and the checkpoint. The journal's longer prefix just
            // verified, so resume from the acknowledged checkpoint. Replaying from 0 re-inserted whole files after
            // every network blip (R8: 22% of session_events). Lost checkpoints and compressed files still replay.
            const acked = state.files[path];
            const resumable = acked && !compressed && !acked.compressed && acked.generation === cp.generation
              && acked.offset > 0 && acked.offset < cp.offset && acked.parser.harness === cp.parser.harness;
            const ackedHash = resumable ? full(acked.offset) : undefined;
            if (resumable && ackedHash!.copy().digest("hex") === acked.fingerprint) {
              cp = structuredClone(acked);
              hash = ackedHash!;
            } else {
              const generation = cp.generation;
              cp = fresh();
              cp.generation = generation;
              hash = createHash("sha256");
            }
          }
          // A cached prefix already covers the whole detection window. Only a rewrite
          // could change that head, so verify it before reclassifying the generation.
          if (cp && !reuse) {
            const decided = cp.harnessDecided ? null : decideHarness();
            if (attributionChanged(cp) || (decided && decided !== cp.parser.harness)) {
              // Only attribution changed. Replace earlier rows under their original keys.
              const generation = cp.generation;
              cp = fresh();
              cp.generation = generation;
              hash = createHash("sha256");
              result.resets++;
            } else if (decided) {
              cp.harnessDecided = true;
            }
          }
          if (!cp) cp = fresh();
          if (!cp.offset) tail = Buffer.alloc(0);
          if (reuse && cp.offset) cp.verifyPrefix = true;
          else delete cp.verifyPrefix;
          // Fill legacy blank attribution for new lines only; retain the acknowledged offset.
          if (agy && !cp.parser.cwd) cp.parser.cwd = antigravityCwd(root.dir, path, session, root.kind);
          if (kiro) Object.assign(cp.parser, kiroMetadata(path, cp.parser));
          if (sameFile && prefixMatches) cp.migratedBy ??= migratedBy;
          cp.identity = identity(st);
          cp.inode = st.ino;
          cp.birthtimeMs = st.birthtimeMs;
          cp.compressed = packedHash ? { size: st.size, fingerprint: packedHash, complete: false } : undefined;
          cp.mtimeMs = st.mtimeMs;
          cp.ctimeMs = st.ctimeMs;
          state.files[path] = cp;
          dirty = true;

          let shippedFromFile = false;
          let opened: Stats | undefined;
          let fd: number, deletedSize = 0;
          async function* plainBatches(offset: number) {
            while (!deletedSize) {
              fd = openSync(path, "r");
              try {
                const chunk = readCompleteLines(fd, offset, batchBytes, maxRecordBytes, "ranges");
                opened = chunk.opened;
                if (!chunk.raw.length) break;
                yield chunk;
                offset = chunk.nextOffset;
              } finally { closeSync(fd); }
            }
          }
          // Replay or reclassification may have moved the resume point back to zero.
          const onlyTail = decoded && cp.offset < decoded.size && decoded.lastLineEnd <= cp.offset;
          const batches = onlyTail ? [] : decoded
            ? readZstd(physical, cp.offset, batchBytes, spawn, decoded.blocks, maxRecordBytes)
            : plainBatches(cp.offset);
          async function* boundedBatches() {
            for await (const chunk of batches) {
              if (opts.batchLines === undefined || chunk.lines.length <= opts.batchLines) { yield chunk; continue; }
              const base = chunk.nextOffset - chunk.raw.length;
              let start = base;
              for (let i = 0; i < chunk.lines.length; i += opts.batchLines) {
                const lines = chunk.lines.slice(i, i + opts.batchLines);
                const nextOffset = i + opts.batchLines < chunk.lines.length ? lines.at(-1)!.offset + lines.at(-1)!.bytes : chunk.nextOffset;
                yield { lines, nextOffset, raw: chunk.raw.subarray(start - base, nextOffset - base) };
                start = nextOffset;
              }
            }
          }
          for await (const chunk of boundedBatches()) {
            if (opts.shouldStop?.() || result.lines >= (opts.maxLines ?? Infinity)) break;
            const lines = chunk.lines.slice(0, (opts.maxLines ?? Infinity) - result.lines);
            const nextOffset = lines.length < chunk.lines.length ? lines.at(-1)!.offset + lines.at(-1)!.bytes : chunk.nextOffset;
            const raw = chunk.raw.subarray(0, nextOffset - cp.offset);
            // A fresh checkpoint starts at offset 0, so lines[0] is the file's first line.

            const parser = structuredClone(cp.parser);
            const retentionNow = Date.now();
            const rows = lines.map((l) => ({
              machine: opts.machine,
              harness: parser.harness,
              path,
              generation: cp!.generation,
              byte_offset: l.offset,
              content_hash: createHash("sha256").update(raw.subarray(l.offset - cp!.offset, l.offset - cp!.offset + l.bytes)).digest("hex"),
              line_bytes: l.bytes,
              // content_hash, line_bytes and the parsers keep the source bytes; only the archive copy is redacted (#81).
              [RAW_BYTES]: redactArchiveLine(raw.subarray(l.offset - cp!.offset, l.offset - cp!.offset + l.bytes)),
              ...(cursor ? parseCursor(raw.toString("utf8", l.offset - cp!.offset, l.offset - cp!.offset + l.bytes), parser)
                : kiro ? parseKiro(raw.toString("utf8", l.offset - cp!.offset, l.offset - cp!.offset + l.bytes), parser)
                : agy ? parseAntigravity(raw.toString("utf8", l.offset - cp!.offset, l.offset - cp!.offset + l.bytes), parser)
                : parseLine(raw.toString("utf8", l.offset - cp!.offset, l.offset - cp!.offset + l.bytes))),
            })).filter(row => !cp!.retentionReplay || retainSessionRow(row, retentionNow));
            // Deterministic token over the rows themselves. It does not stop a second copy: ClickHouse is told to
            // ignore it, so an identical retry is stored again and replaced on merge (src/lib/clickhouse.ts).
            if (opts.maxBatchJsonBytes !== undefined) boundedRowsBytes(rows, opts.maxBatchJsonBytes);
            const token = sha256Hex(`${opts.machine}\0${path}\0${cp.generation}\0${cp.offset}\0${nextOffset}\0${sha256Hex(JSON.stringify(rows))}`);
            // Hash the exact source buffer used by the parser, before yielding to the insert.
            const nextHash = hash.copy().update(raw);
            const fingerprint = nextHash.copy().digest("hex");
            // Replay progress may trail the verified archive prefix. Never discard its
            // fingerprint: a crash here must still detect rewrites of the archived suffix.
            if (opts.shouldStop?.()) break;
            const saved = generations.files[path];
            if (opened) {
              let current: Stats;
              try { current = statSync(path); }
              catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                current = fstatSync(fd!);
                deletedSize = current.size;
              }
              if ([opened, current].some(s => s.dev !== original.dev || s.ino !== original.ino ||
                s.birthtimeMs !== original.birthtimeMs) || opened.size < original.size || current.size < opened.size)
                throw Error("file replaced or shortened during read");
              // Growth can also be a longer rewrite. Only a concurrent change needs
              // another hash. Compare the actual parser bytes and any journal ahead.
              if (deletedSize || current.size !== original.size || current.mtimeMs !== original.mtimeMs || current.ctimeMs !== original.ctimeMs) {
                const source = deletedSize ? fd! : path;
                const check = prefixHash(source, nextOffset);
                // The lost insert can end inside this retry or beyond it.
                const end = saved?.offset;
                if (check.copy().digest("hex") !== fingerprint ||
                  (saved?.generation === cp.generation && end > cp.offset &&
                    (end > nextOffset ? prefixHash(source, end, nextOffset, check)
                      : hash.copy().update(raw.subarray(0, end - cp.offset))).digest("hex") !== saved.fingerprint))
                  throw Error("file rewritten during read");
              }
            }
            if (!saved || saved.generation !== cp.generation || nextOffset >= saved.offset) {
              generations.files[path] = { ...cp, offset: nextOffset, fingerprint, parser };
            }
            reserve(path, acknowledged);
            if (rows.length) {
              inserting = true;
              await opts.clickhouse.insert("session_events", rows, token);
              inserting = false;
              // A real INSERT acknowledgement proves the store recovered. Release only
              // insert-stage failures; bad source files keep their own retry deadlines.
              if (opts.fileFailureBackoff) {
                result.sessionInserted = true;
                for (const [failedPath, failure] of Object.entries(state.failures ?? {})) {
                  if (failure.source === "store") { delete state.failures![failedPath]; dirty = true; }
                }
              }
            }

            const shippedBytes = nextOffset - cp.offset;
            cp.parser = parser;
            hash = nextHash;
            if (prefixes && !compressed) {
              tail = raw.length >= TAIL_BYTES ? Buffer.from(raw.subarray(-TAIL_BYTES))
                : Buffer.concat([tail.subarray(Math.max(0, tail.length + raw.length - TAIL_BYTES)), raw]);
            }
            cp.offset = nextOffset;
            cp.fingerprint = fingerprint;
            goodCheckpoint = structuredClone(cp);
            state.legacyReplay = state.legacyReplay?.filter((p) => p !== path);
            dirty = true;
            shippedFromFile = true;
            result.lines += lines.length;
            result.bytes += shippedBytes;

            if (rate > 0) {
              const ahead = result.bytes / rate - (performance.now() - started) / 1000;
              if (ahead > 0) await Bun.sleep(ahead * 1000);
            }
            if (performance.now() - lastSave > saveEveryMs) flush();
            // Finish any slices already read, then stop before reopening the missing path.
            if (deletedSize) continue;
            const after = (opts.stat ?? statSync)(physical);
            // Re-enter identity verification next pass if the source changed while insertion was pending.
            if (identity(after) !== identity(st) || after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs) break;
          }
          if (cp.compressed) {
            // The reservation still references the pre-insert metadata until fold.
            cp.compressed = { ...cp.compressed, complete: cp.offset === size };
            dirty = true;
          } else if (prefixes && cp.offset > Math.max(TAIL_BYTES, HEAD_LINES_BYTES)) {
            const { identity, generation, offset, fingerprint } = cp;
            prefixes.set(path, { identity, generation, offset, fingerprint, hash, tail, size,
              verified: reuse ? cached.verified : admissionNow });
            if (prefixes.size > MAX_PREFIXES) prefixes.delete(prefixes.keys().next().value!);
          }
          if (shippedFromFile) result.files++;
          clearFailure();
          // Count the loss once after all buffered slices. There is no file to retry.
          if (deletedSize > cp.offset) {
            const loss = Error(`file deleted with ${deletedSize - cp.offset} unread bytes`);
            failures.push(loss);
            if (opts.fileFailureBackoff) opts.log?.(loss.message);
          }
        } catch (err) {
          prefixes?.delete(path);
          const reason = err instanceof Error ? err.message : String(err);
          const message = compressed ? `${sanitizeOutput(physical)}: ${sanitizeOutput(reason)}` : redactText(reason);
          // Keep the class (never the cause's text) so the heartbeat can tell an outage from a bad file.
          failures.push(Object.assign(new Error(message), err instanceof StoreUnreachableError ? { name: err.name } : {}));
          // The store is unreachable (DNS or connect, after the client's retries): every later file would
          // also write its journal ahead and fail. Stop the pass; acknowledged progress is saved below.
          if (err instanceof StoreUnreachableError) throw new AggregateError(failures, "ship failed for some files");
          if (goodCheckpoint) state.files[path] = goodCheckpoint;
          else delete state.files[path];
          // Never append after an uncertain short write. The next pass repairs the tail.
          if (journalFailed) throw new AggregateError(failures, `generation reservation failed: ${message}`);
          if (!opts.fileFailureBackoff) continue;
          const lastErrorClass = err instanceof Error ? sanitizeOutput(err.name) : "NonError";
          deferFailure(path, inserting ? "store" : "file", lastErrorClass, message);
        }
      }
    }
  } finally {
    if (dirty) flush();
    // One-shot callers stop here. The daemon retains the log between cached passes.
    if (!opts.cache && !journalFailed) journal.fold();
  }
  if (folders.size) {
    const message = "folder scan incomplete: " + [...folders].map(([code, n]) => code + "=" + n).join(" ");
    // Folders retry every pass. A persistent local failure must not keep the daemon heartbeat red.
    if (opts.fileFailureBackoff) opts.log?.(message);
    else throw new AggregateError(failures, message);
  }
  if (failures.length) throw new AggregateError(failures, "ship failed for some files");
  return result;
}
