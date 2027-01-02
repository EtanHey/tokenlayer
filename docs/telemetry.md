# Telemetry store

One ClickHouse database `tokenlayer` on the M1 hub (`tailscale serve :8123`, tailnet only).
Apply the schema with `bun run schema:apply` (reads `CLICKHOUSE_*` from the environment; every file is idempotent).

| Table | Feed | Sort key | Engine |
|---|---|---|---|
| `proxy_usage` | `tokenlayer-drain` ← `GET /v8/management/observability/usage/queue` | `(credential, toDate(ts), ts, execution_id)` | ReplacingMergeTree, monthly partitions |
| `session_events` | `tokenlayer-ship` on each Mac | `(machine, path, generation, byte_offset, content_hash)` | ReplacingMergeTree, daily partitions (R12) |
| `session_folder_days` | materialized view on `session_events` (schema/016) | `(day, session_id, folder)` | AggregatingMergeTree, 35 days |
| `usage_daily` | `bin/tokenlayer rollup-daily` (M1 every 15 min) + `backfill-daily` per Mac | `(day, machine, harness, client, project, model)` | ReplacingMergeTree(updated_at), monthly partitions, no TTL |
| `systemone_calls` | Jev ledger drain | `reservation_id` | ReplacingMergeTree(ingested_at) |
| `vendor_usage` | vendor collector and history backfill | `(vendor, observed_at)` | ReplacingMergeTree, daily partitions, 30-day TTL |
| `raw_documents` | pinned acquisitions (separate DDL in `src/raw-document/schema.sql`, outside schema apply) | `(revision_id, acquisition_id)` | ReplacingMergeTree |

Drain identity columns use hashes: `credential` = `labelHash(auth_index)`,
`account_hash` = `labelHash(source)` (email / project / upstream key), `client_key_hash` = `labelHash(api_key)`.
`labelHash` is `sha256("tokenlayer:v1:" + value)[:16]` (`src/lib/hash.ts`), shared by steer and usage.json so their labels match `proxy_usage.credential`.

