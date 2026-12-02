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

## Recorded vendor history

Apply `schema/013_vendor_usage.sql` with the normal schema deployment before
restarting the dashboard. The existing dashboard process samples the received
snapshot at startup and every 60 seconds, even when nobody has the page open.
There is no additional launchd job. The timer stops when the server is stopped.

We use ClickHouse rather than a second local file so retention and recorded
series share the dashboard's existing storage and query path. `vendor_usage`
has a 30-day TTL, daily partitions and a `(vendor, observed_at)` replacement key.
Only sanitized numbers, window names and timestamps are retained. Missing
percentages/timestamps, readings more than 60 seconds into the future and
readings already outside retention are not inserted. A stale reading can still
be an honest historical observation; it keeps its original observation time.

Ticks cannot overlap within a process. Before inserting, the collector looks up
the snapshot's four keys so an unchanged file or a process restart adds nothing.
Stable per-key insert tokens handle acknowledgement retries; ReplacingMergeTree
and FINAL reads preserve logical uniqueness after token expiry or overlapping
processes. TTL deletion is asynchronous; reads also enforce the 30-day cutoff.
Collection failure logs only `Vendor history collection unavailable` and retries
on the next minute. Readings overwritten while the dashboard is stopped can only be recovered from a separately audited source.

`GET /api/vendors` remains read-only: it never inserts or starts collection.
Each vendor now also includes `history`, an ascending hourly array of
`{hour, read_at, pct, reset_at, window}`. Both hour and read time are UTC ISO
strings; the last observation in each hour wins. The query returns at most
3000 rows across the four vendors (including clock tolerance, at most 2888 hourly buckets).
A history read failure produces `history: {error: "Vendor history unavailable"}`
without hiding the latest percentage or its stale warning.

The page uses the recorded line for that vendor's current window type and
expands the existing compact card at two distinct hourly buckets. For a fresh
reading it averages positive observed deltas over the selected pace window
(and separately 24 hours), with at least 15 minutes of usable coverage. Gaps over
two hours and intervals straddling a reset are excluded. A drop greater than
0.5 percentage points marks an observed reset/drop; smaller drops and rebounds
to the prior high count as zero burn. Without a reset timestamp, the exact time
of an observed reset is unknown.
The existing projection and run-out display use that pace. Stale or failed history
keeps pace/projection unknown. A window-type change starts a new series; source
account changes are not identifiable in the snapshot. No styling changes or
browser-side write endpoint are introduced.

## Audited triage backfill (lead runs apply)

Apply schema 014 before backfilling. Its idempotent `ADD COLUMN` gives existing
and sampled rows `source = 'snapshot'`; imported rows use
`triage-v1:<date>-TRIAGE-LOG.md:<line>`. There is no private free text in storage.

```sh
PATH="$PWD/.local/bin:$PATH" bun scripts/backfill-vendor-history.ts --local \
  --input /path/to/private/triage-logs --manifest /private/path/manifest.json
```

Dry-run is the default. `--local` owns a throwaway ClickHouse and stops it in a
finally block. It creates only the vendor table and provenance migration there.
To use an existing endpoint the lead must specify `--url` explicitly; the script
never loads config files or an ambient endpoint. The lead may add `--apply` after
review/merge, with CLICKHOUSE_USER/PASSWORD supplied per command outside the repo.
The worker must use only `--local` dry-run, never the live endpoint.

Each manifest includes every accepted candidate, planned insert, source reference,
and skipped candidate/reason. It contains no original log bodies. Counts use UTC
days; timestamps combine the file date and strict leading Israel wall clock.
Malformed, absent, ambiguous DST and nonexistent clocks are rejected. A malformed
clock is never repaired or inherited from another line. Stale mentions, conflicting
same-run readings, non-percent counters and out-of-range values are skipped.

Direction rules: explicit used/left/remaining wins. Bare Codex/Cursor/Antigravity
numbers follow the cache's `usedPercent` contract. Gemini is the Antigravity lab;
bare Gemini with agy context follows agy remaining-percent convention, while an
unqualified Gemini number is ambiguous and skipped. Codex/Cursor triage readings
without a window use the logs' documented 7d convention; explicit windows override.
Unknown Antigravity windows stay null and are not drawn on a named-window card:
the importer cannot prove that they belong to its current window. Different
simultaneous window values are skipped rather than collapsed into one vendor/time key.

The plan checks existing rows in the complete source time range with FINAL;
existing vendor/five-minute buckets win, and the first source reading in each
remaining bucket wins. Apply sends one batch per UTC day; stable payload-based
batch tokens cover lost acknowledgements, and durable bucket checks make replays
insert zero. Apply is a single lead operation, not concurrent with another backfill. The table's replacement key still handles exact-key retries;
it does not provide a lock against concurrent sampler/backfill bucket races.
The CLI excludes future readings and readings outside the existing 30-day TTL.
Keep the manifest private and review its skips before applying. Hashes/tokens are
dedupe evidence, not authentication or installed-dashboard proof.

## agy's panel (dashboard v3 A)

The same collector also reads the M1's own `~/.config/tokenlayer/agy-quota.json` (docs/agy-quota.md) and inserts its
four meters as `antigravity-gemini-weekly`, `antigravity-gemini-5h`, `antigravity-other-weekly` and
`antigravity-other-5h`. Values are USED percentages (100 − left), with window `7d` or `5h`. They are dated at the
panel's read time, so the minute-by-minute sampling records each 10-minute read once. `GET /api/vendors` returns
these lines as `agy_quota.history.<pool>.<weekly|five_hour>` beside the file's values, even when the M4 snapshot is
missing.

Backfilled rows expire on the normal 30-day TTL (about 21–30 Dec for this import); by then the live sampler supplies its own history.
