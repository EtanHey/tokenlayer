# After-merge install

One script installs a merged commit on both Macs, in the order the receipts need:

```sh
git fetch origin
bun scripts/after-merge-install.ts --commit <full sha on origin/main>            # dry run: reads, prints, changes nothing
heavy-run --lane tokenlayer-install -- bun scripts/after-merge-install.ts --commit <sha> --apply
```

- `--commit` takes only a full or short lowercase hex SHA. It is resolved to the full commit with `git rev-parse --verify <sha>^{commit}` before any script is built, the dry run included; anything else exits 2 having run nothing. The SHA, the stamp and the ClickHouse path enter the bash on both Macs single-quoted.
- Both modes compare the running installer’s Git blob ID with the target commit’s installer blob ID before any probe or lock. Git applies the checkout’s conversion rules, so CRLF from `core.autocrlf=true` matches the original LF content. If the IDs differ, the command exits 2. On a clean M1 checkout on `main`, run `git -C ~/Gits/tokenlayer merge --ff-only <full sha>` and retry the dry run. Step 3 runs too late to replace the code Bun already loaded. For the first upgrade from an installer without this check, fast-forward before starting. An older target (a rollback) is refused the same way and a fast-forward cannot fix it: stop `com.tokenlayer.usage-daily` first, then roll back with `scripts/deploy/setup.sh use <full sha>` ([pinned installs](pinned-installs.md#roll-back)).
- It runs from the M1. M1 steps run locally. M4 steps run over `ssh macbook-pro` with `BatchMode=yes` and `ConnectTimeout=5`, and the M4 must answer before anything changes.
- Use `heavy-run` so the M1 install waits its turn in the FIFO queue and reuses the live wrapper’s slot. The wrapper releases it on exit. A standalone apply takes and releases its own lock. Both paths check `.next` and require at least 26 GiB free on `/`: one install writes under 0.5 GiB besides the temporary files of its ClickHouse queries, and nothing new starts on the M1 under 25.
- Each step does four things:
  - **Skips** when it is already in place, by its own check or by the marker `~/.config/tokenlayer/after-merge/<sha>/<step>` that a passing step writes.
  - **Checks itself** after it runs. A rerun checks job health again and can keep the same PID when it skips a restart.
  - **Stops the run** at the first failure. Nothing after it runs. It then prints a paste-ready rollback for every step this run changed, newest first. On the M1 that rollback stops `com.tokenlayer.usage-daily` before it goes back to the older release and leaves it stopped ([why](repo-attribution.md)); the next install starts it again.
  - **Never prints a secret value.** Env files are read only inside subshells.
- Fix the cause of a failure and rerun. Completed jobs are skipped as long as their plists still follow `app/current`.
- Each printed rollback removes that step's marker first. Jev on both Macs and usage on M4 compare installed bytes with SHA-256 checksums of the build outputs on every retry. This includes `threads-m4.js`. Missing or mismatched files or checksums trigger a rebuild.
- Before replacing bundles or plists, the installer checks each backup byte for byte and stops if a copy fails or differs.
- After installing the files, the bundle step records launchd’s run count before requesting a start. A later run must finish with exit 0 within 90 seconds. A run started during the build cannot qualify. A run started between the move and the sample also waits for the next scheduled run. A plain kickstart leaves an active job alone.
- Matching files alone cannot finish the M4 usage plist or M1 ratchet step. After setup reloads the job, launchd must show Homebrew Bun and a completed run with exit 0. Ratchet saves a `.loaded` receipt as soon as setup succeeds so retrying the heartbeat checks leaves the posting job alone. Rollback clears that receipt too.

If ratchet stopped between renames, rollback can restore the backup even when the live folder
is missing. If a retry reused the snapshot, its rollback points to the first run’s
`~/.config/tokenlayer/backups/after-merge-<stamp>/ratchet-live` instead.

## Order

| # | Mac | Step | Why here (receipt) | Check |
|---|---|---|---|---|
| 1 | M1 | commit | full SHA on origin/main (R10 §4 A) | ancestor of origin/main, root on main with no tracked changes |
| 2 | M4 | reachable | every M4 step needs it (R2 probe options) | ssh exits 0, root on main with no tracked changes |
| 3–4 | both | root checkout → sha | `setup.sh pin` must exist in the checkout (Sol §5, R10 §4 A) | HEAD = sha on main, no staged or unstaged tracked changes even on a retry. Untracked files are allowed. |
| 5–6 | both | `setup.sh pin` | jobs that already follow `app/current` run the new release from their next start, also before step 9 changes the schema; only a job on a fixed path waits for its repoint | current → sha, marker |
| 7 | M1 | `setup.sh config` | the reader profile must be live before R5's views (R4, R5, R6) | live = render; 8 GiB server, 2 GiB reader query, window order, writer profile unchanged; no restart |
| 8 | M4 | writer env | before the M4 ship restarts on the writer login (R6) | mode 600, user name |
| 9 | M1 | [repo rule](repo-attribution.md) functions, schema 016 and its first fill, then 008a, 006, 009, 010a, 012 | view 006 copies the rule when it is created; the dashboard reads 016's table; prepare first-ingest storage and heartbeats before ship and ratchet-live | the rule names the repo in both T3 worktree layouts, tables and materialized views exist, 016's table is filled, view markers match and both views bind |
| 10–11 | both | ship | before the ratchet snapshot (H1) | After the new PID passes KeepAlive (or the restarted ClickHouse answers `/ping`), the installer samples ClickHouse time and waits up to 300 s for an OK heartbeat stored strictly later, keeping the 120 s check for skipped steps. |
| 12–14 | M1 | drain, fable, dashboard | R10 §4 B, F3/F4, D1 | KeepAlive check, saved fable request applied, `/api/burn` returns rows |
| 15–19 | M1 | hubupdate, agy-quota, retire forecast, usage-daily, modelcheck if installed | scheduled jobs follow the pin and [their templates](#scheduled-jobs-follow-their-templates) | forecast absent, remaining installed jobs match their templates and use `app/current` |
| 20–21 | both | jev bundle | J2 | installed bundle matches the build and a run exits 0 |
| 22–24 | both | M4 usage and title bundles, title delivery to M1, M4 usage plist | U2–U4, R9, R11 §4.3 | fresh usage and titles, Homebrew bun, no new `vp:` lines after reload |
| 25 | M1 | ratchet-live snapshot | once both ships beat (H1/H2) | tree matches the pin, load exits 0 and each measured heartbeat age is ≤ 900 s. A skipped age is recorded as unmeasured. |
| 26–28 | both | drift-ignore spendtable, `setup.sh drift` | R11 §4 | exit 0 (M1 allows ClickHouse drift until its window) |

Step 25 writes the latest readings to `~/.config/tokenlayer/after-merge/<sha>/m1-ratchet-live`.
If the M4 is asleep, for example, the receipt and the DONE line say `heartbeat age not measured on M4`.
The install can finish. Rerun it when the Mac is awake to check the age and refresh the receipt.

Step 9 applies [010a](../schema/010a_session_first_ingest.sql) and checks both `session_first_ingest`
and `mv_session_first_ingest` before the lag reader runs. Rollback leaves the new objects in place.
Only Etan decides whether to drop them. Allow a [full hour of live data](ratchet.md#first-ingest-storage-r2)
after initial creation before using the lag measurement.

The same step creates `session_folder_days` with its view and fills it from `session_events` once
([how it works](telemetry.md#which-folder-a-session-worked-in-session_folder_days)). Later installs skip the fill.

## Scheduled jobs follow their templates

Before a reload or retirement, steps 15–19, 24 and 25 check launchd every five seconds. A PID or a state of
`running` or `xpcproxy` means the job is busy, even if the previous exit was zero. They wait
without changing files or stopping the job. The initial check and the checks during apply share
one budget. Usage and ratchet-live use their run-check windows of 90 and 300 seconds. Agy-quota
gets its 35-second collector join window, modelcheck its 30-second Git timeout, and hubupdate,
forecast and usage-daily 60 seconds each for a restart or a long query. These are wait limits,
not guarantees that the whole job will finish in that time.

The installer logs `<label>: waited <N> s` once if it waited. It continues as soon as launchd
reports the job idle or unregistered. If inspection fails, the installer retries every five
seconds within the same budget. At the deadline it stops without marking the step complete.

- `<label> is running: reload skipped` — Retry after the job finishes.
- `<label> could not be inspected: reload skipped` — Check that launchd can report the job's
  state or confirm that it is unregistered, then retry the installer.

Step 17 waits up to 60 seconds for the last weekly forecast run to finish, unloads the job and moves
its plist into this install's backup. A readable launchd list, a check in the login domain and an absent
plist confirm retirement before drift. Retry resumes after bootout. Rollback restores the plist if moved
and loads the job if absent. The score file, run receipts and log stay in place.

Steps 15–16 and 18–19 back up the installed plist and compare it with its template in the new pin:

- **It differs:** `setup.sh <job> m1` renders, lints and reloads it. Modelcheck keeps the outbox from the
  installed plist; the other three have no value of their own to keep.
- **It matches:** the job is only reloaded, once per installed commit. A reload runs agy-quota and usage-daily
  straight away (`RunAtLoad`); hubupdate and modelcheck wait for their schedule.
- **It is not installed:** modelcheck is skipped, never created. A missing hubupdate, agy-quota or
  usage-daily stops the run.
- **The comparison gives no result for the job** (for example, another plist is malformed and stops the scan): the
  job is left alone and the run stops with `no drift result for <job>`.

The always-running jobs (ship, drain, fable, dashboard) only follow the pin. After a change to one of their
templates, `setup.sh drift` stops the run until that job is installed by hand
([pinned installs](pinned-installs.md#every-job-from-the-repo-and-drift)).

## Check launchd jobs under load

For the always-running jobs, the installer backs up each plist before moving checkout and direct
`app/<40-hex-sha>` paths to `app/current`. It lints the result and reloads the service. The step
numbers above assume the default run. An approved ClickHouse window adds a server step after the
scheduled jobs.

If a step fails after repointing a plist, a rerun backs up and restores the already-repointed
plist on rollback. To recover the original checkout or fixed release path, use the first run's
backup in `~/.config/tokenlayer/backups/after-merge-<stamp>/`.

Before restarting drain, the installer sends `launchctl kill SIGTERM` to let the current pass
finish spooling. A pin flip uses plain `launchctl kickstart` once that PID disappears or changes.
A KeepAlive replacement can keep running. The same applies to `setup.sh pin` and `setup.sh use`
with `--restart com.tokenlayer.drain`.

A stale plist, drain rollback and `setup.sh ship m1` require a reload. Each replacement PID
also gets SIGTERM. Once no PID is running, the installer holds drain's spool lock through
`bootout` so a late respawn cannot pop another page. It releases the lock before `bootstrap`.
All passes share one 30-second wait. If the signal fails or the wait expires, check launchd
and retry after the pass finishes. Use the standard drain template and an absolute or
`~/` state directory so drain and the installer use the same lock.

Two lower-level operations still lack this protection. Direct `pin.ts --restart` uses
`kickstart -k` for every label, so use the setup wrapper for drain. `setup.sh hub` pauses both
writers around database setup through `withPausedSidecars`, outside the job installer.
That helper owns teardown and restoration together. An earlier PID check cannot prevent a
respawn, and holding the lock across the whole command would block the restored drain.
Its `bootout` can still force an active pass to exit. Reserve hub setup for a maintenance
window with drain already unloaded.

For KeepAlive jobs, the installer samples launchd every five seconds for up to a minute. After a
restart it must see a new PID. That same PID must still be running ten seconds later. A drain
that finishes between samples can also pass while spawning again (`xpcproxy`) if the run count
has increased and the last exit code is zero. The first sample can report an old failure.
Once the run count advances, a nonzero exit or a terminating signal fails the check.

## Verify the ClickHouse limits

On the 32 GiB M1 Pro, step 7 checks the effective 8 GiB server ceiling, 25% RAM ratio, 12-query limit,
256 MiB mark cache and 64 MiB uncompressed cache after `SYSTEM RELOAD CONFIG`. It also checks the
[reader and writer settings](telemetry.md) in new sessions. The installer retries the effective values every
five seconds for up to 30 seconds without reloading again. Compare the PID and uptime before and after.
Confirm that the scheduled rollup uses the new pin. Watch two 15-minute cycles for fresh daily rows, ship
heartbeats, drain progress, dashboard latency, memory pressure and free disk. If reads repeatedly fail or
writers stall, restore the recorded XML backup, reload and revert the pin containing the rollup SQL.
Recheck the effective settings and freshness.

## Not in this script

- **The ClickHouse job:** it restarts the server, so it runs only in an approved window, with `--clickhouse-window`.
- **R12's repartition:** it has its own window (R12 §5). R8's `OPTIMIZE` is replaced by it.
- **Deleting data** (Etan decides each one):
  - `credentials_snap`;
  - R7's scratch tables;
  - the old ratchet-live copies and bundle backups.