Quota history (5h, 7d and Fable `7d_oi` utilization, resets, status) is the `ratelimit` map of `proxy_usage`:
the hub's rate-limit headers from every served response. There is no per-credential snapshot table.
`credentials_snap` (schema 003) was meant for steer snapshots, but steer was never deployed, so it never had a row;
it was removed from the schema on 2026-11-19. A hub that already has the table keeps it until the guarded maintenance step.
The first line only looks; `--apply` deletes, so it needs [the owner's decision](../LEAD.md#data-nobody-touches) each time:

```sh
bun run schema:drop-scratch
bun run schema:drop-scratch --apply
```

Both commands use the same `CLICKHOUSE_*` environment and login as `schema:apply`.
The default is a dry run. In both modes, they first scan object definitions in all databases
for references to the three retired tables; any dependent object is named with the table it
reads, and the command refuses before dropping anything. Re-apply current views before
retrying if an installed view still reads a retired table. They print the BEFORE/AFTER table list (name, engine, total_rows),
count `credentials_snap` exactly first, and refuse with a nonzero exit before any drop if it
has a row. Otherwise they count `r7_session_events_narrow` and `r7_session_events_day`;
`--apply` drops all three. Absent tables are harmless on rerun. Run it only
with writers to these retired tables absent throughout the maintenance window; the count
and DROP are separate statements, not a transaction. `schema:apply` does not recreate them.

## Drain guarantees

- The usage queue is destructive on read and keeps items for `redis-usage-queue-retention-seconds` (300 on the hub),
  so the drain targets a poll every 15 s and asks for pages with `?count=1000` until a short page,
  at most 100 pages in one pass. The next pass goes on from there; `--once` stops after one.
  Before and after polling, it tries the oldest saved batch and stops starting new inserts
  after 15 s per flush. Each insert gets 45 s, including the response body. With a 15 s
  deadline, a store that takes 16 s every time could keep the oldest batch on disk forever.
  Two normal flushes between polls budget 2 × (15 + 45) = 120 s for inserts. If a send times
  out before the poll, the drain still polls and saves new rows, then skips the second flush.
  It retries the same body and token next pass. Even `--once` can leave rows logged as `spooled`.
- Removing confirmed batches requires space for a temporary copy of the remaining batches.
  If that rewrite fails, the original stays on disk. Until a rewrite succeeds, the same
  process skips the 15 s cutoff on subsequent flushes so it can send the whole backlog and
  write an empty file. Each insert still gets 45 s. Recovery can delay polling beyond 300 s
  and unread hub rows can expire. A restart restores the normal cutoff.
  If shutdown arrives while a full disk still prevents the rewrite, already confirmed batches
  stay on disk and the drain sends them again after restart.
- The polling drain and `--once` hold an exclusive lock on `drain.lock` beside the spool for the entire run.
  A second drain exits before reading the spool or popping a page. The kernel releases the lock on process death.
- Every popped page is fsynced to `~/.local/state/tokenlayer/drain/spool.ndjson` before any insert. A batch leaves the
  spool only after ClickHouse confirms the insert (below).
  Its token names the batch, but ClickHouse is told to ignore it (`deduplicate_insert=disable`, `src/lib/clickhouse.ts`):
  a retry after an unclear failure stores the batch again. ClickHouse 26.10 writes a token before it commits the rows, so
  after a hard kill in between it answered OK to the retry and stored nothing
  ([issue 122275](https://github.com/ClickHouse/ClickHouse/issues/122275)). Even a much later retry keeps
  the original month and key `(credential, toDate(ts), ts, execution_id)`. `ReplacingMergeTree(ingested_at)`
  keeps the newest copy when the parts merge. Use `FINAL` for sums even outside the token window.
- `session_events`, `systemone_calls` and `raw_documents` also disable insert deduplication.
  Jev saves hashes only after confirmation and rereads the ledger next pass. Its alert and provider view
  use `FINAL` to pick the greatest `ingested_at` for each reservation, including late reconciliations.
  Raw storage reports `ACK_UNKNOWN` and leaves replay to the caller. Changed bytes produce a new revision.
  Coverage checks the last row per key with `FINAL` and rejects mismatched metadata or bytes.
- `vendor_usage` disables insert deduplication too. Before each insert the collector looks up the
  `(vendor, observed_at)` keys already stored and sends only the missing ones, so polling an unchanged snapshot
  inserts nothing and the first real reading of a key stays. A backfilled row does not count as stored: a real reading
  of the same time replaces it. The collector deletes delivered inbox files only after that insert
  is confirmed or every key was found. The history backfill skips a reading whose vendor already has one in the same
  five minutes, so a rerun stores only what is missing. Two writers that both look before either stores can still
  leave two copies. The table has no version column: the copy inserted last wins, whatever its value. Read with `FINAL`.
- `fable_switch_events` disables insert deduplication. The shipper retries the pinned JSONL batch until
  ClickHouse confirms it. While replies keep getting lost, each successful retry adds another permanent copy
  of the batch about every 30 seconds. This plain MergeTree keeps all copies with no limit.
  Count events with `uniqExact(event_id)`, or group by `event_id` before aggregating. The ID is the SHA-256
  of the original JSON line. For older rows with an empty ID, use `if(event_id = '', lower(hex(SHA256(payload))), event_id)`
  in place of `event_id`.
- **On replacing tables**, when an insert was stored but its answer was lost, the retry stores the row again
  with a later `ingested_at`, and after a merge only that copy stays. The live history query then sees the reading as known
  later, by the retry's delay (`min(ingested_at)` in `src/forecast/history.ts`). In `session_events`, when two events of
  one session have the same time and different folders, the tie can go to the other folder. Sums, levels and resets do
  not change.
- Items that cannot be mapped go to `rejects.ndjson` with identity fields redacted.
  An item that cannot be prepared for that file either leaves a line with only the reason and its place in the page.
- **Failed writes:** the pass ends and logs `spool write failed for N usage rows` or
  `rejects write failed for N of M items`, with the cause.
  On a full disk (`ENOSPC`) the piece that did fit is taken out again, so the file stays as it was. If that fails too,
  the piece stays and the next append ends it. The hub has already given the page away, so those rows are lost,
  or only those items when it was the rejects file. When only the fsync fails, the lines are whole and stay; the rows
  are sent on a later pass, unless the Mac goes down before they reach the disk.
  Batches already in the spool stay and keep their tokens.
- Malformed pages retain only a byte count and SHA-256 receipt through the ordinary reject deep redactor.
  Raw bodies are never retained, including non-array JSON and encoded strings.
- Drain proxy_usage rows and their spool preserve telemetry text and public rate-limit
  header values without ingest redaction or failure-body truncation. Identity columns
  remain hashed. Rejected records and error egress retain sanitization.
- Egress (rejects, logs, stderr, thrown errors and usage.json) passes the shared redactor
  (`src/lib/redact.ts`). It removes known API/OAuth key prefixes, JWTs, PEM private keys and emails;
  bearer tokens of at least 8 characters (including letters-only tokens); URL userinfo with a password;
  and values named by sensitive fields, regardless of the value's prefix. Field matching covers camelCase,
  snake_case and hyphenated names, including env prefixes ending in `_PASSWORD`, `_KEY`, `_TOKEN` or `_SECRET`.
  Text assignments accept single/double quotes and escaped JSON quotes, including `passphrase` and `pwd`
  fields. Sensitive JSON objects and arrays are replaced as a unit, preserving sibling fields. CLI flags
  accept `--password x` and `--token=x`, including escaped spaces and adjacent quoted segments in one
  argument. JSON string escapes are decoded before scanning their content, including tabs between flags
  and values and line breaks before header values. Authorization, Cookie, Set-Cookie and X-*-Key header
  values are removed in full. Steer's space-delimited `credentials=` count keeps up to nine digits.
  Structured numeric values and ordinary usage fields are preserved. This is shape-based sanitization,
  not a guarantee for arbitrary unlabeled secrets, encoded payloads or unknown credential formats.
- An insert counts as acknowledged only when ClickHouse confirms it: `wait_end_of_query=1`, no
  `X-ClickHouse-Exception-Code` header and no exception in the body. HTTP 200 alone is not trusted.
- Known gap: a crash or SIGKILL between the destructive HTTP pop and the spool fsync loses that page.
  SIGTERM lets drain finish the current pass before exiting.
- If a Redis-protocol subscriber is attached to the hub's usage channel, CLIProxyAPI publishes to it *instead of*
  queueing (`internal/redisqueue/queue.go` `Enqueue`). Nothing in this setup subscribes; keep it that way.

## Shipper guarantees (`tokenlayer-ship`)

Cursor native transcript discovery, UNKNOWN metadata, and raw archive semantics: [Cursor source](cursor.md).

- Each daemon pass stats every known folder and transcript, except a file that waits up to 30 minutes after a failure
  and, without the `zstd` program, a compressed one. It lists a folder again when its
  identity or metadata changes. It samples metadata before listing and discards listings from
  the last two seconds of folder changes. New files and appends stay eligible on the next pass.
  A restart, backfill or daily aggregation starts with a full walk.
  Data written and then removed between checks can be lost. Checking idle files once every
  six passes would widen this window from about ten seconds to about a minute, so even files
  untouched for a day keep the normal polling interval.
- Cursor and Kiro each refresh their T3 lookup on the first new or changed transcript in a pass,
  or after ten minutes on idle sources. A registry-only change can leave an existing row with an
  old or unknown workspace or a native Kiro label until refresh. Changed files use fresh data.
  Earlier files in that pass see the refreshed lookup next pass. The existing replay rules correct
  changed Cursor paths and promote Kiro sessions to T3 without changing the generation.
  A failed read drops the lookup. Cursor ships with unknown attribution and retries next pass.
  Kiro reports the file failure and follows normal retry rules.
- Sources: `~/.claude/projects/**/*.jsonl` (includes `<session>/subagents/agent-*.jsonl`) and `~/.codex/sessions/**/*.{jsonl,jsonl.zst}` (including T3-origin Codex rollouts).
- Compressed Codex rollouts require `zstd` on the shipper's PATH (`brew install zstd` on macOS).
  The daemon resolves the program once per pass when needed. The launchd template includes Homebrew in PATH.
  If unavailable, the process emits one sanitized warning,
  skips compressed files without changing their progress checkpoints or generation journal, and continues
  shipping plain files. The daemon stays running; compressed files retry when `zstd` becomes available.
  Decode uses `zstd -qdc -- PATH` with backpressure and checked exit status. Bun 1.4.4's
  `node:zlib.createZstdDecompress` accepted a truncated frame in the fixture probe, so it is not used.
  The first streaming pass validates the entire file before inserts and verifies any recorded decoded prefix;
  a second verifies each fixed 256 KiB block against fingerprints from that successful decode before streaming batches.
  If only an unterminated tail remains after any reset or replay, the shipper skips the second decode.
  The checkpoint stays incomplete, so the next pass hashes and validates the archive again.
  A verified acknowledged prefix is decoded but neither reinserted nor rate-counted. No full-file memory buffer or decoded disk copy is made. Batch buffers are bounded by
  the larger of the budget (capped at 64 MiB) and one line, plus a pipe chunk; decoded lines above 64 MiB fail before insertion.
  Offsets, content hashes, raw bytes and the rate cap use decoded coordinates. Verification reads are additional I/O.
- `.jsonl.zst` maps to the logical `.jsonl` path. Its verified old prefix reuses the plain-file generation,
  including existing inode-derived v3 generations. Keep progress, `.generations` and `.generations.log` together:
  compression and later materialization back to plain can change the inode without changing replacement keys.
  An unseen compressed rollout uses the first 16 hex digits of its complete decoded SHA-256 as generation.
  Rewrites that do not match the protected prefix retain the existing revision rules and archive variants.
  Compressed checkpoints also record compressed size, SHA-256, mtime/ctime and successful completion;
  unchanged completed containers skip decode, changed containers replay. Decode failures report a sanitized path
  and a content-free reason, leave existing checkpoints intact and do not block other files in the pass.
- There is no automatic migration for lost lineage: if progress and the journal are absent and the old plain inode is gone,
  its old generation cannot be reconstructed from compressed content. Restore the journal before replay; otherwise
  pause backfill and reconcile the logical path's existing generations using an operator-approved occurrence/hash
  export before importing. Do not silently replay under a new generation and claim unique counts.
  Do not wait for archaeology to import a live `.jsonl.zst`: the shipper [owns it](../src/archaeology/README.md),
  whether or not the installed shipper can read it yet. Backfill it with the shipper.
- `harness`: Claude files whose lines carry `entrypoint: "sdk-ts"` or `"t3-code"` → `t3` (T3 drives Claude Code via the Agent SDK).
  Only `t3-code` is T3's own stamp (T3 Code sets `CLAUDE_CODE_ENTRYPOINT=t3-code`); `sdk-ts` is the Agent SDK's default,
  written by any TypeScript SDK app, so `usage_daily` rolls those files up as `claude / agent-sdk`, not T3 (see below).
  Other explicit entrypoints → `claude`. Without any `version`/`entrypoint` fields in the inspected head,
  a user/assistant record with a message object, nonempty string `client_platform`, and both top-level
  `sessionId`/`session_id` strings beginning `cse_` → `claude-cloud`.
  Paths, filenames and thinking contents do not decide this. Other Claude files default to `claude` while
  undecided (including version-only records). Detection uses complete lines in the first 64 KiB; untouched
  completed checkpoints stay skipped, undecided checkpoints recheck on append, and state-loss replay redetects.
  Archaeology calls detection per line and does not retain this cross-line CLI veto; its cloud inventory
  allowlist and precedence handling remain a separate recovery follow-up.
  Codex files whose `session_meta.payload.originator` is `"T3 Code"` → `t3`, otherwise `codex`.
  A file whose head has no deciding line yet ships with the default and is reshipped once it is decided.
  Harness is a file-level column, excluded from generation identity so late classification and state loss
  do not duplicate lines. On a returning inode whose head was rewritten in place, `harness` may change
  for unchanged archived lines when they are replayed.
- Antigravity keeps each record's native `model`; missing models stay empty, including worker
  records without a model. T3 cwd uses `conversations/<native-id>.meta` first. When absent,
  the shipper opens `../../statev2.sqlite` relative to its Antigravity provider root read-only,
  joins the native ID through T3 provider/thread/project metadata, and prefers `worktreePath`
  over the project workspace root. Missing, unavailable or conflicting metadata stays unknown;
  conversation databases and message tables are never queried. Blank checkpoint cwd is resolved
  on append without resetting offsets. This change does not backfill existing blank rows;
  attribution applies to new lines. Historical backfill requires a separate later operation.
- A line is `(machine, path, generation, byte_offset, content_hash)`: the full SHA-256 covers exact source
  bytes including LF (and CR if present), before decoding. Different content cannot replace an archive
  even if generation/offset recur. Generation tracks device/inode/birthtime and rewrite lineage, not archive safety.
- The write-ahead journal consists of a v3 `<statePath>.generations` snapshot and its `.log` file.
  The shipper appends one JSON line per reservation and fsyncs it before sending the insert. On the first
  append of a pass it also syncs the directory. Each line names its v3 snapshot by SHA-256 (or `missing`
  before initial creation). A rewrite also records the previous acknowledged generation, so restoring
  that generation cannot conceal a pending rewrite. Readers apply complete lines in order only to
  the named snapshot, last per path wins.
  Only a final fragment without LF is ignored. The writer trims it before continuing. A broken complete line
  stops recovery. The longest verified prefix still protects earlier chunks through repeated crashes.
- At the smaller of 1 MiB and the snapshot size, and on clean shutdown, the writer fsyncs a new snapshot,
  renames it and syncs its directory before truncating and syncing the log. A crash before truncation
  leaves the last record for each path already in the snapshot. Recovery checks this before trimming.
  The history importer reads both files and keeps its own
  space-checked whole snapshots for rollback. All ship writes and folds share the progress lock.
- Stop the writer before backup or restore. Keep progress and both private journal files together (0600).
  Reset only progress to replay the current generation. If the snapshot was deleted, restored from an older
  backup or replaced by an old binary, a mismatched log cannot override it. With surviving evidence of
  coverage the writer reports the mismatch, preserves the log as `.log.unmatched-<id>` and can rebuild
  missing entries from progress. If a reservation could be ahead, recovery stops with the original log intact.
  See [Journal recovery](#journal-recovery). Losing a nonempty log can hide a newer revision or a longer protected prefix,
  including an insert whose reply was lost. Restore it before replay. Content hashes still distinguish rows.
- **Downgrade** after a clean stop with an empty log loses nothing. After a crash, older binaries ignore the log
  and can reuse stale generations or create extra revisions. With the writer stopped, use the newer checkout
  to run `bun src/ship/main.ts --fold-generations <statePath>` for each daemon and backfill state.
  Require success and an empty or absent log before starting old code. This command takes the lock offline.
- Between full checks the shipper trusts a growing file when it is still the same file, is not shorter, and the last 64 KiB
  it read are unchanged. A rewrite further up that keeps all three goes unnoticed until the next check, whatever its length.
  Until then readers see the old text beside new lines under the old generation, and new lines keep the old attribution
  (`harness`) even if the first line changed. A check reads the whole file, so it is due every ten minutes up to 8 MiB,
  and for a larger file every ten minutes per 8 MiB, at most a day (or at the next start of the shipper). It replays the
  corrected file under a new generation, so readers of the archive can see both versions. A rewrite that is undone, or whose
  file is replaced, cut short or deleted before that check, never reaches the archive. Appending is not affected.
- A journal ahead of a surviving checkpoint on the same generation (a failed insert, or a stop between the
  journal write and the checkpoint) resumes from the acknowledged checkpoint once both prefixes verify; only the
  unacknowledged suffix re-ships. Before R8 this replayed the whole file from offset 0, so every network blip on
  a Mac re-inserted its active sessions: 2.5M of 11.4M `session_events` rows (22%) on 2026-11-19, kept apart by
  the 1 GiB background-merge cap. Missing checkpoints, other generations and compressed files still replay.
- A request that never left the Mac (DNS `ENOTFOUND`/`EAI_AGAIN`, or `ECONNREFUSED`) is retried after 1, 3 and
  10 s, so a blip of up to about 14 s costs nothing. ClickHouse never saw the request, so the retry is safe for
  any statement. A reset or timeout may come after the server read the request, so it is not retried. If the
  store is still unreachable, the ship pass stops at that file: the other files' journals do not run ahead, and
  the next pass resumes as above. The M4 resolves the hub only through Tailscale's MagicDNS resolver; its router
  has no answer for `*.ts.net`, so a stopped or paused Tailscale shows up as `ENOTFOUND` (R9).
- Version 3 checkpoints hash the entire acknowledged prefix using streaming 64 KiB buffers. For up to 64
  recently active plain files, the daemon can extend its running hash after checking identity, size and
  the last 64 KiB of the prefix. The checkpoint records that a full check is due even if the file goes
  quiet. Restart, eviction, retry, replay and backfill require full verification before resuming.
  After a rollback, a pending check on a quiet file runs only when the newer shipper runs again.
  The verified prefix hash is reused to extend batches from their exact source buffers before insertion;
  checkpoint hashes never come from a post-acknowledgement path read. A rewrite additionally hashes the current
  file to derive its revision. The 5 MB/s setting caps shipped
  bytes; verification reads are additional local disk I/O. Unchanged files skip reads until a check is due.
- Before reserving a plain batch in the journal, the shipper compares the opened file and the
  current path with the file checked at the start of the pass. A replacement, shrink or premature
  EOF fails the file for retry. Positive short reads continue at the next byte. An unfinished
  last line waits for LF. Daily aggregation counts premature EOF as a failed file.
  After prefix verification, ordinary appends cost one extra stat per batch. If a write
  overlaps a read, growth alone cannot distinguish an append from a longer rewrite. In that
  case the shipper verifies the bytes through the batch and checks the reserved fingerprint
  even when a retry crosses the end of the reservation. Only a longer reservation needs
  additional reads beyond the batch.
  Matching bytes can ship immediately. A mismatch leaves the batch unreserved and unsent.
- v1/v2 state upgrades atomically to v3 by discarding incompatible checkpoints and replaying files once.
  A durable replay list keeps previously tracked files eligible even under the daemon's 24-hour cutoff and
  across startup or insert failures. Old content-based generations remain archived; counts and token sums
  across that upgrade can include both histories even with `FINAL`, and do not represent unique source lines.
- Stop all shippers before `bun run schema:apply`: copy/atomic exchange retains `session_events_pre_content_hash`
  and any earlier `session_events_legacy`. Missing generation/message IDs become `legacy`/empty. Historical bytes
  are unavailable: missing hashes use `legacy:` plus SHA-256 of the stored column tuple except `ingested_at` and `harness`.
  The copy retains physical stored-content variants and applies the old FINAL harness winner to each old key.
  This separate namespace preserves stored variants; replays can add rows. Already replaced history is unrecoverable.
  Before copying, schema apply queries active session-table bytes and free ClickHouse disk space, refusing
  free space below twice the active bytes. Budget roughly 2–3x storage plus merge headroom.
  Reapplying after success is safe. An existing scratch/archive table blocks a new migration; after a crash,
  keep `session_events_hash_next` and inspect whether EXCHANGE completed before any manual recovery.
  Retain both archives until counts, stored-content variants and late harness winners are verified and an
  external backup is confirmed. They have no TTL and schema apply never drops them: that is
  [the owner's decision](../LEAD.md#data-nobody-touches).
  Startup checks the full key and column types and refuses incompatible tables.
- A file failure is isolated until the end of the pass; acknowledged progress for other files is saved before
  the pass reports failure. All progress after intermediate saves is included in the final checkpoint.
- The checkpoint advances only after ClickHouse confirms the insert. Each chunk carries a token derived from its range and
  its row content, which ClickHouse ignores, for the same reason as [the drain's](#drain-guarantees).
- Every retry and replay (for example after a lost checkpoint) therefore inserts duplicate rows that only a
  background merge collapses. Read `session_events` with `FINAL` for archive counts; use the context view for attributed, credited sums.
- `raw` is the source line, including LF and any CR, with high-confidence secrets replaced by `[redacted]`
  (#81, `src/ship/archive-redact.ts`). In valid JSON only string values are rewritten. Keys, numbers, framing and every
  other byte are kept, so a valid line stays valid and the MATERIALIZED facts (token totals, rate limits) are
  unchanged. What is replaced:
  - values of sensitive keys (`password`, `secret`, `api_key`, `access_token`, `authorization`, `cookie`, …);
  - inside any string: PEM private keys, `Authorization:` values (Bearer, Basic, Token, Digest), standalone
    `Bearer` tokens, known key prefixes
    (`sk-ant-`, `sk-`, `ghp_`, `github_pat_`, `xox?-`, `AKIA`, `AIza`, `ya29.`, `glpat-`, JWTs), URL passwords,
    and `…password/secret/api_key/…_token = value` assignments.
  
  For torn records and other non-JSON text, the shipper sets the line ending aside and applies the text
  rules first, before masking a field can remove the start of a larger match. It then finds quoted
  sensitive names up to 128 UTF-16 code units long followed by a colon and a quoted value, regardless of
  earlier quotes. It masks the value up to the next unescaped quote or the end of the text. It then checks
  the entire text for secret patterns, including private key blocks split across quoted pieces. These two
  steps repeat until the text stops changing. If it still changes on pass four or the scan fails unexpectedly,
  the whole line is masked. The original line ending is restored. Invalid UTF-8 and lines with nothing to
  hide keep their original bytes.

  The shipper recognizes `\uXXXX` escapes in keys on the line itself. It does not recursively decode keys in
  JSON embedded inside a string. A bare quote ends a torn value. A number, array or object under a sensitive
  key is not masked as a unit.

  In a JSON list, the shipper masks private keys across strings or across the same top-level text field
  in successive records, keeping prose around a complete key within one value. If the end marker is missing,
  it hides all later strings or later values of that field in the list. It can miss key material across
  separate or nested lists, inside a record among plain strings, one level deeper in a record, or in a
  replacement diff stored as one string.

  Other limits include unlabeled secrets in prose and a
  standalone `Basic` value without an `Authorization:` label. The `PWD` key names a path.
  Blank lines are skipped; an unterminated trailing line waits for LF.
  `content_hash`, `line_bytes`, offsets and the replacement key are over the **source** bytes, so replay and dedup are
  unchanged. For Claude and Codex, every parsed column depends on the source line alone: absent text is empty,
  absent/invalid time is Unix epoch, and token columns retain each line's reported usage. The others also use the path
  and session or workspace metadata for session, cwd, project and [Kiro](kiro.md)'s model, and an
  [Antigravity](antigravity.md) line without a time takes the last one before it. Parsed columns use UTF-8 decoding.
  Rows archived before #81 keep their unredacted text (historical redaction is a separate decision).
- `v_session_events_context` derives inherited session/cwd/project/model/time and usage credit at query time,
  exposing `(session_id, ordinal)` (ordinal is unique within the session across archive identities).
  Attribution windows stay within `(machine, path, generation)` and order by byte offset/content hash.
  Multiple content variants at one offset sort by hash; the view does not reconstruct an original revision's
  sequence. Derived values/ordinals can change as archive variants arrive. Historical migrated parsed values
  remain historical receipts; they are not reparsed or claimed to have the new line-local semantics.
  This view credits tokens once per API response: Claude repeats `message.usage` on every content-block line of a
  message (credited on the first line per `message.id`); Codex `token_count.last_token_usage` is credited unless the
  running total is unchanged, and `token_usage_record` lines (same numbers) are not credited.
  `input_tokens` means uncached input for both harnesses (Codex `input_tokens - cached_input_tokens`).
- By default, the daemon skips uncheckpointed files last modified more than 24 hours before it started.
  To include older files, run `--backfill --since <date>` with a date early enough to cover them (`--rate-mb` defaults to 5 MB/s).
- One process per state file: the shipper holds `<statePath>.lock` from before it reads the state until it ends. A
  second one on the same file changes nothing, names the file and exits 1. Give a backfill its own
  `TOKENLAYER_SHIP_STATE`, or it is refused beside the daemon; started while the daemon is down, it keeps the daemon
  out until it ends. launchd starts a refused daemon again (`KeepAlive`, at most every 30 s), and the kernel frees a
  killed holder's lock. A state file that is a link is refused too: a save would put a plain file in the link's place,
  and the two names would have two locks. `setup.sh backfill` (`backfill-state.json`) and the Jev drain (`jev-state.json`) do the same.
- Heartbeat: after each pass the daemon writes one row to `tokenlayer.ship_heartbeat` (schema/012): machine, pass
  time, `ok`/`error`, an error class (`store_unreachable`, `file_errors` or `other`), files, lines, bytes and duration.
  A pass that ships no lines while failed inserts wait for retry reports `file_errors`. An otherwise successful
  pass stays `ok` if it ships other lines, retries successfully or waits only on local file failures.
  A single file whose inserts always fail can still trigger the alarm on a quiet Mac.
  No paths, messages or content. It writes at most once a minute while the class stays the same, and at once when it
  changes; a write that fails is logged once by class and retried next pass, with no unsent retries, so a down store
  never stalls the loop. Rows expire after 30 days. A `--backfill` never beats. The live rows
  `ship_heartbeat_age_s_m1` / `_m4` read it for silence, and `ship_heartbeat_failing_m1` / `_m4` for 15 min with no ok
  pass (docs/ratchet.md).
- Not shipped yet: T3 Code's own thread store (SQLite, see the PR-b body) and the stray Codex rollout at `~/.t3/*.jsonl`.

Agents default to `v_session_events_meta` (an explicit metadata allowlist) and `v_requests`
(request metadata without failure bodies/codes, headers, endpoint, IP or user agent). These views
are query conveniences, not access controls. Raw text needs an explicit query on the base table.

### Journal recovery

If the log does not match the snapshot, stop the shipper and any backfill. Keep a private backup
of progress, the snapshot and the log together. Restore the matching snapshot if possible.
If it is gone, choose one of these recovery paths. **Both can lose rewrite protection.** An old
release ignores the log. If a file changed after an insert whose reply was lost, its replacement
can reuse the old generation and mix rows from different revisions.

1. Check [free space on the M1](deploy-d1.md) first. This command skips the backfill runner's
   disk checks. Without `--since` it can import every uncheckpointed file at the default 5 MiB/s.
   On macOS, `stat -f %B "<statePath>.generations.log"` prints only the original log's creation
   time in Unix seconds. Use that as a conservative bound on its first write (the log can be
   truncated and reused). If the log was copied, use the original time or an earlier known date.
   For daemon state, set the cutoff one day earlier. It filters uncheckpointed files by modification time, not event date.
   For backfill state, replace the calculated `since` below with the original backfill's `--since` date.
   If it had none, leave `--since` and its value out. For `setup.sh backfill --days N`, use the UTC
   date of the original run minus N days.

   From the previous release that writes v3 snapshots without a log, use the same machine, roots and store:

   ```sh
   state="<statePath>"
   created=$(stat -f %B "$state.generations.log") &&
     since=$(date -u -r "$created" -v-1d '+%Y-%m-%dT%H:%M:%SZ') &&
     TOKENLAYER_SHIP_STATE="$state" bun src/ship/main.ts --backfill --since "$since"
   ```

   Leave the log in place. If the pass succeeds but still fails
   to cover a reservation, the newer release will refuse the fold again.
2. If you accept the risk, rename `<statePath>.generations.log` to a unique unused name
   beside it, keeping it private. Never delete it. The writer can now use only the surviving
   snapshot and progress to detect rewrites.

Retry `bun src/ship/main.ts --fold-generations <statePath>` from the newer checkout.
If step 2 leaves neither progress nor snapshot and the fold reports `no progress or journal for ...`,
verify the path and resume shipping to rebuild progress from eligible files.
Otherwise, resume shipping or [retry rollback](pinned-installs.md) only after the fold succeeds.

## Example queries

Burn per account per day:

```sql
SELECT credential, toDate(ts) AS day,
       sum(input_tokens) AS input, sum(output_tokens) AS output,
       sum(cache_read_tokens) AS cache_read, sum(cache_creation_tokens) AS cache_write,
       countIf(failed) AS failures
FROM tokenlayer.proxy_usage FINAL
WHERE ts >= now() - INTERVAL 7 DAY
GROUP BY credential, day
ORDER BY day DESC, credential
```

Cache read/write ratio per session (is session affinity keeping the cache warm?):

```sql
SELECT session_id, any(credential) AS first_credential, uniqExact(credential) AS credentials_used,
       sum(cache_read_tokens) AS cache_read, sum(cache_creation_tokens) AS cache_write,
       round(cache_read / greatest(cache_write, 1), 2) AS read_per_write
FROM tokenlayer.proxy_usage FINAL
WHERE session_id != '' AND ts >= now() - INTERVAL 1 DAY
GROUP BY session_id
ORDER BY cache_write DESC
LIMIT 50
```

**Memory cap.** The `tokenlayer` login (the dashboard, the ratchet rows and every ad-hoc reader) runs under the
`reader` profile in `config/clickhouse.xml.template`:
- The shared M1 Pro has 32 GiB of RAM. ClickHouse caps tracked memory at the smaller of 8 GiB and 25% of RAM
  and allows up to 12 concurrent queries.
  Mark and uncompressed caches are limited to 256 and 64 MiB. RSS may exceed tracked memory.
  At the next server start, `MALLOC_CONF` applies. `retain:true` lets jemalloc reuse mappings because macOS can hold
  pages after a partial unmap; `oversize_threshold:8388608` keeps blocks of 8 MiB and more in an arena of their own,
  where small ones cannot split them. `SYSTEM RELOAD CONFIG` does not apply either setting.
- The shared reader gets 5 GiB across at most 8 queries, with two processing threads per query.
- Each reader query is capped at 2 GiB (`max_memory_usage`). A caller may lower the cap, but may not raise it or set 0
  (ClickHouse refuses with code 452).
- GROUP BY and ORDER BY can spill to disk at 512 MiB, with at most 8 GiB of temporary disk per query. A caller may lower
  these byte limits but cannot raise or disable them. ClickHouse 26.10 also waits for a ratio threshold before
  spilling a sort. The default ratio of 0.5 would require 2.5 GiB on an idle reader, above the 2 GiB query cap.
  Both the reader and the rollup set `max_bytes_ratio_before_external_sort=0` so the byte threshold applies alone.

Ship and drain write as `tokenlayer_writer`, which has no profile-level query cap.
The daily rollup SELECT (including dry runs) sets its own 2 GiB, two-thread, 512 MiB spill and 8 GiB temporary disk limits.
Spilling cannot guarantee that joins, windows or aggregate states fit. A read that exceeds the memory budget
fails with code 241. A failed rollup SELECT leaves the previous rows in place for the next 15-minute run.
An ordinary scheduled run stays far below these limits, because it reads
[only the files that changed](#what-a-scheduled-rollup-reads); its once-a-day full computation runs one machine at a time.
If that one fails, the changed files still give the rows; if reading those fails, the run does the full computation.
The server limits cover both logins. The writer has its own password in
`~/.config/tokenlayer/clickhouse-writer.env` (mode 600, loaded last by their plists), so the reader's password cannot
lift the cap. Its hash is rendered into `clickhouse.xml`; `scripts/deploy/setup.sh config` applies a template or
password change on the M1 by `SYSTEM RELOAD CONFIG`, without restarting ClickHouse, and keeps the old file in
`~/.config/tokenlayer/backups/`. Before the cap, one unbounded read of the context view reached the M1 server's former
28.8 GiB limit (90% of 32 GiB).
Under the previous 8 GiB cap the same read failed in about 2 s with `MEMORY_LIMIT_EXCEEDED`. The reader profile also sets
`optimize_read_in_window_order=1`, so the context view's per-file windows read in table order instead of sorting
the whole table.

The context view and `v_provider_usage_compare` keep `raw` out of every window and every `FINAL` read. Before
2026-11-19 (R5) the planner moved the token_count JSON extraction above the window sort, so even a 1-day credited sum
sorted all 51 GiB of `raw` and failed the cap. Historical M1 readings (11.1M rows, previous 8 GiB reader profile at default threads):

| Read | Peak | Time |
|---|---|---|
| credited tokens by harness, 1 day or 7 days | 1.9 GiB | 8 s |
| the 30-day activity query below | 2.2 GiB | 8 s |
| `v_provider_usage_compare`, 7 days or all days | 4.4 GiB | 55–62 s |
| the 30-day `v_sessions_daily` query below | 4.8 GiB | 5 s |

A full `SELECT *` from the context view still sorts every row by session for `ordinal`.

### Facts from `raw` are columns (R7)

No view reads `raw`. The facts they need are `MATERIALIZED` columns of `session_events`, extracted once at insert
(schema/004): `raw_has_created_at` and `raw_has_message` (the compare's per-file provider hints), `token_total`
(the context view's token_count credit) and `codex_{primary,secondary}_{pct,minutes}` (Codex rate limits). Before
R7 the compare decompressed all of `raw` once per read for the hints, which was most of its time. Live on the M1
(2026-11-19, reader, 7 days): 4.9 GiB / 59 s before R7, 4.8 GiB / 49 s with the columns but old parts not yet
backfilled, and 2.8–3.7 GiB / 7.5 s on a copy where every row carries the columns.

`bun run schema:apply` adds the columns with `ADD COLUMN IF NOT EXISTS`, which is metadata only: no mutation, and
existing parts are untouched. Parts written before that compute the columns from `raw` on read, so the views are
correct at once and only the speed waits for the backfill. Merges and the 30-day TTL rewrite old parts over time.
To backfill now, in an announced window, first list the partitions. Each is one UTC day, such as `20261201` (a table
not yet [converted](#session-text-retention) has months, such as `202611`):

```sql
SELECT DISTINCT partition FROM system.parts
WHERE database = 'tokenlayer' AND table = 'session_events' AND active ORDER BY partition
```

Then put one returned value in every clause (one mutation; it hard-links `raw` and writes only the new columns):

```sql
ALTER TABLE tokenlayer.session_events
    MATERIALIZE COLUMN raw_has_created_at IN PARTITION 20261201, MATERIALIZE COLUMN raw_has_message IN PARTITION 20261201,
    MATERIALIZE COLUMN token_total IN PARTITION 20261201,
    MATERIALIZE COLUMN codex_primary_pct IN PARTITION 20261201, MATERIALIZE COLUMN codex_primary_minutes IN PARTITION 20261201,
    MATERIALIZE COLUMN codex_secondary_pct IN PARTITION 20261201, MATERIALIZE COLUMN codex_secondary_minutes IN PARTITION 20261201
```

One clause without its `IN PARTITION` covers the whole table. Run one partition at a time and wait for
`system.mutations` to show `is_done` before the next.

Activity per machine / harness / project: the context view reads the archive with `FINAL` and derives attribution/usage credit.
Rewound/abandoned branches with different content remain distinct. Legacy migration or lineage loss can increase sums.
This query previously peaked at 2.2 GiB and may now spill or fail:

```sql
SELECT machine, harness, project, toDate(ts) AS day,
       uniqExact(session_id) AS sessions, count() AS events,
       sum(output_tokens) AS output_tokens
FROM tokenlayer.v_session_events_context
WHERE ts >= now() - INTERVAL 30 DAY
GROUP BY machine, harness, project, day
ORDER BY day DESC, events DESC
```

## Sessions per day by repo and model

```sql
SELECT day, repo, model, sum(sessions) AS sessions FROM tokenlayer.v_sessions_daily WHERE day >= today()-30 GROUP BY day, repo, model ORDER BY day DESC, sessions DESC
```

`v_sessions_daily(day, repo, model, harness, machine, sessions)` reads the context view over `session_events FINAL`.
Days are UTC activity days. `repo` is the inherited normalized `project` from `projectFromCwd` (including T3 and
repo-local worktrees). Models are attributed per event, inheriting the latest nonempty model in that source file;
a session with no model at all that day counts under `(none)`, and epoch timestamps are excluded. A session active under several models counts once
per model per day, so summing across models is not a unique-session total. Codex child native IDs count separately
from parents (F-1); parent aliases never collapse them. The query sums the per-harness/per-machine groups.

From M4, after [D1 setup](deploy-d1.md), run the following from the checkout. Credentials stay in memory and are
read from the mode-600 env files, never in shell arguments, URLs or output:

```sh
bun -e 'import {loadEnvFiles} from "./src/lib/env"; import {ClickHouse} from "./src/lib/clickhouse"; import {installErrorHandlers,writeOut} from "./src/lib/egress"; installErrorHandlers(); const ch=ClickHouse.fromEnv(loadEnvFiles(["~/.config/tokenlayer/ship.env","~/.config/tokenlayer/clickhouse.env"])); writeOut(await ch.exec("SELECT day, repo, model, sum(sessions) AS sessions FROM tokenlayer.v_sessions_daily WHERE day >= today()-30 GROUP BY day, repo, model ORDER BY day DESC, sessions DESC"));'
```

For deployment verification include `machine,harness` in SELECT/GROUP BY to confirm both feeds. This view is a
content-free query convenience, not an access-control boundary. The first import covers Claude and Codex files only
(compressed Codex included): see [the first install](deploy-d1.md#ordered-installation) before claiming all 90 days are present.

## Session text retention

`bun run schema:apply` expands `{{SESSION_RETENTION_DAYS}}` in migration 011 from
`src/lib/session-retention.ts` (30 days). It preserves `harness = 'antigravity'`
and all UTC January 1970 timestamps until undated rows are resolved. Both session and proxy tables
cap background merge size at 1 GiB.

**Daily partitions, whole-part drops (R12).** `session_events` has one partition per UTC day
(`toYYYYMMDD(ts)`) and `ttl_only_drop_parts = 1`. A day's parts go once their last row is 30 days
old, so a row lives 30 to 31 days, and the TTL never rewrites a part to trim an hour of rows.
Because the TTL has a `WHERE`, that drop still reads the part and writes back its Antigravity and
January 1970 rows; a day without them leaves nothing. The drop has no size cap, unlike a row-delete
TTL merge, which never touches a part over the 1 GiB cap. Ship inserts set
`max_partitions_per_insert_block = 0`, because an Antigravity replay can span more than 100 days.

A table created before R12 is monthly. On monthly partitions, TTL merges rewrite a part up to
hourly to remove one hour's rows. They never delete rows in a part over 1 GiB, and parts written
before migration 011 carry no TTL information until they merge. Move it with
`bun run schema:repartition` in an announced window (`--dry-run` first, which sends SELECTs only and
reports under `deletion` the rows the run keeps, the expired rows it deletes for good, the bytes that
frees as an estimate (`freedBytes`), and the bytes certain to go, in parts that keep no row
(`certainFreedBytes`);
`--floor-gib`, default 30; `--max-parts` to stop early; `--disk-multiplier`, default 3). A flag that is
not a plain number refuses before connecting. The real run deletes those rows and the old table, so show the dry run's
`deletion` to the owner first: it is [their decision](../LEAD.md#data-nobody-touches). It does the following:
1. Refuses, changing nothing, unless both Macs' running shippers load a client that sets
   `max_partitions_per_insert_block = 0` (it reads launchd on this Mac and, over ssh, on the M4
   (`TOKENLAYER_M4_HOST`, default `macbook-pro`); an older shipper would retry a batch spanning
   over 100 days for ever), and free disk (`df`, which is `free_space + keep_free_space`) covers
   the floor plus a 2 GiB kill margin plus the most demanding part: 1.1 times the rows it keeps
   (their copies stay until the part drops) plus 3 times its largest kept day. Expired rows are never
   copied, so they need no disk. A day's size is an estimate: its kept rows' share of the part by
   source-line bytes or by rows, whichever is larger. Neither is a share of compressed bytes, so kept
   rows that compress worse than the expired ones take more disk than asked for. If the watchdog in
   step 2 sees free disk run low during the insert, it kills the copy and the part stays; rerun with
   more free disk. The dry run's `worstNeedBytes` is a whole-part estimate: the same sum with every
   part that keeps a row counted in full, in one day. It is not a limit, because the two multipliers
   are measured and a copy can exceed them. If merges keep replacing parts while they are sized, it
   stops and asks for a rerun. It also refuses while `system.detached_parts` lists anything for the
   monthly table, here, before step 2 and before the last drop in step 3: the copy does not read
   detached parts, and dropping the table deletes them. Attach the ones to keep, then rerun. It then exchanges in an empty daily table built from
   `schema/004` and migration 011, and keeps the old one as `session_events_monthly`, with merges
   stopped. Shippers keep writing to the daily table. During the copy the daily table fsyncs inserted
   and merged parts and keeps outdated parts 10 s (`old_parts_lifetime`); step 3 resets both.
2. For each archive part, the one that needs the least disk first (so fully expired parts free theirs
   before any copy): it skips days whose kept keys the live table already holds at the same or a
   newer version (a rerun after a kill), and waits until free disk covers step 1's test for the days left (a resumed run is held to it too). Then one UTC day at a time:
   it waits until free disk minus 3 times the day clears the floor plus the margin, then inserts
   the day's kept rows under a `query_id` starting `r12-`, every version as it is. A watchdog
   reads free disk every second and `KILL QUERY`s the copy once it falls under the floor plus
   2 GiB (merges already running finish after a kill), or after 3 failed reads in a row; it
   re-issues the KILL until the query is gone, and stops the run with an error if that is not
   confirmed within 60 s. Disk, KILL and process requests each have a cancellable 5 s deadline;
   a timed-out disk request counts as a failed read, and Ctrl-C interrupts a pending read.
   Confirmation requests also fit within the remaining 60 s budget. The copy itself has no
   control-request deadline, and turns off the idle timeout of Bun's fetch, which would cut off a
   day that copies for more than 5 to 6 minutes. The run then stops `partial` and the archive part stays. Once every day is in and every kept key checks out, it drops that archive part.
   Duplicate versions collapse as each day's parts merge.
3. Holds the archive while any relevant session INSERT is active, including writers admitted
   during preflight and on resumed runs. Once none remain, refreshes the part list and drops
   the archive only if it is still empty; late committed parts are copied on resume. Then it resets
   the daily table's window settings; if it dies before that, a rerun does it and reports `already-daily`.

If the copy's own request fails (a lost connection), the server may still be running the insert, so
the run kills it and confirms that, as the watchdog does, before it stops with the error.

Ctrl-C (or SIGTERM) kills the running copy on the server before the command exits; a second Ctrl-C
exits at once. A run refuses to start while any `r12-` query still runs (a killed client's copy):
wait for it or `KILL QUERY WHERE startsWith(query_id, 'r12-') SYNC`. `SYSTEM STOP MERGES` on the
archive does not survive a ClickHouse restart, so rerun promptly after one. The key check leaves out
rows due to expire within the hour: they are copied but not verified, because the daily table may
already have dropped them. A part that has rows but shows none when it is scanned for the copy
therefore stops the run, with nothing dropped. To back out mid-window,
Ctrl-C the command and confirm `SELECT query_id FROM system.processes WHERE startsWith(query_id, 'r12-')`
is empty, then run the statements in `BACK_OUT_SQL` (`src/lib/session-repartition.ts`): exchange
the tables back, rename the daily table to `session_events_daily_backed_out`, `SYSTEM START MERGES`
on the restored table, and reset the daily table's window settings. The backed-out table is the
only copy of the days already copied and of the rows shipped during the window. Before the first day,
run `SESSION_INSERTS_SQL` until it returns nothing once: an insert that started before the exchange
still writes to the backed-out table, and its rows would be lost if they landed between a day's check
and its drop. Then copy it back day by day with `copyBackSQL(day)` (insert, a check that must read 0, then drop that day), each day
only while `df` free is at least the floor + 2 GiB + 3 times the day's bytes (`COPY_BACK_DAYS_SQL`),
then drop the empty table. Never drop it before that. Exchanging back deletes nothing and can be done at once;
dropping the days and the table is [the owner's decision](../LEAD.md#data-nobody-touches). If `schema:folders` refused during the window, run it again now
([why](#which-folder-a-session-worked-in-session_folder_days)).

Rerunning resumes from what the database shows. Until a part is copied, views show only the days
of it already copied. Before R12, this retention was applied in two separate steps:

1. Apply the schema with `bun run schema:apply`. Migration 011 is metadata only:
   `materialize_ttl_after_modify = 0` prevents a rewrite, and the runner skips statements
   whose TTL and settings already match live metadata. New parts follow the TTL;
   existing parts acquire TTL information only as they merge or are materialized.
2. Announce a separate materialization step. Before each partition, check its active
   `sum(bytes_on_disk)` in `system.parts` and the free space on its disk in `system.disks`.
   Proceed only when **free space minus 25 GiB exceeds the partition's bytes**.
   Run `ALTER TABLE tokenlayer.session_events MATERIALIZE TTL IN PARTITION <p>`
   for one partition at a time, wait for its mutation to finish, and monitor free space.
   Recheck the space condition before the next partition. The 1 GiB merge cap does
   not limit these mutations.

When a file is replayed after a rewrite or rotation (including recovery of that replay),
ship skips rows outside the same retention window. It still parses and checkpoints all source
bytes, including batches where every row is expired. `ShipResult.lines` counts acknowledged
source lines, including skipped lines, so line limits also bound expired-only replays.
Fresh imports retain their existing behavior and rely on the database TTL for expiration.

## Which folder a session worked in (`session_folder_days`)

The dashboard's "spend by folder" needs the folder each session was in at the time of each request. Few sessions ever change
folder, so `schema/016` keeps one small row per UTC day, session and folder, with that day's first and last time, filled by a
materialized view on every insert into `session_events`. A session with one folder there takes it directly. A session with more is
read from `session_events`, once, for the moments it moved.

- **It can know too many folders, never too few.** The view sees each insert and no replacement, so a replaced row leaves its
  old folder behind. That sends the session to the exact read: more time, the same answer.
- **First fill.** `bun run schema:folders` (part of `schema:apply` and of the installer) creates the table and view, waits for
  inserts that began before the view, then reads the last 35 days of `session_events` once and marks the table as filled for
  that view. Running it again reads nothing and says "already filled". Until the table is filled, it refuses while a
  [repartition](#session-text-retention) is unfinished (`session_events_monthly` or `session_events_daily_next` exists): finish
  it or back it out, then run it.
- **Not filled, or the view is gone:** the page reads `session_events` for every session, as it did before. Slower, the same
  answer. **No table at all:** the section says its source is unavailable and shows no number.
- **Switch it off** (for example if the view ever stopped an insert): `DROP VIEW tokenlayer.mv_session_folder_days`. The page goes
  back to the full read by itself. `bun run schema:folders` switches it on again and fills what was missed.
- **Never `DETACH` the view.** Attached again it still counts as filled, although it missed every insert in between. Drop it, then
  run `bun run schema:folders`.
- **Doubt about its content:** switch it off and on again; the fill adds whatever is missing.
- **Do not change `project` in place** (`ALTER TABLE … UPDATE`) or attach parts that never passed through an insert: the view does
  not see either. Switch it off and on again afterwards.

## Durable daily usage (`usage_daily`)

`schema/015_usage_daily.sql` defines `tokenlayer.usage_daily` (`ReplacingMergeTree(updated_at)`, monthly partitions, **no TTL**) and `tokenlayer.usage_daily_runs` (run provenance, no TTL). Each row aggregates one `(day, machine, harness, client, project, model)` bucket where `day` is the Israel calendar date (`Asia/Jerusalem`), `harness` matches `session_events` except for three relabels that say who ran where the shipper said where (Codex files whose first nonempty `session_meta.payload.originator` is `T3 Code`: `t3` → `codex` with client `t3-code`, even without a model; native T3 Antigravity transcripts: `t3` → `antigravity`; Agent SDK files, entrypoint `sdk-ts`: `t3` → `claude`), so per-day/machine/harness totals match `session_events` only after mapping those back, `client` identifies the calling client (`claude-code`, `claude-code-scripted`, `claude-cloud`, `codex-cli`, `codex-scripted`, `codex-desktop`, `t3-code`, `t3-stamped`, `agent-sdk`, `agy`, `kiro`, or `other` — never guessed when missing/unknown; a client names the launching app only when that app stamps its own name, so entrypoint `sdk-ts` is `agent-sdk` with harness `claude`: Claude ran headless through the Agent SDK and what launched it is not recorded; a Claude file stamped `t3-code` is `t3-stamped`. Rows written before that split folded both into `t3-code`, so a Claude `t3-code` row proves no launcher, and Spend shows it as "T3 or Agent SDK"; Codex `T3 Code` and native T3 Antigravity `t3-code` rows still prove T3), `project` uses the shipper's [repo rule](repo-attribution.md) with a worktree folder named after its repo (`X.wt`, `X-wt`, `X-slotN`) folded into `X` (`foldWorktree` / `foldWorktreeSQL` in `src/usage-daily/project.ts`, one pattern for the rollup's SQL and the backfill's TS; rows written before the fold keep their old label until the rollup's seven-day window or a `--replace` rewrites them, and the Spend read folds them), `sessions` is distinct sessions in that bucket, `messages` is credited usage turns, and the five token columns track uncached input, output, cache read, cache write (`cache_creation_tokens`), and reasoning tokens. Reasoning is a part of output, not in addition to it (Codex `total_tokens = input + output` with `reasoning_output_tokens` inside output; Claude's `thinking_tokens` are billed as output), so a token total is input + output + cache read + cache write; adding `reasoning_tokens` counts it twice. Read `usage_daily` with `FINAL` and filter `messages > 0 OR sessions > 0` when listing dimensions (tombstones are all-zero rows).

- **Periodic rollup (`bin/tokenlayer rollup-daily`)**: instead of an insert-time materialized view (which fires before `ReplacingMergeTree` merges, cannot collapse multi-generation replays, and cannot carry forward cross-block `model`/`cwd`/`session_id` or `message_id`/`token_count` dedupe), `com.tokenlayer.usage-daily` runs on M1 every 15 minutes (`--days 7`) to bring the last 7 Israel days up to date with `session_events` ([what it reads](#what-a-scheduled-rollup-reads)). Lines are deduplicated across parts and generations by `(machine, path, byte_offset, content_hash)` with file-level latest `harness` and full-file `client` extraction (`entrypoint` for `claude`, `session_meta.payload.originator` across harnesses). Unchanged rows are skipped; vanished keys in the refreshed window are superseded with zeroed rows (Codex sessions started by T3 move to `codex / t3-code`, native T3 Antigravity transcripts now roll up as `antigravity / t3-code`, Agent SDK files that name no app (`sdk-ts`) as `claude / agent-sdk`, and Claude files T3 stamped (`t3-code`) as client `t3-stamped`; besides the pair-wide check, each of those labels is checked on its own, so one label's growth never covers another's loss; a stored legacy `t3 / t3-code` row of the same machine, day, project and model moves to the new label only when the rollup wrote it, its day is inside `session_events` retention, and no counter of the pair, or of its native part, would drop. Otherwise that pair is left exactly as stored, its native twin is not published so nothing counts twice, and it is listed under `held groups`, while every other key on the day is still published; see `src/usage-daily/plan.ts`); per-run nonces keep A→B→A transitions from being dropped by ClickHouse's dedup window; reruns with no changes insert nothing.
  - A Codex file keeps its T3 attribution after retention removes its first line. The shipper only marks a Codex file as `t3` after reading the `T3 Code` originator. The rollup recognizes that harness together with a surviving `event_msg`, `turn_context`, `response_item` or `session_meta` from the same machine and path. Claude transcripts still use their entrypoint.
  - **When a session's folder changes**, the planner first accounts for known moves out of `Gits`. Within one machine, day and model, it treats one project's loss and a unique equal gain in all five counters as a move under the same label or from generic T3 to its new label. Equal changes can coincide by chance. For `(other)` or `Gits`, a single possible destination may also have fresh use if it covers every lost counter. This move rule takes precedence over keeping vanished rows because the planner cannot distinguish a move from 300 tokens of missing history alongside 400 fresh tokens in `(other)` or `Gits` alone, so it counts 400 instead of 700. The destination must be able to publish. A rollup cannot move a backfilled row, but can refresh its existing key.
  - **An uncertain project move can still count twice.** The planner subtracts usage relabelled in the original project before matching each lost counter to a gain elsewhere. If several projects lose usage, the gains are ambiguous or a counter comes up short, the planner keeps the losing T3 project and publishes independent growth elsewhere. In `held groups`, “300 tokens kept, some may be counted twice” means the planner retained 300 tokens in the original project and some may also appear in another project.
  - **Initial seed & TTL edge (`--all`)**: run `bin/tokenlayer rollup-daily --all` once after applying schema 015 to seed the live retention window, and avoid rerunning `--all` casually. Because `session_events` uses `ttl_only_drop_parts`, a day's partition with several unmerged parts can drop its earliest expired part while `min_utc_day` still points at that partition; `--all` (or `--days >= 30`) during that brief window would see a partial oldest day.
  - **Extended shipper outage (>7 days)**: because the periodic job recomputes `--days 7`, if a shipper is down for more than 7 days its late-arriving rows older than 7 days will not be rolled up automatically. Run a manual `bin/tokenlayer rollup-daily --days <N>` (or `--all` while still within the 30-day TTL, or `backfill-daily --apply --replace` once past TTL, since plain `--apply` skips days the rollup already partly wrote) to catch up. Dashboard reads of `usage_daily` must use `FINAL` (or `argMax`): `--replace` hides old rows with newer all-zero rows, which a plain `sum()` still counts until ClickHouse merges.
- **Historical backfill (`bin/tokenlayer backfill-daily`)**: run per Mac (`--dry-run` first, then `--apply --since <YYYY-MM-DD>`). Reads local session files with the shipper's own parsers (including `.jsonl.zst` Codex rollouts), prints counts per `client × month` and `harness × month` plus provenance (`source_paths`, `first_day`, `last_day`), and on `--apply` writes strictly days older than the first complete Israel day held by `session_events` (advancing past any UTC-partition TTL-truncated boundary day so backfill owns the full 24-hour boundary day and rollup owns complete live days, with TTL-exempt `antigravity` bounded separately).
  - **Incomplete scans** — If a file fails, a folder cannot be listed, or a compressed rollout needs a missing `zstd` decoder, a dry run shows the available rows and failure counts by kind. Missing folders count as empty. `--apply` exits with an error before writing anything on a failed scan. Repair the named path or restore `zstd` and retry. For permanently unreadable files, `--apply --allow-partial` accepts incomplete days. Later repairs then require `--replace`. Its day totals count reasoning once inside output, and its separate reasoning counter remains protected.
  - With `--replace --allow-partial`, a new file can offset an unreadable Kiro file and let its stored row be zeroed because the guard compares day and project/model totals across files.
  - **Safe default & explicit `--replace`**: by default, `backfill-daily --apply` fills only machine-days that have no existing `usage_daily` rows in backfill scope, reporting every skipped machine-day so a rerun after label changes or transcript rotation can never double-count or shrink history. Pass `--replace` to rewrite whole machine-days (superseding every existing in-scope row across all harnesses, clients, projects, and models before writing). `--replace` refuses to lower any machine-day's total tokens, or any token counter of a (day, project, model) group summed across harness and client (an equal day total can still move tokens to another project or model), printing old vs new values, unless `--allow-lower` is also given. Reruns insert 0 rows.

### What a scheduled rollup reads

What a session file gives to the daily rows depends on that file's lines alone. So the rollup keeps every file's share
and works out again only the files whose rows changed (`src/usage-daily/shares.ts`):

1. It compares each partition's parts (`system.parts`: names and hashes) with the last run's. An insert, a merge, retention
   or a dropped or replaced partition all show there.
2. For changed partitions only, it takes one checksum per file, over every stored column the rule reads except `raw`. So a
   correction in place (`ALTER TABLE ... UPDATE`) is seen, but not one of `raw` alone that changes only the launcher's name
   (`entrypoint`, `originator`): run `--full` after such a repair, or wait for the daily check.
3. Files with another checksum are read again, whole, by the same SQL rule as the full computation, and the same statement
   takes the checksums of the lines it read. The daily rows are the sum of all shares, and are then compared with
   `usage_daily` as before.

`ingested_at` plays no part in this. It is set when an insert starts, so a slow insert or a clock step can land behind any
"last run", and rows that retention removes never show in it.

- **The state is a cache:** `~/.local/state/tokenlayer/usage-daily.json` on the M1 (mode 600; it holds file paths and session
  ids, like the shipper's state). Without it, after a change of the rule, a ClickHouse upgrade or a new `session_events` table,
  and for a longer window than it covers, the next run reads every file of the window again, in batches. Nothing else is lost,
  and `usage_daily` keeps its rows meanwhile. Deleting the file is always safe. A `usage-daily.json.*.tmp` beside it is from a
  run that was killed while writing; a later run removes it once it is an hour old.
- **If the changed files cannot be read** (any error), that run does the full computation instead, logs `read=full` and the
  reason, and leaves the file as it was.
- **Once per Israel day** the full computation runs as well, one machine after the other, and must give the same rows. Rows
  that differ because lines arrived meanwhile are compared again without the files that moved, three times at most.
  `bin/tokenlayer rollup-daily --days 7 --full` does this at once. `check=` in the log line says how it ended:
  - `same`: nothing more until the next day.
  - `different`: the full computation's rows were published. The next run reads every file again, so it logs `read=changed`
    with a large `paths_read`.
  - `failed`: if the full computation itself failed (its memory limit), the shares' rows were published and the next run
    reads every file again, as above. If a later step of the check failed, the full computation's rows were published, and
    the check runs again after an hour.
  - `undecided`: new lines kept arriving. The full computation's rows were published, and the check runs again after an hour.
- **Off switch:** an empty `TOKENLAYER_USAGE_DAILY_STATE` makes every run the full computation; the variable can also name
  another file. Set it in the env file the job loads (its plist names it); an edit of the plist itself is drift. `--all`,
  `--machine` and `--dry-run` never use the file.
- **The log line** ends in `read=changed paths_read=12 check=none`, plus the word `ROLLUP_FAULT` when something needs a look
  if it stays: the changed files could not be read, a check ended `different` or `failed`, no check was decided for a whole
  day, or the file could not be written. The error log has the reason.
- **Roll back** needs nothing: an older release ignores the file, and a newer one compares it with the store again.
