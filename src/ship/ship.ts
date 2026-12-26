import { retainSessionRow } from "../lib/session-retention";
import { redactText } from "../lib/redact";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync, type Stats } from "node:fs";
import { join } from "node:path";
import { RAW_BYTES, type ClickHouse } from "../lib/clickhouse";
import { redactArchiveLine } from "./archive-redact";
import { StoreUnreachableError } from "../lib/clickhouse-retry";
import { sha256Hex } from "../lib/hash";
import { detectHarness, newFileState, parseLine, type Harness, type SourceKind } from "./parse";
import { loadState, saveState, type FileCheckpoint, type ShipState } from "./state";
import { boundedRowsBytes, MAX_SERIALIZED_BATCH_BYTES } from "../lib/row-size";
import { recordLimit } from "./record-limit";
import { readCompleteLines } from "./tail";
import { compressedHash, inspectZstd, readZstd, type ZstdSpawner } from "./zst";
import { sanitizeOutput } from "../lib/egress";
import { antigravityCwd, antigravitySession, isAntigravity, parseAntigravity } from "./antigravity";

import { cursorIdentity, cursorWorkspaces, parseCursor } from "./cursor";
import { kiroMetadata, kiroSession, kiroT3Sessions, parseKiro } from "./kiro";

export type ShipRoot = { kind: SourceKind; dir: string };

export type ShipOptions = {
  /** Experimental. Share only between sequential daemon passes for one state path. */
  prefixCache?: Map<string, PrefixEntry>;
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

export type ShipResult = { files: number; lines: number; bytes: number; resets: number; deferred?: number };

const HEAD_LINES_BYTES = 64 * 1024;
const AUDIT_MS = 15 * 60_000;
type PrefixEntry = {
  checkpoint: string;
  hash: ReturnType<typeof createHash>;
  verifiedAt: number;
  touchedAt: number;
  size: number;
  guard: string;
};

// Keep digests only. The tail read for comparison also seeds the next tail.
function edges(path: string, offset: number) {
  const tailLength = Math.min(offset, HEAD_LINES_BYTES);
  const tail = readAt(path, offset - tailLength, tailLength);
  const head = offset <= HEAD_LINES_BYTES ? tail.subarray(0, 256) : readAt(path, 0, 256);
  if (tail.length !== tailLength || head.length !== Math.min(offset, 256)) throw Error("short prefix read");
  return { head, tail };
}
const guard = ({ head, tail }: ReturnType<typeof edges>) =>
  createHash("sha256").update(head).update(tail).digest("hex");
let warnedMissingZstd = false;

/** Shared discovery and logical identity for plain files and Codex compressed rollouts. */
export const isSessionPath = (path: string, compressed: boolean) => path.endsWith(".jsonl") || compressed && path.endsWith(".jsonl.zst");
export const logicalSessionPath = (path: string) => path.endsWith(".jsonl.zst") ? path.slice(0, -4) : path;
export const ownsSessionPath = (path: string, compressed: boolean, plainExists = existsSync) =>
  isSessionPath(path, compressed) && (path === logicalSessionPath(path) || !plainExists(logicalSessionPath(path)));

export function listJsonl(dir: string, compressed = false): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...listJsonl(p, compressed));
    else if (e.isFile() && ownsSessionPath(p, compressed)) out.push(p);
  }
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

/** Stream the entire acknowledged prefix in bounded buffers; never sample the middle away. */
function prefixHash(path: string, end: number, start = 0, hash = createHash("sha256")) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (let pos = start; pos < end;) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, end - pos), pos);
      if (!n) throw new Error("file shortened during prefix verification");
      hash.update(buf.subarray(0, n));
      pos += n;
    }
    return hash;
  } finally { closeSync(fd); }
}

const legacyIdentity = (st: Stats) => sha256Hex(`${st.dev}:${st.ino}:${st.birthtimeMs}`).slice(0, 16);
const identity = (st: Stats) => sha256Hex(`${st.ino}:${st.birthtimeMs}`).slice(0, 16);
const matchesIdentity = (cp: FileCheckpoint, st: Stats) => cp.birthtimeMs !== undefined
  ? cp.inode === st.ino && cp.birthtimeMs === st.birthtimeMs && cp.identity === identity(st)
  : cp.identity === legacyIdentity(st) || cp.inode === st.ino;

