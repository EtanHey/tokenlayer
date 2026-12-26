import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { hashFile } from "../lib/egress";
import { redactArchiveLine } from "../ship/archive-redact";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { ClickHouse } from "../lib/clickhouse";
import { verifySessionSchema } from "../lib/session-schema";

export class RestoreError extends Error {}
export type Selection = { machine?: string; path?: string; generation?: string };
type Identity = { machine: string; path: string; generation: string };
type Row = { offset: string; line_bytes: number; content_hash: string; raw_hex: string; stored: string };
// Hex literals keep all user-supplied identifiers out of SQL syntax, including quotes/backslashes.
const literal = (s: string) => `unhex('${Buffer.from(s).toString("hex")}')`;
const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");
// ID discovery can span every part. Use the reader's memory limit for that scan.
const lookupSettings = `SETTINGS do_not_merge_across_partitions_select_final=0, max_result_bytes=67108864,
  result_overflow_mode='throw', max_threads=2, max_block_size=4096, log_queries=0`;
const settings = `${lookupSettings}, max_memory_usage=536870912`;
const pageBytes = 4 * 1024 * 1024;

/** Read one file generation, including its id-less lines. Never combine archive identities. */
async function pinSession(ch: ClickHouse, id: string, selection: Selection) {
  await verifySessionSchema(ch);
  const filters = Object.entries(selection).map(([k, v]) => `${k}=${literal(v!)}`);
  const identities = await ch.queryJSON<Identity>(`SELECT DISTINCT machine, path, generation
    FROM tokenlayer.session_events FINAL
    WHERE (session_id=${literal(id)} OR session_alias=${literal(id)}) ${filters.map(f => `AND ${f}`).join(" ")}
    LIMIT 2 ${lookupSettings}`);
  if (!identities.length) throw new RestoreError("session not found for these selectors");
  if (identities.length !== 1) throw new RestoreError("ambiguous session: specify --machine, --path and --generation");
  const identity = identities[0];
  const where = Object.entries(identity).map(([k, v]) => `${k}=${literal(v)}`).join(" AND ");
  const [pin] = await ch.queryJSON<{ last: string; total: string }>(`SELECT toString(max(byte_offset)) AS last, toString(count()) AS total
    FROM tokenlayer.session_events FINAL WHERE ${where} ${settings}`);
  if (!Number(pin.total)) throw new RestoreError("archive disappeared during read");
  return { identity, where, last: BigInt(pin.last), total: Number(pin.total) };
}

function decode(hex: string) {
  if (!hex.length || hex.length % 2 || /[^a-f0-9]/i.test(hex)) throw new RestoreError("archive contains invalid byte encoding");
  return Buffer.from(hex, "hex");
}

// Slice oversized lines on the server so hex expansion never needs a larger result cap.
async function lineBytes(ch: ClickHouse, where: string, row: Row) {
  const chunks = [decode(row.raw_hex)];
  const size = Number(row.stored);
  for (let pos = pageBytes; pos < size; pos += pageBytes) {
    const parts = await ch.queryJSON<{ part: string }>(`SELECT hex(substring(raw, ${pos + 1}, ${pageBytes})) AS part
      FROM tokenlayer.session_events FINAL WHERE ${where} AND byte_offset=${row.offset}
      AND content_hash=${literal(row.content_hash)} AND length(raw)=${size} ${settings}`);
    if (parts.length !== 1) throw new RestoreError("archive changed during read");
    chunks.push(decode(parts[0].part));
  }
  const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  if (bytes.length !== size) throw new RestoreError("archive byte length or hash mismatch");
  return bytes;
}

function isRedacted(bytes: Buffer, sourceLength: number, offset: string) {
  if (!bytes.includes("[redacted]") || !redactArchiveLine(bytes).equals(bytes)) return false;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (bytes.length !== sourceLength) JSON.parse(text);
    return true;
  } catch {
    if (bytes.length !== sourceLength) throw new RestoreError(`archive offset ${offset}: redacted line is not JSON; exactness cannot be shown`);
    return false;
  }
}

