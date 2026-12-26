import { fixed, type ClickHouse } from "../lib/clickhouse";
import { redactDeep, redactText } from "../lib/redact";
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
  nowMs?: () => number;
  onInsertError?: (err: unknown) => void;
};

export type DrainResult = { drained: number; inserted: number; spooled: number; rejected: number };

// Identity fields never reach disk, even in the rejects file; everything else goes through the deep redactor.
const SECRET_FIELDS = ["source", "api_key", "access_token_sha256", "response_headers", "client_ip", "resolved_client_ip", "x_forwarded_for"];

async function fetchPage(opts: DrainOptions, count: number): Promise<unknown[]> {
  const url = `${opts.hubUrl.replace(/\/$/, "")}${USAGE_QUEUE_PATH}?count=${count}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${opts.mgmtKey}` } });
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

/**
 * The hub has already given this page away, so one write that fails must not cost the rest of it: the good rows go
 * first, then each reject on its own. Throws at the end when something could not be written.
 */
function keepPage(spool: Spool, rows: unknown[], rejects: Record<string, unknown>[]): void {
  const failed: string[] = [];
  const why = (err: unknown) => (err as Error).message;
  if (rows.length) {
    try { spool.append(rows); } catch (err) { failed.push(`spool write failed for ${rows.length} usage rows: ${why(err)}`); }
  }
  let unrecorded = 0, first = "";
  for (const reject of rejects) {
    try { spool.reject(reject); } catch (err) { if (!unrecorded++) first = why(err); }
  }
  if (unrecorded) failed.push(`rejects write failed for ${unrecorded} of ${rejects.length} items: ${first}`);
  if (failed.length) throw new Error(failed.join("; "));
}

/** Flush the spool, pop the usage queue until it is empty, spool what was popped, flush again. */
export async function drainOnce(opts: DrainOptions): Promise<DrainResult> {
  fixed(opts.clickhouse);
  const pageSize = opts.pageSize ?? 1000;
  const maxPages = opts.maxPages ?? 100;
  const result: DrainResult = { drained: 0, inserted: 0, spooled: 0, rejected: 0 };

  const now = opts.nowMs ?? (() => performance.now());
  let timedOut = false;
  const flush = async () => {
    // Give each send one poll interval too. Even two adjacent flushes with
    // a last send starting just before each cutoff spend at most 60 s of 300 s on inserts.
    const deadline = now() + 15_000;
    let signal: AbortSignal | undefined;
    try {
      await opts.spool.flush(async (rows, token) => {
        signal = AbortSignal.timeout(15_000);
        await opts.clickhouse.insert("proxy_usage", rows, token, signal);
        signal.throwIfAborted();
        result.inserted += rows.length;
      }, () => now() >= deadline);
    } catch (err) {
      timedOut = signal?.aborted ?? false;
      opts.onInsertError?.(err);
    }
  };

  await flush();

  for (let page = 0; page < maxPages; page++) {
    const items = await fetchPage(opts, pageSize);
    result.drained += items.length;
    const rows: unknown[] = [];
    const rejects: Record<string, unknown>[] = [];
    for (const item of items) {
      try {
        rows.push(mapUsageRecord(item, { hub: opts.hub }));
      } catch (err) {
        result.rejected++;
        rejects.push({ reason: redactText((err as Error).message), item: redactDeep(item, { extraKeys: SECRET_FIELDS }) });
      }
    }
    keepPage(opts.spool, rows, rejects);
    if (items.length < pageSize) break;
  }

  // A timed-out insert may still commit. Don't send it twice in this pass.
  if (!timedOut) await flush();
  result.spooled = opts.spool.batches().reduce((n, b) => n + b.rows.length, 0);
  return result;
}
