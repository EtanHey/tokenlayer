# Vendor snapshots for the dashboard

After publishing its local usage.json, the M4 usage writer sends a small snapshot
through BatchMode SSH to m1. SSH has a 10 s connection timeout and a 25 s process
limit. A failed transfer logs `Vendor transfer unavailable` and leaves the local
usage publication successful. The next scheduled writer cycle tries again.

Only `observed_at` (transfer creation time) and `vendors` cross the boundary.
Each of codex, cursor, antigravity and kiro contains only pct (0–100 or null),
window (a duration or fixed window name), resets_at, observed_at and stale.
All dates are normalized UTC timestamps. Extra keys, unknown vendor names,
source identifiers, notes, errors, nested windows and counted-use blocks are
discarded. No raw cache text, credentials, emails or paths are sent.

The fixed receiver command reads JSON from stdin into a unique temporary file
under ~/.config/tokenlayer. It uses umask 077, explicitly sets mode 600, then
renames the file to vendors-m4.json in the same directory. A trap removes an
unfinished temporary file. The previous complete snapshot survives a failed send.

`GET /api/vendors` is read-only and uses the dashboard's existing login allowlist.
Its JSON contains `observed_at`, `file_age_s`, `limits`, and `vendors` keyed by
provider id. Vendor rows include `name`, `pct`, `window`, `resets_at`,
`observed_at`, `stale`, and `stale_reason` (null when fresh).
Missing, oversized (>64 KiB), unreadable or invalid files return
`{"error":"Vendor snapshot unavailable"}`. Metadata and bytes are read from the
same open file descriptor so atomic replacement cannot mix generations.

The stated limits are 600 s for reading age and file/transfer age, with 60 s
future clock tolerance. Missing numbers/times, a passed reset, a stale source,
and future timestamps also mark the row stale. Reasons use plain words, such
as `No reading for 3 h (limit 10 min)`. Kiro currently has no usage reading;
its row explicitly says so. Stale percentages remain last observations and
must be displayed as stale by the UI.

Proof: fail-first module test failed before implementation. The targeted usage
and dashboard suites pass with stubbed SSH and isolated temporary files; no
live M1, dashboard, launchd, hub or ClickHouse operations were performed.
Installed/remote delivery proof belongs to the lead after merge.
