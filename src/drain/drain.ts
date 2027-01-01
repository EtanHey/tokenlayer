import * as fs from "node:fs";
import { fixed, type ClickHouse } from "../lib/clickhouse";
import { redactDeep } from "../lib/redact";
import { sha256Hex } from "../lib/hash";
import { mapUsageRecord } from "./record";
import type { Spool } from "./spool";

/** Verified in CLIProxyAPI internal/api/server_management_v8.go:43 (GET, `count` query param, default 1). */
export const USAGE_QUEUE_PATH = "/v8/management/observability/usage/queue";

export type DrainOptions = {
  hubUrl: string;
  mgmtKey: string;
  hub: string;
  clickhouse: ClickHouse;
  spool: Spool;
  pageSize?: number;
  maxPages?: number;
  stopping?: boolean;
  nowMs?: () => number;
  insertTimeoutMs?: number;
  onPoll?: () => void;
  onInsertError?: (err: unknown) => void;
};

export type DrainResult = { drained: number; inserted: number; spooled: number; rejected: number };

// Identity fields never reach disk, even in the rejects file; everything else goes through the deep redactor.
const SECRET_FIELDS = ["source", "api_key", "access_token_sha256", "response_headers", "client_ip", "resolved_client_ip", "x_forwarded_for"];

async function fetchPage(opts: DrainOptions, count: number): Promise<unknown[]> {
  const url = `${opts.hubUrl.replace(/\/$/, "")}${USAGE_QUEUE_PATH}?count=${count}`;
  // A timeout can lose this popped page, but waiting indefinitely loses later pages to expiry.
  const res = await fetch(url, { headers: { Authorization: `Bearer ${opts.mgmtKey}` }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`usage queue GET failed: HTTP ${res.status}`);
  }
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
    if (!Array.isArray(body)) throw new Error("non-array");
  } catch {
    // Malformed bodies can contain encoded JSON that cannot be safely scrubbed by field name.
    const receipt = { reason: "malformed hub page", bytes: Buffer.byteLength(text), sha256: sha256Hex(text) };
    opts.spool.reject(redactDeep(receipt, { extraKeys: SECRET_FIELDS }) as typeof receipt);
    throw new Error("usage queue returned malformed page; durable reject receipt saved");
  }
  return body;
}

type UsageReject = { index: number; reason: string; item: unknown };

/**
 * The hub has already given this page away, so one write that fails must not cost the rest of it: the good rows go
 * first, then each reject on its own. Throws at the end when something could not be written.
 */
function keepPage(spool: Spool, rows: unknown[], rejects: UsageReject[]): void {
  const failed: string[] = [];
  const why = (err: unknown) => (err as Error).message;
  if (rows.length) {
    try { spool.append(rows); } catch (err) { failed.push(`spool write failed for ${rows.length} usage rows: ${why(err)}`); }
  }
  let unrecorded = 0, first = "";
  for (const { index, reason, item } of rejects) {
    try {
      spool.reject({ reason, item }, { index, extraKeys: SECRET_FIELDS });
    } catch (err) {
      if (!unrecorded++) first = why(err);
    }
  }
  if (unrecorded) failed.push(`rejects write failed for ${unrecorded} of ${rejects.length} items: ${first}`);
  if (failed.length) throw new Error(failed.join("; "));
}

/** Flush the spool, pop the usage queue until it is empty, spool what was popped, flush again. */
export async function drainOnce(opts: DrainOptions): Promise<DrainResult> {
  fixed(opts.clickhouse);
  const { spool, pageSize = 1000, maxPages = 100, nowMs: now = () => performance.now() } = opts;
  const result: DrainResult = { drained: 0, inserted: 0, spooled: 0, rejected: 0 };

  // main holds drain.lock for the pass. A crash before rename leaves a redundant
  // copy only if the original is readable. Fail before polling if either step fails.
  const reclaim = () => {
    const temp = spool.file + ".tmp";
    if (!fs.lstatSync(temp, { throwIfNoEntry: false })) return;
    if (!spool.locked) throw Error("drain.lock required");
    fs.readFileSync(spool.file);
    fs.rmSync(temp);
  };
  reclaim();

  const flush = async (onRemainingRows?: (count: number) => void) => {
    // A store taking just over 15 s must still be able to clear the oldest batch.
    // Two normal flushes allow 2 × (15 + 45) = 120 s of the hub's 300 s for inserts.
    const deadline = now() + 15_000;
    let signal: AbortSignal | undefined;
    try {
      await spool.flush(async (rows, token) => {
        signal = AbortSignal.timeout(opts.insertTimeoutMs ?? 45_000);
        await opts.clickhouse.insert("proxy_usage", rows, token, signal);
        signal.throwIfAborted();
        result.inserted += rows.length;
      }, () => now() >= deadline, onRemainingRows, () => !!opts.stopping);
    } catch (err) {
      opts.onInsertError?.(err);
      reclaim(); // A failed rewrite can itself leave a copy behind.
      return signal?.aborted;
    }
  };

  const timedOut = await flush();

  for (let page = 0; page < maxPages && !opts.stopping; page++) {
    // Match appendLine's open before the destructive GET. Space can still run out later.
    fs.closeSync(fs.openSync(spool.file, "a+", 0o600));
    const items = await fetchPage(opts, pageSize);
    opts.onPoll?.();
    result.drained += items.length;
    const rows: unknown[] = [];
    const rejects: UsageReject[] = [];
    for (const [index, item] of items.entries()) {
      try {
        rows.push(mapUsageRecord(item, { hub: opts.hub }));
      } catch (err) {
        result.rejected++;
        rejects.push({ index, reason: (err as Error).message, item });
      }
    }
    keepPage(spool, rows, rejects);
    if (items.length < pageSize) break;
  }

  // A timed-out insert may still commit. Don't send it twice in this pass.
  // main holds drain.lock across the pass. Only the final flush knows the post-poll count.
  // On failure, reread after onInsertError, which may itself change the spool.
  let remaining: number | undefined;
  if (!timedOut && !opts.stopping) await flush(count => { remaining = count; });
  result.spooled = remaining ?? spool.batches().reduce((n, b) => n + b.rows.length, 0);
  return result;
}
