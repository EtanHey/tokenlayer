# Drain spool crash ordering

**Model only.** The drain can lose a page before its first durable write.
The model separates that failure from recovery of pages already on disk.

## Where a row can disappear

1. `Finish` completes the initial empty flush in `src/drain/drain.ts`.
2. `Pop` removes page 1 via `GET /v8/management/observability/usage/queue?count=…`.
   The hub has already consumed it. There is no later hub acknowledgement,
   visibility timeout or redelivery on client death. The 300-second retention
   described in [Drain guarantees](../../docs/telemetry.md#drain-guarantees)
   applies to items still queued.
3. `Crash` before `Persist` loses the volatile page. Neither the spool nor
   ClickHouse holds it. Restart fetches page 2. This violates `NoLoss` even
   if all subsequent inserts succeed.

The Bun test exits a child after mapping and before append to reproduce that
trace against a destructive loopback queue. An interrupted HTTP response can
leave the same gap. These are source-derived traces, without a TLC verdict.

## After append

- `Persist` represents a complete fsynced NDJSON line in `src/drain/spool.ts`.
  Every mapped page is spooled before insert. Even a failed initial flush
  allows new pages to be appended before the final flush.
- `Commit` accepts the oldest outstanding batch. `Ack` advances the in-memory
  prefix only after `src/lib/clickhouse.ts` confirms the synchronous insert
  with `wait_end_of_query=1`, HTTP success and no exception header or body.
- `Fail` covers rejection before commit and a lost or ambiguous reply after
  commit. Like successful `Finish`, it removes only the confirmed prefix via
  the final rewrite and rename. On failure of batch 2, batch 2 stays.
  A process crash before rename instead leaves **both** batches for replay,
  even if batch 1 was acknowledged.

**The drain no longer relies on the token.** The model commits a batch and its token in one step.
ClickHouse 26.10 writes the token first, so a server kill in between makes the retry a no-op
that is answered OK. Inserts now set `deduplicate_insert=disable`, and every replay stores a
second copy, as in `Evicted.cfg` and `Recovery.cfg`. `Retained.cfg` describes the old behaviour.
`tests/integration/insert-kill.it.test.ts` forces that kill on a real server.

The token survives replay. [The table](../../schema/002_proxy_usage.sql) sets
`non_replicated_deduplication_window = 10000`. The retained-token case assumes
identical block formation and deduplication within that window. With eviction,
`Commit → Crash → Forget → Commit` can insert two physical copies. `Forget`
abstracts enough intervening writes to evict a token, independent of elapsed time.
`ReplacingMergeTree(ingested_at)` replaces rows on
`(credential, toDate(ts), ts, execution_id)` within monthly partitions.
Exact retries share that key and partition, so [v_requests](../../schema/005_views.sql)
uses `FINAL` to see one logical request. Raw reads can overcount before merging.
The model assumes distinct request keys and tracks physical duplicates. It
does not verify ClickHouse internals or guarantee that execution IDs are unique.

## Run and interpret

```sh
bun test tests/drain/spool-conformance.test.ts
python3 formal/drain-spool/check.py --output /absolute/new/receipt-directory
```

The runner reuses the hub-routing Java and jar pins and result classifier.
Supply an existing matching jar with `--jar` if needed. Nothing is downloaded.
Each case gets one worker, 512 MiB, 90 seconds, copied inputs and a raw log.
An exit of zero means the expected outcomes below matched, including failures.

| Configuration | Expected result |
| --- | --- |
| Current.cfg | `NoLoss` fails at pop → crash. |
| Retained.cfg | Durable custody, confirmed removal, insert order and physical uniqueness hold with retained tokens. |
| Evicted.cfg | `NoDuplicate` fails on replay after eviction. |
| Recovery.cfg | Custody and ordering hold even with eviction. `Drained` holds given eventual recovery and fair processing. |
| Outage.cfg | `Drained` fails when repeated errors or crashes can continue despite fair processing. |
| Generated pop, commit, ack, error | Each `MissingCut` violation witnesses the corresponding Bun snapshot in `Cuts`. |

Two one-row pages bound a finite input. One writer runs both flushes.
The polling drain and `--once` enforce this assumption with an exclusive `flock` on `drain.lock` beside the spool.
`WF_s(Recover)` eventually ends crashes and insert failures. `WF_s(Drive)`
lets enabled poll, append, insert, reply and rewrite steps progress.
Drainage covers every durably appended batch, including retries. An empty
spool alone cannot establish end-to-end delivery. The abstraction assumes
complete writes, atomic rename, process crashes only, and no expiry of unread
pages. It excludes malformed input, rejects, torn lines, disk faults and power loss.
