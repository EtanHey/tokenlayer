import { statSync } from "node:fs";
import { toClickHouseTime } from "../lib/time";
import { sanitizeOutput } from "../lib/egress";
import { folderReader } from "../ship/discovery";
import { antigravityCwd, antigravitySession, isAntigravity, parseAntigravity } from "../ship/antigravity";
import { cursorIdentity, cursorWorkspaces, parseCursor } from "../ship/cursor";
import { kiroMetadata, kiroSession, kiroT3Sessions, parseKiro } from "../ship/kiro";
import { detectHarness, newFileState, parseLine, parseProviderLine, type Harness, type SourceKind } from "../ship/parse";
import { listJsonl, logicalSessionPath, type ShipRoot } from "../ship/ship";
import { readCompleteLines, splitLines } from "../ship/tail";
import { spawnZstd, type ZstdSpawner } from "../ship/zst";
import { projectFromCwd, repoFromSlug } from "./project";
import {
  compareDailyRows,
  dailyRowKey,
  israelDay,
  israelDayStartUtcMs,
  resolveClient,
  T3_ANTIGRAVITY_PATH,
  type ClientMonthRow,
  type HarnessMonthRow,
  type UsageClient,
  type UsageDailyRow,
} from "./types";

const EPOCH0 = toClickHouseTime(0);
const HEAD_BYTES = 64 * 1024;
const PLAIN_CHUNK_BYTES = 1024 * 1024;
const ZST_CONCURRENCY = 6;

export type AggregateOptions = {
  machine: string;
  roots: ShipRoot[];
  since?: string;
  kiroT3StatePath?: string;
  cursorT3StatePath?: string;
  zstdSpawn?: ZstdSpawner;
  onWarning?: (msg: string) => void;
};

export type AggregateResult = {
  rows: UsageDailyRow[];
  filesScanned: number;
  filesSkippedBySince: number;
  filesFailed: number;
  failuresByKind: Record<string, number>;
  contributingPaths: number;
  /** Exact file indices contributing to each row key (for exact provenance after date filtering). */
  fileIdsByRowKey: Map<string, Set<number>>;
};

type FileBucket = {
  day: string;
  /** null means empty cwd on this line; resolved at EOF using hasAnyCwd. */
  project: string | null;
  model: string;
  sessions: Set<string>;
  messages: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  reasoning_tokens: number;
};

type GlobalBucket = {
  day: string;
  machine: string;
  harness: string;
  client: string;
  project: string;
  model: string;
  sessions: Set<string>;
  messages: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  reasoning_tokens: number;
  source_paths: number;
};

type ParsedRow = {
  ts: string;
  session_id: string;
  cwd: string;
  type: string;
  role: string;
  model: string | null;
  message_id: string;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  reasoning_tokens: number | null;
};

function codexTokenTotal(line: string): string {
  try {
    const o = JSON.parse(line) as { payload?: { info?: { total_token_usage?: unknown } } };
    const total = o?.payload?.info?.total_token_usage;
    return total !== undefined && total !== null ? JSON.stringify(total) : "null";
  } catch {
    return "null";
  }
}

function extractCodexOriginator(line: string): string {
  try {
    const o = JSON.parse(line) as { payload?: { originator?: unknown } };
    return typeof o?.payload?.originator === "string" ? o.payload.originator : "";
  } catch {
    return "";
  }
}

function parseClickHouseUtcMs(ts: string): number {
  return Date.parse(ts.replace(" ", "T") + "Z");
}

async function* streamPlainLines(path: string): AsyncGenerator<string> {
  let offset = 0;
  for (;;) {
    const chunk = readCompleteLines(path, offset, PLAIN_CHUNK_BYTES);
    if (!chunk.raw.length) break;
    for (const line of chunk.lines) yield line.text;
    offset = chunk.nextOffset;
  }
}

