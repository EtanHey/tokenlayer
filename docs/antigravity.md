# Antigravity JSONL capture

Antigravity JSONL capture: `TOKENLAYER_ANTIGRAVITY_CLI_DIR` defaults to
`~/.gemini/antigravity-cli/brain`; `TOKENLAYER_T3_ANTIGRAVITY_DIR` defaults to
`~/.t3/userdata/providers/antigravity`. Only `brain/<native-id>/.system_generated/logs/transcript.jsonl`
layouts are shipped (T3 also requires `<provider>/antigravity-acp/`). Harnesses are `antigravity` and `t3`.
The conversation directory supplies the native session id: the observed transcript has no id field.
CLI cwd joins sibling `conversation_summaries.db` read-only on `conversation_id`, taking the first
`file://` entry in JSON `workspace_uris`; T3 uses sibling `conversations/<native-id>.meta.cwd`.
When that file is missing, T3's own database is asked; without exactly one answer cwd stays empty
([the rules](telemetry.md#shipper-guarantees-tokenlayer-ship)). The shared repo rules attribute an empty cwd to `(other)`.
`created_at` supplies event time; missing/invalid times inherit the previous valid timestamp,
including across batches/restarts. Without an initial valid timestamp, that file fails closed.
`input_tokens`, `output_tokens`, and `cache_read_tokens` map directly; other token columns stay zero.
A record's own `model` is kept. One without it stays empty (the first 656 M4 transcripts had none), and
[`v_sessions_daily`](telemetry.md#sessions-per-day-by-repo-and-model) shows `(none)` for a session with no model that day.
`.meta.mode_id` is not treated as a model.
Opaque `raw_summary` protobuf blobs were not decoded, so actual-model attribution there is unverified.
Raw bytes, replacement keys, checkpoints and egress remain on the existing archive path.
Append-only behavior is unverified: prefix/identity changes retain revisions through generation logic;
the daily view counts each native session once per day/repo/model/harness/machine, across revisions.
Apply the schema before deployment to refresh `v_sessions_daily`. This capture does not ingest app SQLite payloads.

## The 30 Nov dedupe backup (drop ruled 11 Dec 2026)

On 30 Nov the M1's duplicate Antigravity-path rows were removed from `session_events` (same
`machine, path, byte_offset, content_hash` under more than one generation; the earliest-ingested
copy was kept). The removed copies went to `tokenlayer_backup.session_events_agy_dupes_20261130`
(13,432 rows, 7.05 MiB). Etan ruled on 11 Dec (page v4, row 69): drop it.

Read-only check before the drop, 12 Dec 06:38 IST: 4,116 of the 13,432 lines still have their kept
copy in the live table (1,692 `antigravity`, 2,424 `t3`). The other 9,316 are all `t3` rows from
5–11 Nov, 31+ days old, whose kept copies the live table's retention removed as designed
(`TTL toDateTime(ts) + toIntervalDay(30) WHERE (harness != 'antigravity') AND (toYYYYMM(ts) != 197001)`). Dropping the backup therefore loses only
session text past the 30-day retention; no `antigravity` row exists only in the backup.
The `tokenlayer_backup` database itself stays.
