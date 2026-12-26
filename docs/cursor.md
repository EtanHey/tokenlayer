# Cursor native transcripts

The ship daemon scans `~/.cursor/projects` (override `TOKENLAYER_CURSOR_DIR`) for
`<encoded-workspace>/agent-transcripts/<id>/<id>.jsonl`. It ignores other JSONL
files and uses harness `cursor`, including sessions launched through T3.

Workspace resolution first matches the encoded directory against T3 project
`workspace_root` and thread `worktreePath` metadata from
`~/.t3/userdata/statev2.sqlite` (override `TOKENLAYER_CURSOR_T3_STATE`). The DB is
opened read-only and no message text is selected. Duplicate encodings remain
unknown. Without an exact registry match, cwd/project remain empty: the lossy
encoding cannot distinguish nested folders, hyphens, dots or underscores. Registry
read/query failures emit a warning and leave Cursor attribution unknown for that
pass; Cursor and the other sources continue shipping. The registry is read again
at the first new or changed transcript of a pass, or once it is ten minutes old.

The parser inspects only top-level role and optional timestamp. Native records
observed on 20 November contain only role and message: model and all five token
fields are explicitly NULL, never quota percentages or the selected `default`
model. Undated rows use the archive's Unix epoch sentinel, not filesystem mtime
as a claimed event time. Existing 30-day replay retention applies; epoch rows
remain exempt under the established retention rule. Pickup age still uses mtime.

As for every source, `raw` stores the whole line, message content included, with
secrets masked ([what is masked](telemetry.md#shipper-guarantees-tokenlayer-ship)). Content hashes
and byte offsets refer to the source line, so a masked `raw` does not match its hash.
Parser metadata extraction does not traverse message values. Tests use invented
identities and empty text; no real transcript text or secrets are committed.

The existing archive had nonnullable model/token columns. Before installing this
shipper, stop shippers and apply the schema: these six columns become nullable
through guarded MODIFY COLUMN statements, with existing values preserved. Type
conversion may rewrite stored parts: assess cost under the M1 lock at rollout. This
change does not install, apply schema or backfill automatically. Real ClickHouse
migration and installed-daemon verification remain rollout gates.