async function* streamZstdLines(path: string, spawn = spawnZstd): AsyncGenerator<string> {
  if (!Bun.which("zstd")) throw new Error("zstd CLI is required for compressed rollouts");
  const proc = spawn(path);
  let carry = Buffer.alloc(0);
  let failed = false;
  try {
    for await (const rawChunk of proc.stdout) {
      const chunk = Buffer.from(rawChunk);
      const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const lastNl = buf.lastIndexOf(0x0a);
      if (lastNl < 0) {
        carry = buf;
        continue;
      }
      const res = splitLines(buf.subarray(0, lastNl + 1), 0);
      for (const line of res.lines) yield line.text;
      carry = lastNl + 1 < buf.length ? Buffer.from(buf.subarray(lastNl + 1)) : Buffer.alloc(0);
    }
    if ((await proc.exited) !== 0) throw new Error("zstd decode failed");
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    try {
      proc.kill();
      await proc.exited;
    } catch (err) {
      if (!failed) throw err;
    }
  }
}

type DiscoveredFile = {
  kind: SourceKind;
  rootDir: string;
  physical: string;
  logical: string;
  compressed: boolean;
  session: string;
  cursorMeta: { sessionId: string; cwd: string } | null;
  kiroHarness: Harness | null;
};

type FileOutcome = {
  harness: Harness;
  client: UsageClient;
  logical: string;
  hasAnyCwd: boolean;
  buckets: Map<string, FileBucket>;
};

