import { redactDeep } from "../lib/redact";
import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { replaceFileSync } from "../lib/atomic-write";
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
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "spool.ndjson");
    this.rejectsFile = join(dir, "rejects.ndjson");
  }

  batches(): SpoolBatch[] {
    if (!existsSync(this.file)) return [];
    const out: SpoolBatch[] = [];
    const torn: string[] = [];
    for (const line of readFileSync(this.file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const b = JSON.parse(line) as SpoolBatch;
        if (typeof b.token === "string" && Array.isArray(b.rows)) out.push(b);
        else torn.push(line);
      } catch {
        torn.push(line);
      }
    }
    if (torn.length) {
      // Rewrite first: while that does not fit, recording them would add them to the rejects again on every pass.
      // A kill or a failed reject after it costs the text of the torn lines, never a batch.
      this.rewrite(out);
      for (const line of torn) this.reject({ reason: "torn spool line", line });
    }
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
    const fd = openSync(file, "a+", 0o600);
    try {
      const { size } = fstatSync(fd);
      const last = Buffer.alloc(1);
      // A killed run can leave a piece without its newline. End it here, or it swallows this line too.
      const torn = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
      try {
        writeFileSync(fd, `${torn ? "\n" : ""}${line}\n`);
      } catch (error) {
        // Take the piece out again: on a full disk the next page needs its room.
        try { ftruncateSync(fd, size); } catch { /* the next append ends the piece */ }
        throw error;
      }
      fsyncSync(fd); // Outside the inner try: the line is whole, so a failure here must not remove it.
    } finally {
      closeSync(fd);
    }
  }

  /** Always try the oldest batch. Space recovery can bypass a yield, never a shutdown. */
  async flush(
    send: (rows: unknown[], token: string) => Promise<void>,
    shouldYield?: () => boolean,
    onRemainingRows?: (count: number) => void,
    shouldStop?: () => boolean,
  ): Promise<number> {
    const all = this.batches();
    let sent = 0;
    let remaining = all;
    try {
      for (const b of all) {
        await send(b.rows, b.token);
        sent++;
        if (shouldStop?.() || (!this.needsEmptyRewrite && shouldYield?.())) break;
      }
    } finally {
      if (sent) {
        this.needsEmptyRewrite = false;
        try {
          remaining = all.slice(sent);
          this.rewrite(remaining);
        } catch (error) {
          // Only bypass the next cutoff if the suffix could not fit beside the original.
          // A transient rename failure must still let the drain poll between slow inserts.
          const code = (error as NodeJS.ErrnoException | null)?.code;
          this.needsEmptyRewrite = sent < all.length && (code === "ENOSPC" || code === "EDQUOT" || code === "EFBIG");
          throw error;
        }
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

  private rewrite(batches: SpoolBatch[]): void {
    replaceFileSync(this.file, batches.map((b) => `${JSON.stringify(b)}\n`).join(""), 0o600);
  }
}
