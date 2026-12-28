# Hub update

## `check` (report only)

`bin/tokenlayer hubupdate check [--idle-window 300] [--samples 3] [--refresh]`
measures client connections on port 8317 even when installed and available versions match.
Only `--refresh` runs `brew update`; this command never upgrades, links or restarts the hub.
One JSON line and an atomic mode-600 state file contain versions, decision, time and idle counts.
Override the default `~/.config/tokenlayer/hubupdate.json` with `TOKENLAYER_HUBUPDATE_STATE`.

At least three nettop snapshots span the window. lsof attributes each client endpoint;
launchctl PIDs for `com.tokenlayer.{drain,fable,ship,steer,usage,dashboard}` are ignored.
`seen`, `ignored` and `unattributed` count unique client endpoints across samples; `changed` counts non-ignored
endpoints with changed counters, newly appearing endpoints or disappeared endpoints.
Command, parse and hub PID failures produce `busy_unknown`; raw diagnostics stay private.
Only positively attributed sidecar PIDs are ignored; every other peer is a normal client.
Version equality produces `up_to_date` unless a signal is unknown; inspect `idle.verdict` separately.

A stream silent for the entire window looks idle. Arrivals after the final sample are unseen.
Connections starting and ending between samples can be missed. Unattributed clients participate
in the counter comparison and remain counted in JSON. This is observation data, never restart authorization.

Refresh failures leave the version read running and report `refresh` as `ok`, `failed` or `skipped`.
`brew update` has a 120-second timeout and one try. A loaded Mac makes Homebrew slow (`brew info` hit 15 s in 6 of
39 runs over two days in mid-November 2026, against 0.5 s normally), so the read-only queries `brew info --json=v2` and `brew --cellar`
are tried again when they time out: three tries with limits of 15, 45 and 90 seconds. A nonzero exit or unparsable
output is final. `brew link` and `brew unlink` (in `run`) get 120 seconds and one try: they change the prefix, and
the runner waits only for the process it spawned, not for anything that process started, so a second try could
overlap the first. A timed-out one fails the rollback like any other failure. Other commands retain 15 seconds and
one try.
Command failures expose only a fixed step token and `timed_out` or `nonzero` kind in `refreshError`, `versionError` or `idle.commandError`.
A sampler `parse_failure` also names the step whose output did not parse (`launchctl_list`, `nettop` or
`lsof_established`) in `idle.parseStep` and in the gate's `fallback.parseStep`; never the output itself.
`check` and every `run` result line carry `timings`: one `{ step, ms, tries }` entry per Homebrew command, in order.
A `run` that returns before any step runs (`locked`, `state_unreadable`, `state_dir_unwritable`) has no `timings`.

## `run` (upgrade when idle; off by default)

`bin/tokenlayer hubupdate run [--target target.json]` upgrades the hub from Homebrew when all of these hold:
Homebrew stable is newer than the linked keg, that version is not recorded as failed, `brew update` succeeded
in this run, no upgrade succeeded in the last 24 hours, the running process is the linked keg, and the idle gate
passed, Homebrew is idle, and the probe passes on the version running now.
Otherwise it records the reason (`up_to_date`, `version_failed`, `refresh_failed`, `rate_limited`,
`running_mismatch`, `brew_busy`, `busy`, `busy_unknown`, `probe_baseline_failed`, `halted`, `locked`,
`interrupted_run_pending`, `command_still_running`, `rollback_pending`).

Before `brew update` and again before saving backups, the updater checks for open files in Homebrew’s locks directory, including locks for other formulae and Homebrew itself.
An open file (`brew_locks_held`) or an unreadable check (`brew_lock_unknown`) returns `brew_busy` and leaves the version eligible for the next scheduled run.

For operators reading the JSON result, `up_to_date` means the linked version is current or newer and owns
the listener. A missing listener or a different running keg gives `running_mismatch`. An unreadable listener
or executable gives `busy_unknown`. This check neither starts the service nor sends a model request.

**Exit 1** signals decisions needing attention in launchd's last exit code:
`halted`, `locked`, `interrupted_run_pending`, `command_still_running`, `rollback_pending`, `rollback_failed`.

For `brew_busy`, an unreadable scan (`brew_lock_unknown`) also exits 1, while a confirmed holder (`brew_locks_held`) exits 0.

**Enable switch.** Off unless `~/.config/tokenlayer/hubupdate.enabled` contains exactly `enabled`. Off is a full
dry run. It still runs `brew update` to refresh metadata before checking available versions. A successful
refresh is required for `would_upgrade_now`. It skips package fetch, upgrade, link, copy and restart.
The launchd template never creates the file.