async function writeSession(ch: ClickHouse, pin: Awaited<ReturnType<typeof pinSession>>, fd: number, pageRows: number) {
  const hash = createHash("sha256");
  let end = 0n, rows = 0, bytes = 0, redactedLines = 0;
  let cursor = "1";
  while (rows < pin.total) {
    // Resume after the actual key, never after the expected end. Even a second
    // hash at the previous offset or an overlap inside the last line must surface.
    const page = await ch.queryJSON<Row>(`SELECT toString(byte_offset) AS offset, line_bytes, content_hash,
      length(raw) AS stored, hex(substring(raw, 1, ${pageBytes})) AS raw_hex
      FROM tokenlayer.session_events FINAL WHERE ${pin.where} AND ${cursor}
      AND byte_offset <= ${pin.last} AND byte_offset < ${end + BigInt(pageBytes)}
      ORDER BY byte_offset, content_hash LIMIT ${pageRows} ${settings}`);
    if (!page.length) throw new RestoreError("archive has a gap or disappeared during read");
    for (const row of page) {
      if (!/^\d+$/.test(row.offset) || BigInt(row.offset) !== end || !row.line_bytes) throw new RestoreError("archive has a gap, overlap or conflicting offset");
      if (!/^[a-f0-9]{64}$/i.test(row.content_hash)) throw new RestoreError("archive lacks a source-byte hash (legacy rows cannot prove exactness)");
      const line = await lineBytes(ch, pin.where, row);
      if (line.indexOf(10) !== line.length - 1) throw new RestoreError("archive row is not one complete LF-terminated line");
      if (line.length !== row.line_bytes || digest(line) !== row.content_hash.toLowerCase()) {
        if (!isRedacted(line, row.line_bytes, row.offset)) throw new RestoreError("archive byte length or hash mismatch");
        redactedLines++;
      }
      writeFileSync(fd, line);
      hash.update(line);
      bytes += line.length;
      rows++;
      end += BigInt(row.line_bytes);
    }
    const last = page[page.length - 1];
    cursor = `(byte_offset, content_hash) > (${last.offset}, ${literal(last.content_hash)})`;
    if (rows > pin.total || (BigInt(last.offset) === pin.last) !== (rows === pin.total)) {
      throw new RestoreError("archive has a gap, overlap or conflicting offset");
    }
  }
  const [check] = await ch.queryJSON<{ total: string }>(`SELECT toString(count()) AS total
    FROM tokenlayer.session_events FINAL WHERE ${pin.where} AND byte_offset <= ${pin.last} ${settings}`);
  if (Number(check.total) !== pin.total) throw new RestoreError("archive changed during read");
  return { rows, bytes, redactedLines, byteExact: redactedLines === 0, sha256: hash.digest("hex") };
}

/** Check before writing unredacted archive data; repo destinations must be gitignored. */
function checkDestination(target: string): void {
  let ancestor = target;
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  ancestor = realpathSync(ancestor);
  const repo = Bun.spawnSync(["git", "-C", ancestor, "rev-parse", "--show-toplevel"], { stdout: "pipe", stderr: "pipe", env: { ...process.env, LC_ALL: "C" } });
  if (repo.exitCode === 0) {
    const ignored = Bun.spawnSync(["git", "-C", ancestor, "check-ignore", "-q", "--", target], { stdout: "ignore", stderr: "ignore" });
    if (ignored.exitCode !== 0) throw new RestoreError("restore destination inside a repo must be gitignored before writing");
  } else if (repo.exitCode !== 128 || !repo.stderr.toString().startsWith("fatal: not a git repository")) {
    throw new RestoreError("cannot verify destination gitignore status");
  }
}

/** Publish a private bundle only after complete validation. Existing restores are never overwritten. */
export async function restoreSession(ch: ClickHouse, id: string, options: Selection & { to?: string; pageRows?: number } = {}) {
  const { to, pageRows = 4096, ...selection } = options;
  if (!Number.isInteger(pageRows) || pageRows < 1 || pageRows > 4096) throw new RestoreError("invalid page size");
  const pin = await pinSession(ch, id, selection);
  const destination = resolve(to ?? join(homedir(), ".local/share/tokenlayer/restores"));
  checkDestination(join(destination, "restore-probe", "session.jsonl"));
  const created = mkdirSync(destination, { recursive: true, mode: 0o700 });
  let directory: string | undefined;
  function cleanup() {
    if (directory) rmSync(directory, { recursive: true, force: true });
    // Only remove newly created, still empty parents.
    if (created) for (let path = destination; path.length >= created.length; path = dirname(path)) {
      try { rmdirSync(path); } catch { break; }
      if (path === created) break;
    }
  }
  function interrupt(code: number) {
    try { cleanup(); } finally { process.exit(code); }
  }
  const onInt = () => interrupt(130);
  const onTerm = () => interrupt(143);
  process.once("SIGINT", onInt);
  process.once("SIGTERM", onTerm);
  try {
    // Resolve parent symlinks before the second check, so an alias cannot bypass repo protection.
    const parent = realpathSync(destination);
    checkDestination(join(parent, "restore-probe", "session.jsonl"));
    directory = mkdtempSync(join(parent, "restore-"));
    const file = join(directory, "session.jsonl");
    const partial = file + ".partial";
    checkDestination(file);
    checkDestination(partial);
    checkDestination(join(directory, "receipt.json"));
    const fd = openSync(partial, "wx", 0o600);
    let archive;
    try { archive = await writeSession(ch, pin, fd, pageRows); }
    finally { closeSync(fd); }
    if (hashFile(partial) !== archive.sha256) throw new RestoreError("restored file readback mismatch");
    renameSync(partial, file);
    const receipt = { directory, file, ...pin.identity, ...archive, scope: "archived-contiguous-prefix", sourceComplete: "unknown" };
    writeFileSync(join(directory, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    return receipt;
  } catch (error) {
    cleanup();
    throw error;
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  }
}
