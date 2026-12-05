# Antigravity quota from `agy usage --json`

The M1 runs the signed-in Antigravity CLI every 10 minutes. Antigravity 1.5.22 or newer provides the JSON usage
command. The reader invokes it with closed stdin and uses the CLI's existing sign-in. It reads quota without
starting an interactive session or sending a prompt.

## What one run does

1. The reader takes the single-instance lock and holds it through receipt and quota-file writes. A younger lock
   with a live owner returns `busy`. A dead owner or a lock at least five minutes old allows one takeover attempt.
2. It runs `agy usage --json` in a private process group with a 30-second deadline and a 256 KiB stdout limit.
   It discards stderr and stops the group on a deadline, overflow or CLI exit. On abort it allows up to one
   additional second for the killed process to close.
   Once stdout holds a complete `SUCCESS` answer, the CLI gets three more seconds to exit. If it is still
   running then, or when the 30-second deadline arrives, the reader parses all of stdout again. It keeps the
   reading only if stdout is exactly one complete answer (surrounding whitespace allowed). It then stops the
   group and records `stopped_after_answer` in the receipt. Any byte written after the answer restarts the
   check. A failing exit before then still fails, and stdout that is not one complete answer at the deadline
   is a timeout.
   Why: receipts from 4 December show 14 of 20 timeouts with about 2 KB of stdout, the size of a full answer,
   that arrived 10–21 s in, with the CLI still running at 30 s. Receipts record byte counts only, so whether
   those bytes were complete answers is inferred, not recorded.
3. It requires a successful exit, or a complete answer kept as in step 2, and a `SUCCESS` response to the `usage`
   command. It accepts the Gemini and Claude/GPT pools and their known weekly and five-hour bucket IDs. It retains
   model names from the CLI's explicitly labelled model list when available.

A numeric zero means the quota is exhausted. An omitted bucket or fraction is unreported. A reset timestamp
at the Unix epoch or an omitted timestamp leaves the reset unknown. An explicit disabled flag takes precedence
over any numeric fraction in the bucket. The file records `off: "weekly"` for a reported weekly exhaustion
reason and `off: "unknown"` for other disabled reasons. A reading needs at least one numeric meter.

## The file

`~/.config/tokenlayer/agy-quota.json` (mode 600, replaced atomically) keeps `read_at`, `attempted_at`,
`last_error` and `pools`. Existing files with numeric meters and legacy disabled five-hour meters still read.

Each pool has an ID (`gemini` or `other`), label, model names, and `weekly` and `five_hour` meters.
Each meter has `left_pct` and `refreshes_at`. Unreported and disabled meters have null in both fields.
Disabled meters also carry `off`.

A failed run retains the last good reading and records the attempt time and a fixed code. The dashboard accepts a
private regular file under 16 KiB. It reconstructs the file from known IDs and bounded strings.
`TOKENLAYER_AGY_DIR` sets the folder. `bun src/usage/agy-quota.ts --print` prints the parsed reading and records
a receipt without updating the quota file.

## Run receipts

Each locked attempt appends one JSON line to `~/.config/tokenlayer/agy-runs.jsonl` (mode 600, newest 500 lines).
A receipt contains the spawn status, PID, elapsed time, time to first stdout byte, stdout byte count, exit code or
signal, and a fixed reader error code. The log reports a compact summary and flags a failed receipt write.
CLI payloads and diagnostics stay out of the receipt.

## Refresh usage

The usage limits card's **Refresh usage** button runs this same collector once on request
(`refreshAgy`, `POST /api/refresh`, docs/dashboard-data.md). It takes the same lock and writes the same
file and receipt. When the scheduled run holds the lock, the request waits for that run and reports
what it saved rather than starting agy a second time. The receipt does not record which of the two
started a run.

## Where it shows

- The usage limits card shows the pool's reported models and meters. A window past its reset shows "Refreshed"
  until the next reading. A disabled window shows its reported status. An unreported window shows "Not reported".
  Every pool always shows both named windows. While the reading is under 30 minutes old, each window it gives a
  number (0 included) or a disabled status comes from it. A window it did not report, or one past its refresh,
  comes from the M4 transfer's current reading of that window (T3 Code's own agy read) when there is one. After
  30 minutes, each window comes from that transfer reading when it is newer, and otherwise from agy's last
  reading marked with its age; it never counts as current.
  A window past its refresh time shows "Refreshed"; one no source has read says so. A full window whose refresh
  is exactly one window after the read is shown as not started. The card head names the last good read, its
  age, and the latest attempt when it failed. The hand reading shows only when it is newer than every
  automatic source.
- The history collector records numeric meters as used percentages (100 − left), dated at the CLI read time.
  It skips disabled and unreported meters.
- `GET /api/vendors` carries the saved reading and per-pool history under `agy_quota`.
- `GET /api/usage` picks each window from the same source as the card, as `source: "live"`, and reports only
  current values: an aged window is null. Its `read_at` is the read time of the window that binds the lab. A
  window with no current source has null usage and reset values. A disabled window also has an `off` reason.

## Install (the lead, on the M1)

```sh
scripts/deploy/setup.sh pin <merge sha>
scripts/deploy/setup.sh agy-quota
scripts/deploy/setup.sh dashboard
```

After installation, check for a private quota file with a `read_at` under 10 minutes old, a successful receipt,
and a `vendor_usage` row at that read time for each reported numeric meter.