**Idle gate.** `GET /v8/management/observability/requests/in-flight` (CLIProxyAPI >= 8.0.70, management key) must
read `in_flight: 0` on every poll (2 s) of a 20 s window; a non-zero poll restarts the window; a run waits up to
4 minutes for one. Timeout, non-200/404 status, malformed body or a missing key is `busy_unknown` at once. A 404
(hub older than 8.0.70) falls back to the `check` OS signal with 10 samples over 30 s per attempt. A second, short
gate (4 s, or 4 samples over 6 s) runs after `brew upgrade` and right before the restart; if busy, the old keg is
relinked, nothing restarts, and the version is not marked failed (`aborted_busy`). If launchd already restarted the
service on the new keg inside that window (KeepAlive), that restart has happened: the run skips its own restart
and goes on to verify and probe the new process.

**Baseline.** Before saving anything, the probe below runs once against the version that is running. If it fails, the
problem is the probe (quota, upstream), not the new version: nothing changes and nothing is marked failed.

**Steps** (each is written to the state journal before it starts; each long command's PID and start time are
written before waiting on it):
`saving` (config and plist copied 0600, old keg copied with `ditto`, all under a 0700 backup folder) ->
`upgrading` (`brew upgrade --formula <formula>` with `HOMEBREW_NO_INSTALL_CLEANUP`, `HOMEBREW_NO_AUTO_UPDATE`,
`HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK`; then the new keg must be linked and config/plist byte-identical) ->
`rechecking` -> `restarting` (`launchctl kickstart -k gui/<uid>/<label>`, then a new listener PID) ->
`verifying` (the listener's executable resolves to `<cellar>/<formula>/<new>/`) -> `probing` (a real Claude Code
request through the hub: `claude --bare --setting-sources "" -p --model claude-haiku-5-5 --output-format json`
with `ANTHROPIC_BASE_URL` = the hub and `ANTHROPIC_API_KEY` = the access key; the single `result` event must be
`subtype: success`, `is_error: false`). After the listener and its version are verified, the probe gets up to three
attempts, scheduled at 0, 25 and 50 seconds. All attempts share a 60-second window, and each command timeout
is capped by the remaining time and the 25-second interval. The command runner may take extra time to reap a
timed-out child before the next attempt. After a successful request, both upgrade and rollback check that the
listener still runs the expected keg. Missing or unreadable observations get another look one second apart
for up to five seconds. A wrong keg or a second PID change fails immediately.

One replacement PID on the expected keg gets up to two confirmation requests, the first immediately
and the second 25 seconds later if the first fails. The first needs its full timeout budget (normally
25 seconds) left. A successful confirmation with the same verified PID ends the check. All observations
and requests share the original 60-second deadline per phase, including confirmation. The probe report
records `verificationFailure` as `no_listener`, `unreadable`, `wrong_version`, `second_restart`,
`deadline` or `confirmation_failed` without including command output. The target fields
`probeReadyAttempts`, `probeReadyIntervalMs` and `probeReadyWindowMs` configure this schedule.
Then config and plist must still be byte-identical to the saved copies (the
new version may rewrite its config on start); a change is a failure that rolls back and halts for a person. Only
then is the run recorded as `upgraded`.

**Rollback** (any failure after `saving`): restore the old keg from the backup if Homebrew removed it, `brew unlink`,
move every keg newer than the old one into the backup folder (`brew link` always picks the newest keg), `brew link`,
and check `brew info` agrees (linked = old, nothing newer installed). If any part of that (unlink, a move, the link)
fails, every moved keg goes back and is relinked; before halting the run checks that `opt` points at an installed
keg and repairs it with `brew link` if not (`brew link` points `opt` at its keg before linking files). So a link
failure mid-rollback ends with a runnable `opt` link and a halt, not with Homebrew's linked metadata restored. Next the saved config and plist are written back, bytes and mode, wherever they differ, and checked by
hash. A restart happens only if the old version is not the one running, and only after the same idle gate as an
upgrade; busy or unreadable keeps the journal and reports `rollback_pending` for the next run (no listener at all
means nothing is in flight, so that restarts at once). A pending rollback waits at most 30 minutes
(`rollbackForceUnhealthyMs`) when the new version failed its probe or version check or never came up, otherwise 6 hours
(`rollbackForceMs`), counted from the first time it went pending, with an unreadable gate counted as busy. After that it
restarts to the old version anyway and logs `forced_rollback` (reason, waited, limit), shown as `forced` in the result.
The old version gets the same readiness probe. Moved kegs and the backup are deleted
only after all of that passed. The failed version is recorded and never retried automatically. A failed rollback,
or a changed config/plist, sets `halted`; every later run refuses until a person clears it.

