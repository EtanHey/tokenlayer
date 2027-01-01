# First install (D1)

For a Mac without tokenlayer: a first install or a rebuild. A Mac that already runs it gets a new commit through the
[after-merge install](after-merge-install.md).

Each Mac needs git, Tailscale, `zstd` (for step 5) and Bun at `/opt/homebrew/bin/bun`. The M1 also needs the logged-in `happycampr` GUI domain,
tailnet HTTPS enabled, and the existing mode-600 `~/.config/tokenlayer/hub.env` with `CLIPROXY_MGMT_KEY`. Do not print that file.

## Ordered installation

Every job here runs the [pinned copy](pinned-installs.md). Without a pin, `hub` stops half-way: it has already paused the
ship and drain jobs and written its config. So both Macs are pinned before anything is stopped or installed.

1. On each Mac, make a lasting Git checkout (never a T3 worktree or an unpacked archive: `pin` needs `origin/main`) and
   pin it. If the checkout exists, `git clone` says so and the rest goes on:

   ```sh
   export PATH="/opt/homebrew/bin:$HOME/.bun/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
   git clone https://github.com/EtanHey/tokenlayer.git ~/Gits/tokenlayer
   cd ~/Gits/tokenlayer && git fetch origin && git merge --ff-only origin/main &&
     bun install --frozen-lockfile && scripts/deploy/setup.sh pin HEAD
   ```

   The last line names the pinned commit (`current: <sha>`). Go on only when both Macs name the same one, and keep each
   Mac's shell open: the steps below need its folder and PATH.

2. On M4, stop its shipper before the schema migration. "Could not find service" or "No such process" is normal:

   ```sh
   launchctl bootout gui/$(id -u)/com.tokenlayer.ship
   ```

