# Jev call tracking (`systemone_calls`)

Jev is Typesafe `/v1/systemone`. Callers reach it directly at `api.typesafe.ai`, not through the hub, so
`proxy_usage` never sees it. The only record is the `usage.jsonl` ledger that golems
`packages/shared/src/lib/jev.py` writes in each Jev state folder:

- a **reservation** row before the request (64k input tokens, the maximum cost), and
- a negative **reconciliation** row after a valid response. The two rows sum to the real cost.

A failed or crashed call leaves its reservation unreconciled. The ledger holds no keys, state or answers.

## What runs

`src/jev/main.ts` makes one pass on each Mac:

1. It finds every `usage.jsonl` up to 4 directories (`TOKENLAYER_JEV_MAX_DEPTH`) below each root in
   `TOKENLAYER_JEV_ROOTS`. It skips `.git`, `node_modules` and symlinks, and says nothing about a folder it cannot
   read. The default roots are `~/.local/state/jev` (jev.py's default), `~/.t3/scratch` and `~/Gits/golems/docs.local`. Set
   `TOKENLAYER_JEV_ROOTS` (the full list) in `~/.config/tokenlayer/jev.env` (mode 600, never committed) to add private
   research folders. A file becomes a known ledger on its first valid Jev line.
2. It folds the ledgers into one row per `reservation_id` and inserts only rows whose content changed
   since ClickHouse last confirmed them (`~/.config/tokenlayer/jev-state.json`).
   It holds `jev-state.json.lock` meanwhile: a second pass is refused with exit 1, a `--dry-run` is not.
   If a drain pass dies after ClickHouse accepts the insert but before it saves local state,
   the next pass uses the old hashes. It can resend the same rows or replace a newly measured
   call with a partial one if a ledger disappeared in between.

The table is a `ReplacingMergeTree(ingested_at)` ordered by `reservation_id`, so count with `FINAL`.
`FINAL` counts each reservation once, keeping the row with the latest `ingested_at`.
`accounting_quality` is `measured`, `reserved_max` (jev.py booked the 64k maximum because the API
returned no usage), `unreconciled` or `orphan_reconciliation`.

Two copies of a reservation and one reconciliation still count as one call and one duplicate.
Previously, losing the reconciled copy could replace measured tokens and cost with the held maximum.
Now a complete call stays complete even if either half disappears. A changed complete call still
replaces it. An orphan reconciliation still gains its reservation when both lines become visible.
If two complete copies disagree, the first visible path in sorted order wins. If that copy
disappears, the remaining complete copy can replace it.
If only the reservation appears and the orphan disappears, the drain keeps the orphan until it sees both.

The local state adds one letter to partial hashes (`R` for reservation, `O` for orphan). An old
hash matches unchanged rows without resending them. Until an exact match reveals its kind, only a
complete row can replace it. State loss still causes a replay of whatever is visible, so a partial
replay can overwrite a measurement. Separate Macs do not share this protection.

`missingLedgers` counts previously known paths with no readable Jev lines this pass, including
removed roots, empty files and malformed ledgers. It clears as paths recover. `readErrors` counts
failed file reads, even for unidentified files. A known unreadable file counts in both.
The job logs changes in either count, including recovery to zero. Inserts and invalid lines still
trigger their own reports. A permanently removed ledger stays in `missingLedgers` while state
persists. A known ledger with only malformed complete lines logs every minute because each
pass counts those lines as invalid. A new empty root or an unrelated readable file stays quiet.
The first pass after state loss rebuilds the path list. `unreconciled` describes the current scan,
which can differ from the rows retained in ClickHouse.

`v_provider_usage_compare` has a `typesafe` provider: reconciled input tokens, plus `cost_usd` (the ledger
net, which keeps the held maximum for unreconciled calls).

## Install (per Mac)

```sh
bun build src/jev/main.ts --target bun --outfile ~/.config/tokenlayer/bin/jev.js
scripts/deploy/setup.sh jev   # renders the template, lints it and reloads the job
```

It reads `TOKENLAYER_MACHINE` and the ClickHouse client settings from `~/.config/tokenlayer/{ship,clickhouse}.env`,
and optional roots from `jev.env`.
Run `bun ~/.config/tokenlayer/bin/jev.js --dry-run` to print the counts without inserting.

With all ledger copies present, check that rows `FINAL` = distinct reservation ids, and
`countIf(reserved_at IS NOT NULL) + countIf(reconciled_at IS NOT NULL)` = ledger lines minus duplicate lines in copied ledgers.

## Not in the ledger yet

`endpoint`, `mode`, `source`, `status_code`, `fail_code`, `latency_ms`, `question_ids`, `answer`, `confidence`,
`session_id`, `parent_session_id`, `thread_id` and `state_sha256` stay NULL (or empty) until jev.py writes them
(golems lane 3). Never store the raw state, only its SHA-256.

## Alert: unreconciled calls

jev.py writes no reconciliation when a call fails (transport error, invalid response) or crashes, so its
reservation stays alone. Ratchet row `jev_unreconciled_24h` (M1, `bun ratchet/live.ts jev_unreconciled_24h`)
counts reservations still unreconciled 15 minutes after they were made, over the last 24 hours. Its ceiling is 0.
The window keeps old research failures (three from September) from holding it red forever.
Query: `src/jev/unreconciled.ts`.