async function processFile(file: DiscoveredFile, zstdSpawn?: ZstdSpawner): Promise<FileOutcome> {
  const agy = isAntigravity(file.kind);
  const kiro = file.kind === "kiro";
  const cursor = file.kind === "cursor";
  const defaultHarness: Harness = file.kiroHarness
    ?? (file.kind === "claude" ? "claude"
      : file.kind === "codex" ? "codex"
      : file.kind === "antigravity-cli" ? "antigravity"
      : file.kind === "t3-antigravity" ? "t3"
      : file.kind === "cursor" ? "cursor"
      : "kiro");

  const parser = newFileState(file.kind, defaultHarness, 0);
  if (agy) {
    Object.assign(parser, {
      sessionId: file.session,
      cwd: antigravityCwd(file.rootDir, file.logical, file.session, file.kind),
      lastTsMs: 0,
    });
  }
  if (file.cursorMeta) Object.assign(parser, file.cursorMeta);
  if (kiro) Object.assign(parser, { sessionId: file.session, ...kiroMetadata(file.logical, parser), harness: defaultHarness });

  const headLines: string[] = [];
  let headBytes = 0;
  let harnessDecided: Harness | null = file.kiroHarness ?? (agy || cursor ? defaultHarness : null);

  let contextSession = "";
  let contextCwd = "";
  let contextModel = "";
  let hasAnyCwd = false;
  let lastCodexTotal = "";
  let claudeEntrypoint = "";
  let codexOriginator = "";
  const seenMessageIds = new Set<string>();
  const buckets = new Map<string, FileBucket>();

  const stream = file.compressed ? streamZstdLines(file.physical, zstdSpawn) : streamPlainLines(file.physical);
  for await (const text of stream) {
    if (harnessDecided === null && headBytes < HEAD_BYTES) {
      headBytes += Buffer.byteLength(text, "utf8") + 1;
      if (headBytes <= HEAD_BYTES) headLines.push(text);
    }

    const claude = file.kind === "claude" ? parseProviderLine(text) : undefined;
    const row: ParsedRow = claude ? claude.row : cursor
      ? parseCursor(text, parser)
      : kiro
        ? parseKiro(text, parser)
        : agy
          ? parseAntigravity(text, parser)
          : parseLine(text);

    // Match rollup SQL `WHERE e.ts > toDateTime64(0, 3, 'UTC')`.
    if (row.ts === EPOCH0) continue;

    // Scan across the full file (not just the 64 KiB head) to match rollup SQL `claude_ep` / `codex_orig`.
    let copied = false;
    if (claude && (row.type === "user" || row.type === "assistant")) {
      if (typeof claude.fields.entrypoint === "string") claudeEntrypoint ||= claude.fields.entrypoint;
      copied = Object.hasOwn(claude.fields, "forkedFrom");
    } else if (file.kind === "codex" && !codexOriginator && row.type === "session_meta") {
      codexOriginator = extractCodexOriginator(text);
    }

    if (row.session_id) contextSession = row.session_id;
    if (row.cwd) {
      contextCwd = row.cwd;
      hasAnyCwd = true;
    }
    if (row.model) contextModel = row.model;

    let credited = true;
    if (row.message_id) {
      if (seenMessageIds.has(row.message_id)) credited = false;
      else seenMessageIds.add(row.message_id);
    } else if (row.type === "event_msg" && row.role === "token_count") {
      const total = codexTokenTotal(text);
      if (total === lastCodexTotal) credited = false;
      else lastCodexTotal = total;
    }
    // Copied history still sets context for new answers in this file.
    if (!credited || copied) continue;

    const inp = row.input_tokens ?? 0;
    const out = row.output_tokens ?? 0;
    const cr = row.cache_read_tokens ?? 0;
    const cw = row.cache_creation_tokens ?? 0;
    const reas = row.reasoning_tokens ?? 0;
    if (inp + out + cr + cw + reas === 0 && row.type !== "kiro:usage_summary") continue;

    const ms = parseClickHouseUtcMs(row.ts);
    if (!Number.isFinite(ms) || ms <= 0) continue;
    const day = israelDay(ms);
    const project = contextCwd ? projectFromCwd(contextCwd) : null;
    const model = contextModel;
    const session = contextSession || file.logical;
    const key = `${day}\0${project ?? "\x01"}\0${model}`;
    let b = buckets.get(key);
    if (!b) {
      b = {
        day,
        project,
        model,
        sessions: new Set<string>(),
        messages: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        reasoning_tokens: 0,
      };
      buckets.set(key, b);
    }
    b.sessions.add(session);
    b.messages += 1;
    b.input_tokens += inp;
    b.output_tokens += out;
    b.cache_read_tokens += cr;
    b.cache_creation_tokens += cw;
    b.reasoning_tokens += reas;
  }

  const finalHarness = harnessDecided ?? detectHarness(file.kind, headLines) ?? defaultHarness;
  // A Codex file only gets harness t3 from its T3 Code marker. The rollup still has that harness after the marker expires.
  if (file.kind === "codex" && (finalHarness === "t3" || codexOriginator === "T3 Code")) {
    return { harness: "codex", client: "t3-code", logical: file.logical, hasAnyCwd, buckets };
  }
  // T3 Antigravity: who ran is Antigravity, where it ran is T3 (rollup SQL twin: file_meta, T3_ANTIGRAVITY_PATH_SQL).
  if (file.kind === "t3-antigravity" && T3_ANTIGRAVITY_PATH.test(file.logical)) {
    return { harness: "antigravity", client: "t3-code", logical: file.logical, hasAnyCwd, buckets };
  }
  const finalClient = resolveClient(finalHarness, claudeEntrypoint, codexOriginator);
  // An Agent SDK run that names no app is Claude's own (rollup SQL twin: file_meta), never T3's.
  const harness = finalClient === "agent-sdk" ? "claude" : finalHarness;
  return { harness, client: finalClient, logical: file.logical, hasAnyCwd, buckets };
}

/**
 * Scan local session roots with the shipper's own parsers and aggregate per Israel day.
 * Read-only: never writes checkpoints, never mutates source files or ClickHouse.
 */