3. On M1, only while drain is not loaded, on every try. `hub` would boot drain out at once, without waiting for its pass
   or its lock, and could cut the pass off. launchd answers 113 when the job is absent:

   ```sh
   launchctl print gui/$(id -u)/com.tokenlayer.drain >/dev/null 2>&1; answer=$?
   if [ $answer -eq 113 ]; then scripts/deploy/setup.sh hub; else echo "STOP: drain is loaded or launchd failed ($answer)" >&2; false; fi
   ```

   On `STOP`, end here and ask the lead for a [maintenance window](after-merge-install.md#check-launchd-jobs-under-load):
   no command in this repo only unloads drain. After a good `hub`:

   ```sh
   tailscale status --json
   tailscale serve status
   ```

   `hub` downloads/verifies the pinned official macOS arm64 binary (26.10.2.103, GitHub asset SHA256), generates a
   256-bit password once with `openssl rand`, stops local ship/drain, renders and bootstraps ClickHouse once,
   waits for `/ping`, runs `bun run schema:apply`, then configures
   `tailscale serve --bg --https=8123 http://127.0.0.1:8123`, then restores the ship/drain agents it stopped (also on failure).
   Setup checks all required binaries on PATH before changing anything. Teardown waits up to 10 seconds; bootstrap
   retries launchd error 5 five times with bounded backoff and never kickstarts a newly bootstrapped job. No git, brew, sudo or xcrun is used.
   Verify the pre-existing :8317 mapping remains unchanged. The setup never resets Serve or enables Funnel.
   Record `Self.DNSName` from status (trim its trailing dot); the M4 URL is `https://<DNSName>:8123`.

4. On M4, copy the password file without displaying it. Preserve an existing file and stop to reconcile if it differs;
   do not overwrite an existing credential. For a first deployment (the second file is ship's own uncapped login):

   ```sh
   bash scripts/deploy/copy-password.sh m1
   bash scripts/deploy/copy-password.sh m1 clickhouse-writer.env
   ```

   The helper uses umask 077, writes to a same-directory temporary file, requires a successful nonempty transfer,
   then moves it atomically without overwriting an existing credential. Failure leaves no empty final file.
   Setup forces the owned config directory to 0700 and env files to 0600, including existing files;
   symlinks and foreign ownership are refused. Never paste or echo the password.

5. Install the sidecars and import the history. Each line begins with the check for `zstd` and stops when it prints no
   path. If the Codex folder has any `.jsonl.zst` file without a plain copy, even one older than the chosen days, and
   `zstd` is missing, `backfill.sh` stops before it sends anything and writes the number of those files to
   `backfill.err.log`. Install it and run `backfill.sh` again.
   First on M1 (this also installs drain, with the existing `hub.env`):

   ```sh
   command -v zstd && scripts/deploy/setup.sh ship m1 && scripts/deploy/backfill.sh --days 90 --rate-mb 2
   ```

   Then on M4, with `Self.DNSName` from step 3 in place of `<DNSName>`:

   ```sh
   command -v zstd && scripts/deploy/setup.sh ship m4 https://<DNSName>:8123 && scripts/deploy/backfill.sh --days 90 --rate-mb 2
   ```

   This import reads Claude and Codex files only. The daemon ships all six sources, but takes a file it has not seen only
   when it changed in the last day. For older Cursor, Kiro and Antigravity files, run this on each Mac afterwards. It has
   its own state file, because the daemon holds the default one, and the empty folder leaves Claude and Codex out.
   It has none of the disk checks below, so look at the M1's free space first:

   ```sh
   TOKENLAYER_CLAUDE_DIR=/var/empty TOKENLAYER_CODEX_DIR=/var/empty \
     TOKENLAYER_SHIP_STATE=~/.config/tokenlayer/backfill-others-state.json \
     bun src/ship/main.ts --backfill --rate-mb 2
   ```

   Run the two Macs' backfills sequentially, one process at a time, so they do not budget the same hub free space.
   Before importing, the runner inventories `.jsonl` and Codex `.jsonl.zst` source bytes with `mtime >= sinceMs`,
   matching the shipper's initial `--since` selection (plain files take precedence over compressed twins), and queries
   the authenticated hub's default disk and active session-table compression. With at least **1 GiB uncompressed**
   in active `session_events` parts, the formula is
   `projected_bytes = ceil(decoded_inventory_bytes * max(compressed/uncompressed, 0.30) * 1.25)`.
   The 0.30 floor limits compression credit, and 1.25 budgets merge/index headroom. Below 1 GiB (including an
   empty table), the conservative fallback is `ceil(decoded_inventory_bytes * 2)`.
   Codex archives use the decompressed frame content size from `zstd -lv` (summing concatenated frames); unknown
   content sizes or an unavailable CLI fall back to **6x compressed bytes**, before the projection factor.
   The runner refuses unless `free_space + keep_free_space - projected_bytes >= 35 GiB`: ClickHouse 26.10 reports
   `free_space` without the reserve, so adding `keep_free_space` back gives the real free bytes and counts the floor once.
   Every `BackfillClient.insert` batch rechecks the hub volume with the same formula on serialized batch bytes,
   failing closed before the insert on a real shortfall or unknown disk data. This hard backstop covers source growth,
   older checkpoint replays, and concurrent writes. ClickHouse's default disk also reserves
   `keep_free_space_bytes=16106127360` (15 GiB) for every writer. These checks measure M1 disk space even when backfill runs on M4.
   It uses `backfill-state.json` separately from the daemon's `ship-state.json`
   and retains each state's `.generations` snapshot and `.generations.log`. Back up all three together
   with the writer stopped. Before a downgrade follow the offline fold in [telemetry](telemetry.md).
   Stable source identity plus the replacement key and FINAL make replay
   safe; losing both progress and lineage, or copying source files to new inodes, can add archive histories.
   The runner requires a valid `--since` date and a finite positive `--rate-mb`; invalid or missing values fail
   before loading credentials or querying the hub. `--since` selects files by mtime, not individual event dates. The UTC cutoff is today minus N days; an eligible
   file may contribute older events. The 2 MiB/s cap applies to shipped bytes, with extra disk reads for verification.
   Logs are `~/Library/Logs/tokenlayer/backfill{,.err}.log` (replaced each invocation); daemon logs are adjacent.
   At startup and every ten minutes, ship, drain and Fable save a log of 20 MiB or more as `.log.1` and empty the live file when launchd opened it for append.

## Names in Login Items

The renderer pins Bun to `/opt/homebrew/bin/bun` (the unversioned Homebrew symlink), refuses `/Cellar/`
paths, and makes `"bin/tokenlayer database"`, `"bin/tokenlayer usage recorder"`, and `"bin/tokenlayer session uploader"` the launch executables. Each wrapper execs
that stable Bun with the existing arguments; ClickHouse still goes through `deploy.ts server` for
password hashing and signal forwarding. Quote these executable paths when invoking them from a shell.

macOS shows an unsigned agent under its executable's name
([Apple's rules](https://developer.apple.com/documentation/servicemanagement/updating-helper-executables-from-earlier-versions-of-macos)).
Expect **tokenlayer session uploader** on each Mac, and **tokenlayer database** and **tokenlayer usage recorder** on the M1
only, each marked as from an unidentified developer. Old cached entries may remain.

- **Reload a job whose template changed:** with `setup.sh` ([which command for which job](pinned-installs.md#every-job-from-the-repo-and-drift)).
- **Never `bootout` a job by hand for that:** it can cut off a drain pass.
- **ClickHouse** restarts only in an approved window, through the after-merge install's `--clickhouse-window`.
- **Read the plists without loading them:** `bun scripts/deploy/render.ts m1 .local/launchd-m1` writes the clickhouse,
  drain and ship ones into that folder.

## Verify and roll back

- Check `launchctl print gui/$(id -u)/com.tokenlayer.clickhouse` on M1, and `com.tokenlayer.ship` on both Macs;
  check `com.tokenlayer.drain` on M1. Confirm `/ping` and authenticated queries, and rejection of default/wrong passwords.
- On M1, get the actual ClickHouse server PID (not its Bun wrapper) and run
  `lsof -nP -a -p <server-pid> -iTCP -sTCP:LISTEN`. Expect exactly two listeners:
  127.0.0.1:8123 and 127.0.0.1:19000. MySQL, PostgreSQL and interserver port keys are omitted; no random ports may appear. Inspect Serve status: only tailnet HTTPS for :8123.
- Run the query in [telemetry.md](telemetry.md#sessions-per-day-by-repo-and-model) from M4; verify both machines,
  dates and expected repos/models. After backfill, time the Etan query (elapsed, read_rows, memory from system.query_log). Session counts alone do not prove compressed-history coverage.
- Rollback: stop backfill if running; on M4 boot out `com.tokenlayer.ship`; on M1 boot out ship, drain, then ClickHouse
  with `launchctl bootout gui/$(id -u)/<label>`. No setup command stops drain for good, and a bare `bootout` can kill its
  pass and lose the page it just took from the hub (up to 1,000 rows); a quiet log does not show that it is idle. Before
  you stop ClickHouse, check with `launchctl print` that drain is gone. Disable only this route using `tailscale serve --https=8123 off` on M1.
  Keep data at `~/Library/Application Support/tokenlayer/clickhouse/`, credentials, progress/lineage, logs and binary.
  Keep rendered plists for inspection; bootout alone is temporary until login, so move them out of LaunchAgents if
  rollback must survive login. Rerun setup to restore; `hub` also restores the ship/drain agents it stopped. No data deletion is part of rollback.

## M4 metadata inventory

Measured 2026-10-30 03:22 UTC; cutoff 2026-08-01 03:22 UTC, last 90 elapsed days by file mtime. Only stat/listing;
no session contents read. Source family is the harness directory, not content-based T3 classification:

| Source | Extension | Files | Bytes |
|---|---|---:|---:|
| ~/.claude/projects (Claude + T3 Claude) | .jsonl | 9,695 | 11,204,645,903 |
| ~/.claude/projects | .jsonl.zst | 0 | 0 |
| ~/.codex/sessions (Codex + T3 Codex) | .jsonl | 2,909 | 6,059,242,032 |
| ~/.codex/sessions | .jsonl.zst | 4,391 | 9,130,147,205 |

The current shipper and backfill inventory include these compressed Codex files; the compressed byte count above
is an on-disk measurement, not the decompressed projection. T3-owned storage is outside these source roots: a metadata-only
scan of ~/.t3 (excluding worktrees/node_modules) found 1,078 .jsonl / 120,324,876 bytes, zero .jsonl.zst; these are
provider/triage/attachment artifacts, not proven sessions. No root-level ~/.t3/*.jsonl were found. T3's native
SQLite thread store is also not shipped. Exact `t3` harness counts require content inspection, outside this inventory.
