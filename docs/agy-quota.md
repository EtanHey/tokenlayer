# Antigravity quota, read from agy's own `/usage` panel

agy prints both Antigravity pools in its `/usage` panel: Gemini models, and Claude and GPT models. Each pool has a
weekly limit and a five-hour limit, the time each one refreshes, and the models in the group. Antigravity keeps no
cache or API for these numbers (V14 looked for one), so on the M1, where agy is signed in, `src/usage/agy-quota.ts`
reads the panel itself every 10 minutes.

## What one run does

1. It takes a single-instance lock (`agy-quota.lock`, which holds the owner's pid). A lock whose owner has exited or
   whose age has reached 5 minutes is taken over once. A younger lock with a live owner makes the run stop with `busy`.
2. It starts `agy` under a pseudo-terminal (Bun's `terminal` spawn option, 160×80) in an empty working folder,
   `~/.config/tokenlayer/agy-cwd`. agy asks before it works in an untrusted folder, so that folder is trusted for this
   session only through `--settings '{"trustedWorkspaces":[…]}'`. Those settings are never saved, and agy's own
   settings file is left alone.
3. It waits up to 25 s for agy's idle footer, then types `/usage` and waits for the slash menu to offer "View model
   quota usage". Only then does it press Enter. The menu opens only when `/` arrived first, so Enter runs the command and
   never sends a prompt. No model is invoked. If the menu does not appear, Enter is never pressed (`no-menu`).
4. It reads the panel until both pools have parsed. agy first draws "Loading quota summary...", then fills the pools in.
5. The 40 s read deadline includes the startup wait. Cleanup can run past the deadline and stops agy before the run
   ends using Esc, Ctrl-C twice, SIGTERM and SIGKILL as needed.

The parser never reads the Account line, so the e-mail address never reaches the reading, a log or the file.
"Refreshes in 6d 6h 20m" becomes an absolute time counted from the read. "Quota available" means 100% left with no
refresh time.

When a pool's weekly limit is used up, agy prints no five-hour bar for it. Under "Five Hour Limit Remaining" it says
"Disabled: You have hit your weekly limit, the 5-hour limit does not currently apply. Your weekly limit will fully
refresh in 2 days, 16 hours." That pool keeps its weekly meter (0% left, with its refresh time), and its five-hour
meter becomes `{ left_pct: null, refreshes_at: null, off: "weekly" }`, never a guessed number. Any other "Disabled:"
wording gives `off: "unknown"`. Either way the pool counts as complete and stays in the reading (recorded panel:
`tests/fixtures/agy/usage-panel-weekly-exhausted.raw`). A five-hour bar at 0.00% with a refresh time is an ordinary
meter.

## The file

`~/.config/tokenlayer/agy-quota.json` (mode 600, replaced atomically):

```
{ read_at, attempted_at, last_error: null | "busy"|"no-agy"|"not-ready"|"no-menu"|"no-panel"|"garbled"|"timeout",
  pools: [ { id: "gemini"|"other", label, models: [..],
             weekly: { left_pct, refreshes_at },
             five_hour: { left_pct, refreshes_at | null }
                      | { left_pct: null, refreshes_at: null, off: "weekly"|"unknown" } } ] }
```

A failed run keeps the last good reading and records the time and the fixed failure code. The dashboard reads the
file only when it is a private, regular file under 16 KiB, and it rebuilds every field from fixed ids and bounded
strings. `TOKENLAYER_AGY_DIR` moves the folder (tests point it at a folder that does not exist).
`TOKENLAYER_AGY_DEBUG=<file>` writes a failed run's screen to a mode-600 file for diagnosis, with e-mail addresses
masked. `bun src/usage/agy-quota.ts --print` reads once and prints the JSON without updating the saved quota.

## Startup receipts

Each locked read attempt, including `--print` and spawn failures, adds one JSON line to
`~/.config/tokenlayer/agy-runs.jsonl` (mode 600, newest 500 lines). `TOKENLAYER_AGY_DIR` moves this file too.
A `busy` refusal happens before a read attempt starts.

- `spawn` is `ok`, a system error code such as `ENOENT`, or `UNKNOWN` when no recognized code was available.
  `pid` is the child PID if spawn succeeded.
- `first_byte_ms` and `ready_ms` are monotonic milliseconds from the spawn call to the first raw PTY byte and
  the observed ready footer. Each is null if the event was unseen. `raw_bytes` counts undecoded PTY bytes up to cleanup.
- `alive_at_ready_cutoff` is true if the readiness wait ended without a footer and the child was still running,
  false if the child had exited, and null if the footer appeared or spawn failed. `exit_code` and `signal` record
  the status before cleanup sends any input or signals. `error` holds the reader's failure code or null on success.

Zero bytes with a recorded exit indicates silent startup failure. Positive bytes with no footer can include
escape sequences alone. A live child with zero bytes at the cutoff was still silent when the wait ended.
The receipt contains only measurements and codes. The scheduled reader's log line includes a compact summary
and adds `receipt_write=failed` if the receipt could not be saved.

## Where it shows

- **Usage limits card:** per pool, the models in one quiet line, then the weekly and five-hour meters ("% left", a bar,
  "refreshes Tue 8 Dec, 08:32 · in 6 d 6 h"), and the note "read automatically 02:20". A window past its refresh time
  shows "Refreshed" until the next read. A five-hour meter that is off shows one quiet line in its place, "Off until the
weekly limit refreshes" (or "Switched off in agy's panel" for an unknown wording), with no bar; after the weekly
refresh time it shows "Refreshed" like any other window. Once a pool has 2 h of readings, its recorded weekly line appears. If the
  latest retry failed while the reading is still current, the header names the failure.
- **Fallback:** when the automatic reading is more than 30 minutes old, or no run has succeeded yet, the card shows the
  hand reading (docs/dashboard-data.md) and says why: "automatic read 45 min old", or "automatic read failed 02:30:
  agy did not open".
- **History:** the dashboard's existing 60 s collector writes the four meters into `vendor_usage` as
  `antigravity-gemini-weekly`, `antigravity-gemini-5h`, `antigravity-other-weekly` and `antigravity-other-5h`. Values
  are USED percentages (100 − left), dated at the panel's read time, so each read is recorded once. A five-hour meter
  that is off records no point (it does not apply); the weekly point is still recorded.
- **`GET /api/vendors`:** `agy_quota` carries the file and `history` (pool × window), even when the M4 snapshot is missing.
- **`GET /api/usage`:** Antigravity uses `source: "live"` from agy while the reading is current, and every pool gains
  `weekly` and `five_hour` (docs/dashboard-data.md). A five-hour meter that is off reads
  `five_hour: { used_pct: null, resets_at: null, off: "weekly" }`, and the pool's `used_pct` is its weekly 100.

## Side effects, measured on the M1 (2 Dec 2026, three real runs)

- **Conversations:** `agy conversations list` showed 236 before and 236 after all three runs. A run leaves no
  conversation or project behind.
- **Input history:** each run appends one `/usage` entry (type `slash_command`, with the working folder) to agy's
  input history, `~/.gemini/antigravity-cli/history.jsonl`. At one run every 10 minutes that is 144 lines a day.
- **implicit/:** each run leaves one small file (about 650 B) in `~/.gemini/antigravity-cli/implicit/`.
- **Logs:** each run writes one CLI log. agy keeps only the newest 10 logs, so they do not pile up.
- **Already-open agy:** an agy left idle in another terminal stayed open and received no bytes while a run read the
  panel.
- **Updater:** agy checks for its own update at start (`last_check.timestamp`, `updater/update_status.json`).

## Install (the lead, on the M1)

```sh
scripts/deploy/setup.sh pin <merge sha>      # daemons run the pinned copy
scripts/deploy/setup.sh agy-quota            # renders, lints and loads com.tokenlayer.agy-quota
scripts/deploy/setup.sh dashboard            # restart: the collector and /api/vendors read the new file
```

Proof after install: within a minute, `~/.config/tokenlayer/agy-quota.json` exists with mode 600 and a `read_at` under
10 minutes old. `~/Library/Logs/tokenlayer/agy-quota.log` shows `agy quota read: gemini weekly …`. Within the next
minute, `vendor_usage` has four `antigravity-*-*` rows at that `read_at`.
