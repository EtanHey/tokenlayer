import { redactDeep } from "../lib/redact";
import * as fs from "node:fs";
import { join } from "node:path";
import { replaceWithNewTempSync } from "../lib/atomic-write";
import { ownsLock } from "../lib/flock";
import { sha256Hex } from "../lib/hash";

export type SpoolBatch = { token: string; rows: unknown[] };

/**
 * Write-ahead spool for drained usage records. The usage queue is destructive on read, so every
 * popped page is fsynced here before any insert; a batch leaves the spool only after ClickHouse
 * accepted it. A crash between pop and fsync can lose the page. The batch token names the batch in
 * this file; ClickHouse ignores it, so a retried batch is stored again (src/lib/clickhouse.ts).
 */
export class Spool {
  readonly file: string;
  readonly rejectsFile: string;
  private needsEmptyRewrite = false;

  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "spool.ndjson");
    this.rejectsFile = join(dir, "rejects.ndjson");
  }

  get locked(): boolean {
    return ownsLock(join(this.dir, "drain.lock"));
  }

  batches(deferred?: string[]): SpoolBatch[] {
    if (!fs.existsSync(this.file)) return [];
    const out: SpoolBatch[] = [];
    const torn = deferred ?? [];
    for (const line of fs.readFileSync(this.file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const b = JSON.parse(line) as SpoolBatch;
        if (typeof b.token === "string" && Array.isArray(b.rows)) {
          out.push(b);
          continue;
        }
      } catch { /* keep the original fragment below */ }
      torn.push(line);
    }
    if (torn.length) this.rewrite(out, torn, !!deferred && this.locked);
    return out;
  }

  pending(): number {
    return this.batches().length;
  }

  /** Durably append a batch; returns its dedup token. */
  append(rows: unknown[]): string {
    const token = sha256Hex(`${Date.now()}:${process.pid}:${Math.random()}:${JSON.stringify(rows)}`);
    this.appendLine(this.file, JSON.stringify({ token, rows }));
    return token;
  }

  /** Durably add one whole line. When it does not fit, throw and leave the lines before it as they were. */
  private appendLine(file: string, line: string): void {
    const fd = fs.openSync(file, "a+", 0o600);
    try {
      const { size } = fs.fstatSync(fd);
      const last = Buffer.alloc(1);
      // A killed run can leave a piece without its newline. End it here, or it swallows this line too.
      const torn = size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
      try {
        fs.writeFileSync(fd, `${torn ? "\n" : ""}${line}\n`);
      } catch (error) {
        // Take the piece out again: on a full disk the next page needs its room.
        try { fs.ftruncateSync(fd, size); } catch { /* the next append ends the piece */ }
        throw error;
      }
      fs.fsyncSync(fd); // Outside the inner try: the line is whole, so a failure here must not remove it.
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Always try the oldest batch. Space recovery can bypass a yield, never a shutdown. */
  async flush(
    send: (rows: unknown[], token: string) => Promise<void>,
    shouldYield?: () => boolean,
    onRemainingRows?: (count: number) => void,
    shouldStop?: () => boolean,
  ): Promise<number> {
    // Only the drain supplies a shutdown check independent of the deadline.
    // Without it, keep requiring a clean spool before the first send.
    const torn: string[] = [];
    let remaining = this.batches(shouldStop && torn);
    let sent = 0;
    try {
      for (const b of remaining) {
        await send(b.rows, b.token);
        sent++;
        if (shouldStop?.() || (!this.needsEmptyRewrite && shouldYield?.())) break;
      }
    } finally {
      if (sent) {
        remaining = remaining.slice(sent);
        this.rewrite(remaining, torn);
      }
    }
    // Only a successful flush can report the durable suffix. Errors leave counting to the caller.
    onRemainingRows?.(remaining.reduce((n, b) => n + b.rows.length, 0));
    return sent;
  }

  reject(entry: Record<string, unknown>, page?: { index: number; extraKeys: readonly string[] }): void {
    const at = new Date().toISOString();
    let line: string;
    try {
      const evidence = page ? redactDeep(entry, page) : entry;
      line = JSON.stringify({ at, ...(redactDeep(evidence) as Record<string, unknown>) });
    } catch (error) {
      if (!page) throw error;
      line = JSON.stringify({ at, reason: "could not prepare usage reject", index: page.index });
    }
    // A disk failure still belongs to keepPage's write error count.
    this.appendLine(this.rejectsFile, line);
  }

  private rewrite(batches: SpoolBatch[], torn: string[], defer?: boolean): void {
    try {
      replaceWithNewTempSync(this.file, batches.map((b) => `${JSON.stringify(b)}\n`).join(""), 0o600);
    } catch (error) {
      // A nonempty copy may never fit beside the original. A transient rename failure
      // still needs the normal cutoff so slow inserts don't starve the queue.
      const code = (error as NodeJS.ErrnoException | null)?.code;
      this.needsEmptyRewrite = !!batches.length && ["ENOSPC", "EDQUOT", "EFBIG"].includes(code ?? "");
      if (defer && this.needsEmptyRewrite) return;
      throw error;
    }
    this.needsEmptyRewrite = false;
    // Only record fragments after rename. Otherwise every failed rewrite would duplicate them.
    for (const line of torn) this.reject({ reason: "torn spool line", line });
    torn.length = 0;
  }
}