**Probe and halt receipts.** Each failed attempt emits `probe_attempt_failed`. The journal persists completed
attempts as they happen, and the result carries the completed counts and attempts in `upgrade.probe` and
`upgrade.rollbackProbe`. An attempt records the result subtype and `is_error`, or `unparsable`, `timed_out`, `nonzero`
or `spawn_failed`. Error text comes from a single structured result event, including when a command exits nonzero.
It is redacted before truncation to 300 characters. If the event has no error text, a fixed description is used.
When rollback fails, `halted.commandError` in state and `commandError` in the `rollback_failed` log name the failed
command or check. For example, `rollback_not_running` identifies a listener/version failure, whereas
`rollback_probe_failed` carries the old version's probe report.

**Interruption.** A run that finds a journal (killed run, machine restart) never upgrades in that run. First it
checks that nothing of the dead run is still working: the recorded child (same PID and same start time, so a
reused PID does not count) and Homebrew's own lock on `var/homebrew/locks/<formula>.formula.lock`. While either is
alive it changes nothing (`command_still_running`); after 30 minutes it halts for a person (`orphan_command`).
Then: killed while `saving`, the partial backup is discarded; any later step, the rollback above runs and the
version is recorded as failed with `interrupted_at_<step>`; killed while rolling back, the rollback resumes with
its original reason. Dry-run mode only reports `interrupted_run_pending`.

**Unknown is never a definite answer.** A failed, timed-out or ambiguous observation is "unknown" and takes the
cautious path: no listener is believed only when `lsof` finds none AND a TCP connect to the port is refused (several
PIDs, odd output or a failing `lsof` are unknown, and a rollback then waits on the gate like for a busy hub); an
unreadable executable is unknown (at verify it is its own failure, `version_unreadable`, in the 30-minute class); a
live child PID whose start time cannot be read still counts as running; an unreadable Cellar or Homebrew lock counts
as held.

**One run at a time.** `run.lock` is held with a kernel `flock`: taking it is atomic, the kernel drops it when the
holder dies (no stale lock to reclaim, PID reuse cannot fake a holder), only the holder releases it, and the file
is never deleted.

**State.** `~/.config/tokenlayer/hubupdate-run/` (0700): `state.json` (0600, fsynced, atomic), `run.lock`,
`backups/<id>/`. To retry a failed version or clear a halt:
`bin/tokenlayer hubupdate clear --failed <version>` or `hubupdate clear --halt` (takes the lock, logs, and keeps a
`cleared` history in the state file).

**Target file.** Every hub-specific value (formula, launchd label, port, process name, config and plist paths,
hub URL, env file and key names, probe command, state dir, enable file, timings) has the live hub as default and
can be overridden from a JSON file, which is how the stand-in rehearsal ran the same code.

**Schedule.** The launchd template runs `run` every 30 minutes (`StartInterval` 1800), not at load.

## Lead deploy steps

1. On the M1, check that the updater is idle. It runs from the pinned release, not from a checkout. If
   `~/.config/tokenlayer/app/current/.tokenlayer-commit` is not the commit you need, run the
   [after-merge install](../../docs/after-merge-install.md), never a pin by hand: every pinned M1 job shares it.
   The install loads the updater even if you had stopped it (first run after 30 minutes), so pause it afterwards
   with `launchctl bootout "gui/$(id -u)/com.tokenlayer.hubupdate"`. Right before every such pause,
   `launchctl print "gui/$(id -u)/com.tokenlayer.hubupdate"` must say `state = not running`; if a run is going,
   wait for its end, since a pause can cut off an upgrade. Go on when
   `~/.config/tokenlayer/app/current/scripts/deploy/setup.sh drift m1` prints `ok    hubupdate`; on `DRIFT`, run that
   script with `hubupdate m1` and pause again. "Installed" below means `bin/tokenlayer` in `app/current`.
   Leave the CLIProxyAPI job running.
2. Read the halt and journal status from `~/.config/tokenlayer/hubupdate-run/state.json`. If an existing
   halted rollback has a journal, use the installed `bin/tokenlayer hubupdate clear --halt`, then run
   `bin/tokenlayer hubupdate run` once with the updater enabled to recover the journal. Require a
   `recovered` result and confirm the journal and halt are clear before editing the config. A recovery
   uses the saved config and plist and can restore their bytes. If recovery is pending or fails,
   resolve it before continuing.