export async function aggregateLocalRoots(opts: AggregateOptions): Promise<AggregateResult> {
  const sinceCutoffMs = opts.since ? israelDayStartUtcMs(opts.since) - 86_400_000 : undefined;
  let cursorPaths: Map<string, string> | undefined;
  let t3Kiro: Set<string> | undefined;
  let filesSkippedBySince = 0;
  const failuresByKind: Record<string, number> = {};
  const fail = (kind: SourceKind, path: string, reason: string) => {
    const key = reason === "folder" ? kind + ".folder" : path.endsWith(".zst") ? kind + ".zst" : kind;
    failuresByKind[key] = (failuresByKind[key] ?? 0) + 1;
    opts.onWarning?.(`skipped ${key} (${reason}): ${sanitizeOutput(JSON.stringify(path))}`);
  };

  const read = folderReader(undefined, Date.now);
  const discovered: DiscoveredFile[] = [];
  for (const root of opts.roots) {
    const agy = isAntigravity(root.kind);
    const kiro = root.kind === "kiro";
    const cursor = root.kind === "cursor";
    // listJsonl treats reader errors as empty folders. Record them before it does.
    const files = listJsonl(root.dir, root.kind === "codex", dir => {
      try {
        return read(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") fail(root.kind, dir, "folder");
        throw err;
      }
    });
    for (const physical of files) {
      const logical = logicalSessionPath(physical);
      if (cursor && !cursorPaths) {
        try {
          cursorPaths = cursorWorkspaces(opts.cursorT3StatePath);
        } catch {
          cursorPaths = new Map();
          opts.onWarning?.("warning: Cursor workspace registry unavailable; cwd/project unknown");
        }
      }
      const cursorMeta = cursor ? cursorIdentity(root.dir, physical, cursorPaths) : null;
      if (cursor && !cursorMeta) continue;
      const session = kiro
        ? kiroSession(root.dir, physical)
        : agy
          ? antigravitySession(root.dir, physical, root.kind)
          : "";
      if ((agy || kiro) && !session) continue;
      const compressed = physical.endsWith(".zst");
      let mtimeMs: number;
      try {
        const st = statSync(physical);
        if (st.size === 0) continue;
        mtimeMs = st.mtimeMs;
      } catch { // read-failure: Record the failed path before skipping it.
        fail(root.kind, physical, "stat failed");
        continue;
      }
      if (sinceCutoffMs !== undefined && mtimeMs < sinceCutoffMs) {
        filesSkippedBySince++;
        continue;
      }
      if (compressed && !Bun.which("zstd")) {
        fail(root.kind, physical, "zstd missing from PATH");
        continue;
      }
      const kiroHarness: Harness | null = kiro
        ? ((t3Kiro ??= kiroT3Sessions(opts.kiroT3StatePath)).has(session) ? "t3" : "kiro")
        : null;
      discovered.push({ kind: root.kind, rootDir: root.dir, physical, logical, compressed, session, cursorMeta, kiroHarness });
    }
  }

  const globalBuckets = new Map<string, GlobalBucket>();
  const fileIdsByRowKey = new Map<string, Set<number>>();
  let filesScanned = 0;
  let contributingPaths = 0;

  const mergeOutcome = (fileId: number, outcome: FileOutcome) => {
    filesScanned++;
    if (outcome.buckets.size === 0) return;
    const fallbackProject = outcome.hasAnyCwd ? "(other)" : repoFromSlug(outcome.logical);
    const touchedKeys = new Set<string>();
    let contributed = false;

    for (const b of outcome.buckets.values()) {
      if (opts.since && b.day < opts.since) continue;
      contributed = true;
      const project = b.project ?? fallbackProject;
      const gKey = dailyRowKey({
        day: b.day,
        machine: opts.machine,
        harness: outcome.harness,
        client: outcome.client,
        project,
        model: b.model,
      });
      let g = globalBuckets.get(gKey);
      if (!g) {
        g = {
          day: b.day,
          machine: opts.machine,
          harness: outcome.harness,
          client: outcome.client,
          project,
          model: b.model,
          sessions: new Set<string>(),
          messages: 0,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          reasoning_tokens: 0,
          source_paths: 0,
        };
        globalBuckets.set(gKey, g);
      }
      for (const s of b.sessions) g.sessions.add(s);
      g.messages += b.messages;
      g.input_tokens += b.input_tokens;
      g.output_tokens += b.output_tokens;
      g.cache_read_tokens += b.cache_read_tokens;
      g.cache_creation_tokens += b.cache_creation_tokens;
      g.reasoning_tokens += b.reasoning_tokens;
      if (!touchedKeys.has(gKey)) {
        touchedKeys.add(gKey);
        g.source_paths += 1;
        let ids = fileIdsByRowKey.get(gKey);
        if (!ids) {
          ids = new Set<number>();
          fileIdsByRowKey.set(gKey, ids);
        }
        ids.add(fileId);
      }
    }
    if (contributed) contributingPaths++;
  };

  // Run plain files and compressed files with bounded concurrency.
  let nextIdx = 0;
  const workerCount = Math.min(ZST_CONCURRENCY, Math.max(1, discovered.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const idx = nextIdx++;
        if (idx >= discovered.length) break;
        const file = discovered[idx]!;
        try {
          const outcome = await processFile(file, opts.zstdSpawn);
          mergeOutcome(idx, outcome);
        } catch {
          fail(file.kind, file.physical, "read or parse failed");
        }
      }
    }),
  );

  const rows: UsageDailyRow[] = [...globalBuckets.values()]
    .map((g) => ({
      day: g.day,
      machine: g.machine,
      harness: g.harness,
      client: g.client,
      project: g.project,
      model: g.model,
      sessions: g.sessions.size,
      messages: g.messages,
      input_tokens: g.input_tokens,
      output_tokens: g.output_tokens,
      cache_read_tokens: g.cache_read_tokens,
      cache_creation_tokens: g.cache_creation_tokens,
      reasoning_tokens: g.reasoning_tokens,
      source: "backfill" as const,
      source_paths: g.source_paths,
    }))
    .sort(compareDailyRows);

  const filesFailed = Object.values(failuresByKind).reduce((sum, n) => sum + n, 0);
  return { rows, filesScanned, filesSkippedBySince, filesFailed, failuresByKind, contributingPaths, fileIdsByRowKey };
}