const defaultHarness = (kind: SourceKind): Harness => (kind === "claude" ? "claude" : "codex");

function freshCheckpoint(path: string, kind: SourceKind, st: Stats, head = headLines(path)): FileCheckpoint {
  const decided = detectHarness(kind, head);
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
  const writeState = opts.writeState ?? saveState;
  const now = opts.now ?? Date.now;
  const cache = opts.prefixCache;
  if (cache) {
    const time = now();
    for (const [path, entry] of cache) {
      if (time < entry.touchedAt || time - entry.touchedAt >= 3600_000) cache.delete(path);
    }
  }
  const state: ShipState = loadState(opts.statePath);
  let cursorPaths: Map<string, string> | undefined;
  let t3Kiro: Set<string> | undefined;
  // Separate write-ahead generation record retains revision lineage across progress checkpoint loss.
  const generationPath = `${opts.statePath}.generations`;
  const generations = loadState(generationPath);
  const rate = opts.rateBytesPerSec ?? 5 * 1024 * 1024;
  const batchBytes = opts.batchBytes ?? 4 * 1024 * 1024;
  const saveEveryMs = opts.saveEveryMs ?? 5000;
  const result: ShipResult = { files: 0, lines: 0, bytes: 0, resets: 0 };
  const started = performance.now();
  let lastSave = performance.now();
  let dirty = false;
  const failures: unknown[] = [];

  const save = () => {
    writeState(opts.statePath, state);
    lastSave = performance.now();
    dirty = false;
  };

  try {
    for (const root of opts.roots) {
      for (const physical of listJsonl(root.dir, root.kind === "codex")) {
        if (opts.shouldStop?.() || result.lines >= (opts.maxLines ?? Infinity)) {
          if (failures.length) throw new AggregateError(failures, "ship failed for some files");
          return result;
        }
        if (opts.files && !opts.files.includes(physical)) continue;
        const path = logicalSessionPath(physical);
        const retryAt = state.failures?.[path]?.nextRetryAt;
        const admissionNow = now();
        // A future clock jump or foreign writer must not defer a file beyond the cap.
        if (opts.fileFailureBackoff && retryAt !== undefined && admissionNow < retryAt && retryAt <= admissionNow + 30 * 60_000) {
          result.deferred = (result.deferred ?? 0) + 1;
          continue;
        }
        const clearFailure = () => {
          if (state.failures?.[path]) { delete state.failures[path]; dirty = true; }
        };
        const agy = isAntigravity(root.kind);
        const cursor = root.kind === "cursor";
        if (cursor && !cursorPaths) {
          try { cursorPaths = cursorWorkspaces(opts.cursorT3StatePath); }
          catch {
            // Registry metadata is optional. Keep shipping all sources with
            // unknown Cursor attribution, and retry the registry next pass.
            cursorPaths = new Map();
            opts.log?.("warning: Cursor workspace registry unavailable; cwd/project unknown for this pass");
          }
        }
        const cursorMeta = cursor ? cursorIdentity(root.dir, physical, cursorPaths) : null;
        if (cursor && !cursorMeta) continue;
        const kiro = root.kind === "kiro";
        const session = kiro ? kiroSession(root.dir, physical) : agy ? antigravitySession(root.dir, physical, root.kind) : "";
        if ((agy || kiro) && !session) continue;
        const compressed = physical.endsWith(".zst");
        if (compressed && !Bun.which("zstd")) {
          if (!warnedMissingZstd) {
            opts.log?.(sanitizeOutput("warning: zstd CLI missing from PATH; skipping compressed rollouts (checkpoints unchanged)"));
            warnedMissingZstd = true;
          }
          continue;
        }
        // Restore only unacknowledged mutations if processing this file fails.
        let inserting = false;
        let goodCheckpoint = state.files[path] ? structuredClone(state.files[path]) : undefined;
        try {
          let st: Stats;
          try {
            st = (opts.stat ?? statSync)(physical);
          } catch {
            continue;
          }
          let cp: FileCheckpoint | undefined = state.files[path];
          const recorded = generations.files[path];
          const replay = !cp || (recorded && (recorded.generation !== cp.generation || recorded.offset > cp.offset));
          if (compressed || replay || cp?.compressed) cache?.delete(path);
          if (replay && recorded) cp = structuredClone(recorded);
          const kiroHarness = kiro && ((t3Kiro ??= kiroT3Sessions(opts.kiroT3StatePath)).has(session) || cp?.parser.harness === "t3") ? "t3" : "kiro";
          if (!cp && !opts.files?.includes(physical) && !state.legacyReplay?.includes(path) && !(opts.fileFailureBackoff && state.failures?.[path]) && opts.sinceMs !== undefined && st.mtimeMs < opts.sinceMs) continue;
          if (compressed && cp?.compressed?.complete && cp.compressed.size === st.size && cp.birthtimeMs !== undefined && matchesIdentity(cp, st) && cp.mtimeMs === st.mtimeMs && cp.ctimeMs === st.ctimeMs && !replay) { clearFailure(); continue; }
          const packedHash = compressed ? await (opts.zstd?.fingerprint ?? compressedHash)(physical) : undefined;
          const decoded = compressed ? await inspectZstd(physical, cp?.offset ?? 0, opts.zstd?.spawn, maxRecordBytes) : undefined;
          const size = decoded?.size ?? st.size;
          const head = () => decoded?.head ?? headLines(path);
          const fresh = () => {
            const checkpoint = freshCheckpoint(path, root.kind, st, head());
            if (cp?.retentionReplay) checkpoint.retentionReplay = true;
            if (agy) Object.assign(checkpoint.parser, { sessionId: session, cwd: antigravityCwd(root.dir, path, session, root.kind), lastTsMs: 0 });
            if (cursorMeta) Object.assign(checkpoint.parser, cursorMeta);
            if (kiro) Object.assign(checkpoint.parser, { sessionId: session, ...kiroMetadata(path, cp?.parser), harness: kiroHarness });
            if (decoded) checkpoint.generation = decoded.digest.slice(0, 16);
            return checkpoint;
          };
          // Bootstrap the journal for checkpoints created before this version, including unchanged files.
          if (cp && !recorded) {
            generations.files[path] = structuredClone(cp);
            writeState(generationPath, generations);
          }
          if (cursorMeta && cp && cp.parser.cwd !== cursorMeta.cwd) {
            const generation = cp.generation;
            cp = fresh();
            cp.generation = generation;
            result.resets++;
          }
          if (kiro && cp && cp.parser.harness !== kiroHarness) {
            const generation = cp.generation;
            cp = fresh();
            cp.generation = generation;
            result.resets++;
          }
          const previous = cache?.get(path);
          const valid = previous && admissionNow >= previous.verifiedAt && admissionNow - previous.verifiedAt < AUDIT_MS
            && previous.checkpoint === JSON.stringify(cp);
          if (previous && !valid) cache?.delete(path);
          if (!cp) {
            if (st.size === 0) { clearFailure(); continue; }
          } else if ((!cp.auditPending || valid) && !compressed && !replay && !cp.compressed && st.size === cp.offset && cp.birthtimeMs !== undefined && matchesIdentity(cp, st) && st.mtimeMs === cp.mtimeMs && st.ctimeMs === cp.ctimeMs) {
            clearFailure();
            continue;
          }

          // Touched since the last pass: verify identity before trusting the offset, even when the size is unchanged.
          let hash = createHash("sha256");
          const sameFile = cp && size >= cp.offset && (matchesIdentity(cp, st) || root.kind === "codex");
          cache?.delete(path);
          let sample = sameFile && cp && valid && size > previous.size && matchesIdentity(cp, st)
            ? edges(path, cp.offset) : undefined;
          if (sample && guard(sample) !== previous!.guard) sample = undefined;
          const reused = sample && previous;
          if (sameFile) hash = decoded?.prefix ?? reused?.hash.copy() ?? prefixHash(path, cp.offset);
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
            writeState(generationPath, generations);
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
            const ackedHash = resumable ? prefixHash(path, acked.offset) : undefined;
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
          if (cp && !cp.harnessDecided) {
            const decided = detectHarness(root.kind, head());
            if (decided && decided !== cp.parser.harness) {
              // Earlier rows carry the default harness; reship the file so every row agrees.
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
          if (reused && cp.offset) cp.auditPending = true;
          else delete cp.auditPending;
          const cacheable = cache && !compressed && !recorded?.compressed && (!replay || !recorded)
            && (!reused || cp.offset > 0);
          if (cacheable && !sample) sample = edges(path, cp.offset);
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
          async function* plainBatches(offset: number) {
            for (;;) {
              const chunk = readCompleteLines(path, offset, batchBytes, maxRecordBytes);
              if (!chunk.raw.length) break;
              yield chunk;
              offset = chunk.nextOffset;
            }
          }
          const batches = compressed ? readZstd(physical, cp.offset, batchBytes, opts.zstd?.spawn, decoded?.blocks, maxRecordBytes) : plainBatches(cp.offset);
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
            if (sample) {
              if (sample.head.length < 256) sample.head = Buffer.concat([sample.head, raw.subarray(0, 256 - sample.head.length)]);
              sample.tail = raw.length >= HEAD_LINES_BYTES ? raw.subarray(-HEAD_LINES_BYTES)
                : Buffer.concat([sample.tail.subarray(Math.max(0, sample.tail.length + raw.length - HEAD_LINES_BYTES)), raw]);
            }
            const protectedPrefix = generations.files[path];
            if (!protectedPrefix || protectedPrefix.generation !== cp.generation || nextOffset >= protectedPrefix.offset) {
              generations.files[path] = { ...cp, offset: nextOffset, fingerprint, parser };
            }
            writeState(generationPath, generations);
            if (rows.length) {
              inserting = true;
              await opts.clickhouse.insert("session_events", rows, token);
              inserting = false;
              // A real INSERT acknowledgement proves the store recovered. Release only
              // insert-stage failures; bad source files keep their own retry deadlines.
              if (opts.fileFailureBackoff) {
                for (const [failedPath, failure] of Object.entries(state.failures ?? {})) {
                  if (failure.source === "store") { delete state.failures![failedPath]; dirty = true; }
                }
              }
            }

            const shippedBytes = nextOffset - cp.offset;
            cp.parser = parser;
            hash = nextHash;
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
            if (performance.now() - lastSave > saveEveryMs) save();
            const after = (opts.stat ?? statSync)(physical);
            // Re-enter identity verification next pass if the source changed while insertion was pending.
            if (identity(after) !== identity(st) || after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs) break;
          }
          if (cp.compressed) {
            cp.compressed.complete = cp.offset === size;
            dirty = true;
          }
          if (cacheable && sample && cp.offset) {
            if (cache.size >= 4096) cache.delete(cache.keys().next().value!);
            cache.set(path, { checkpoint: JSON.stringify(cp), hash, guard: guard(sample), size,
              verifiedAt: reused?.verifiedAt ?? admissionNow, touchedAt: admissionNow });
          }
          if (shippedFromFile) result.files++;
          clearFailure();
        } catch (err) {
          cache?.delete(path);
          const reason = err instanceof Error ? err.message : String(err);
          const message = compressed ? `${sanitizeOutput(physical)}: ${sanitizeOutput(reason)}` : redactText(reason);
          // Keep the class (never the cause's text) so the heartbeat can tell an outage from a bad file.
          failures.push(Object.assign(new Error(message), err instanceof StoreUnreachableError ? { name: err.name } : {}));
          // The store is unreachable (DNS or connect, after the client's retries): every later file would
          // also write its journal ahead and fail. Stop the pass; acknowledged progress is saved below.
          if (err instanceof StoreUnreachableError) throw new AggregateError(failures, "ship failed for some files");
          if (goodCheckpoint) state.files[path] = goodCheckpoint;
          else delete state.files[path];
          if (!opts.fileFailureBackoff) continue;
          const count = (state.failures?.[path]?.failures ?? 0) + 1;
          const nextRetryAt = now() + Math.min(30_000 * 2 ** Math.min(count - 1, 6), 30 * 60_000);
          (state.failures ??= {})[path] = {
            failures: count, nextRetryAt, source: inserting ? "store" : "file",
            lastErrorClass: err instanceof Error ? sanitizeOutput(err.name) : "NonError",
          };
          dirty = true;
          opts.log?.(`file failure; next retry at ${new Date(nextRetryAt).toISOString()}: ${redactText(path)}; ${message}`);
        }
      }
    }
  } finally {
    if (dirty) {
      try { save(); } catch (err) { cache?.clear(); throw err; }
    }
  }
  if (failures.length) throw new AggregateError(failures, "ship failed for some files");
  return result;
}
