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
3. It requires a successful exit and a `SUCCESS` response to the `usage` command. It accepts the Gemini and
   Claude/GPT pools and their known weekly and five-hour bucket IDs. It retains model names from the CLI's
   explicitly labelled model list when available.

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

## Where it shows

- The usage limits card shows the pool's reported models and meters. A window past its reset shows "Refreshed"
  until the next reading. A disabled window shows its reported status. An unreported window shows "Not reported".
  When the reading is over 30 minutes old or no run has succeeded, the card falls back to the hand reading.
- The history collector records numeric meters as used percentages (100 − left), dated at the CLI read time.
  It skips disabled and unreported meters.
- `GET /api/vendors` carries the saved reading and per-pool history under `agy_quota`.
- `GET /api/usage` uses a current Antigravity reading as `source: "live"`. An unreported window has null
  usage and reset values. A disabled window also has an `off` reason.

## Install (the lead, on the M1)

```sh
scripts/deploy/setup.sh pin <merge sha>
scripts/deploy/setup.sh agy-quota
scripts/deploy/setup.sh dashboard
```

After installation, check for a private quota file with a `read_at` under 10 minutes old, a successful receipt,
and a `vendor_usage` row at that read time for each reported numeric meter.