export function summarizeByHarnessMonth(rows: readonly UsageDailyRow[]): HarnessMonthRow[] {
  const byKey = new Map<string, HarnessMonthRow & { daySet: Set<string> }>();
  for (const r of rows) {
    const month = r.day.slice(0, 7);
    const key = `${r.harness}\0${month}`;
    let agg = byKey.get(key);
    if (!agg) {
      agg = {
        harness: r.harness,
        month,
        days: 0,
        daySet: new Set<string>(),
        sessions: 0,
        messages: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        reasoning_tokens: 0,
      };
      byKey.set(key, agg);
    }
    agg.daySet.add(r.day);
    agg.sessions += r.sessions;
    agg.messages += r.messages;
    agg.input_tokens += r.input_tokens;
    agg.output_tokens += r.output_tokens;
    agg.cache_read_tokens += r.cache_read_tokens;
    agg.cache_creation_tokens += r.cache_creation_tokens;
    agg.reasoning_tokens += r.reasoning_tokens;
  }
  return [...byKey.values()]
    .map(({ daySet, ...rest }) => ({ ...rest, days: daySet.size }))
    .sort((a, b) => a.harness.localeCompare(b.harness) || a.month.localeCompare(b.month));
}

export function summarizeByClientMonth(rows: readonly UsageDailyRow[]): ClientMonthRow[] {
  const byKey = new Map<string, ClientMonthRow & { daySet: Set<string> }>();
  for (const r of rows) {
    const month = r.day.slice(0, 7);
    const key = `${r.client}\0${month}`;
    let agg = byKey.get(key);
    if (!agg) {
      agg = {
        client: r.client,
        month,
        days: 0,
        daySet: new Set<string>(),
        sessions: 0,
        messages: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        reasoning_tokens: 0,
      };
      byKey.set(key, agg);
    }
    agg.daySet.add(r.day);
    agg.sessions += r.sessions;
    agg.messages += r.messages;
    agg.input_tokens += r.input_tokens;
    agg.output_tokens += r.output_tokens;
    agg.cache_read_tokens += r.cache_read_tokens;
    agg.cache_creation_tokens += r.cache_creation_tokens;
    agg.reasoning_tokens += r.reasoning_tokens;
  }
  return [...byKey.values()]
    .map(({ daySet, ...rest }) => ({ ...rest, days: daySet.size }))
    .sort((a, b) => a.client.localeCompare(b.client) || a.month.localeCompare(b.month));
}