3. Make a private backup of `/opt/homebrew/etc/cliproxyapi.conf` and stage a byte-for-byte copy beside the
   live file with its existing permissions and ownership. In the staged copy, merge the two values from
   [cliproxyapi-logging.yaml](cliproxyapi-logging.yaml) into the existing `observability.logs` mapping.
   Preserve the other keys and their indentation. Keep `debug` and `request-log` disabled. Apply the
   staged file by atomic rename while holding the updater's `run.lock` (also used by the Fable config
   writer), and only if the live file still matches the private backup. Keep the backup outside the repo.
   From the M1 checkout, the following commands stage the file and apply it under the lock.

   ```sh
   (
   set -eu
   cd "$HOME/Gits/tokenlayer"
   cfg=/opt/homebrew/etc/cliproxyapi.conf
   backup_dir=$(mktemp -d "$HOME/.config/tokenlayer/cliproxy-logging.XXXXXX")
   backup="$backup_dir/cliproxyapi.conf"
   stage=$(mktemp /opt/homebrew/etc/.cliproxyapi.conf.XXXXXX)
   cp -p "$cfg" "$stage"
   cp -p "$stage" "$backup"
   chmod 600 "$backup"
   vi -u NONE -i NONE -n -c 'set nobackup nowritebackup' "$stage"
   bun -e '
     import { readFileSync, renameSync } from "node:fs";
     import { isDeepStrictEqual } from "node:util";
     import { flockLock } from "./src/hubupdate/run";
     const [cfg, backup, stage, lock] = process.argv.slice(1);
     const release = flockLock(lock);
     if (!release) throw Error("Hub config lock is busy");
     try {
       const before = readFileSync(backup);
       if (!before.equals(readFileSync(cfg))) throw Error("Config changed while staging");
       let expected, candidate;
       try {
         expected = Bun.YAML.parse(before.toString());
         candidate = Bun.YAML.parse(readFileSync(stage, "utf8"));
         Object.assign(expected.observability.logs,
           Bun.YAML.parse(readFileSync("src/hubupdate/cliproxyapi-logging.yaml", "utf8")).observability.logs);
       } catch { throw Error("Invalid logging config"); }
       if (!isDeepStrictEqual(candidate, expected)) throw Error("Unexpected config changes");
       renameSync(stage, cfg);
     } finally { release(); }
   ' "$cfg" "$backup" "$stage" "$HOME/.config/tokenlayer/hubupdate-run/run.lock"
   )
   ```

   Stop if any command fails. Use a fresh staged copy if the live config changed while staging.
4. Verify CLIProxyAPI hot-reloaded by checking that `~/.cli-proxy-api/logs/main.log` appears and grows during
   normal traffic and that `launchctl list sh.brew.cliproxyapi` still shows the same PID. Verify mode and
   ownership of the config and keep the log directory private. If logging fails to activate, check
   `WRITABLE_PATH` and whether the service working directory has a writable `logs/`; those take priority
   over the configured auth directory. Check that the config and Homebrew plist hashes stay stable across
   normal hub traffic before opening the upgrade window.
5. Leave the failed candidate recorded until its retry is authorized. At that point use the installed
   `bin/tokenlayer hubupdate clear --failed <version>` if that version is recorded. Resume the schedule with
   `scripts/deploy/setup.sh hubupdate m1`. For a lead-controlled immediate attempt, run the installed
   `bin/tokenlayer hubupdate run` once while the schedule is still paused, then restore the schedule.

Both [8.0.80](https://github.com/router-for-me/CLIProxyAPI/blob/v8.0.80/internal/logging/global_logger.go#L187-L247)
and [8.1.12](https://github.com/router-for-me/CLIProxyAPI/blob/v8.1.12/internal/logging/global_logger.go#L204-L264)
rotate `main.log` at 10 MiB. Their directory cleaner prunes eligible `.log` and `.log.gz` files to 50 MiB on
enable and every minute, so usage can briefly exceed 50 MiB between passes. Both versions apply changes to these
settings on config reload ([8.0.80](https://github.com/router-for-me/CLIProxyAPI/blob/v8.0.80/internal/api/server_reload.go#L93-L100),
[8.1.12](https://github.com/router-for-me/CLIProxyAPI/blob/v8.1.12/internal/api/server_reload.go#L93-L100)).
Config is applied before the next upgrade snapshots it. The Homebrew plist requires no logging edits, and
the updater continues to check both files byte for byte.

**Restart facts (measured on a stand-in agent and read-only on the hub's agent).** `launchctl kickstart -k`
sends SIGTERM, then SIGKILL 5 s later (`exit timeout = 5` on both agents). Claude Code retries a refused
connection: a request that started while the port was closed succeeded once it reopened 8 s later; with the
port closed for good it gave up after about 3 minutes (`api_error: connection_failed`).

**Not done here: `server.shutdown-timeout`** (CLIProxyAPI >= 8.0.69, default 0 = close at once). A positive
value makes SIGTERM drain in-flight HTTP requests for that many seconds, then close. With the Homebrew plist's
5 s exit timeout, launchd sends SIGKILL at 5 s, so a value above about 4 s would be cut short. It would cover
requests that arrive between the last idle poll and SIGTERM; hijacked WebSocket connections are not drained.
