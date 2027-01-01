# Pinned installs

Most of tokenlayer's launchd jobs run from `~/.config/tokenlayer/app/current`; none runs from a git checkout.
Jev, usage and the M4 hub watchdog run bundles in `~/.config/tokenlayer/bin`, and ratchet-live runs its own
[snapshot](ratchet.md#the-snapshot-the-job-runs-from).
`current` is a symlink to `app/<sha>`, which holds the tree at one commit. A checkout, pull or branch switch in
`~/Gits/tokenlayer` never changes a running job.

## Install a commit

For the [after-merge install](after-merge-install.md) on both Macs, run this from the M1 so the installer queues for the shared heavy slot and reuses it through the last check.

```sh
heavy-run --lane tokenlayer-install -- bun scripts/after-merge-install.ts --commit <sha> --apply
```

### Pin a single Mac

From any checkout that has the commit (fetch first; the checkout's branch is never changed). The first line prints the
release to [roll back](#roll-back) to, so note it before you pin; on a new Mac it prints nothing:

```sh
readlink ~/.config/tokenlayer/app/current
scripts/deploy/setup.sh pin <sha> [--restart com.tokenlayer.ship ...]
```

The commit must be on `origin/main` (`git merge-base --is-ancestor`), so fetch first. An unmerged branch or PR head is
refused before anything is written: a pinned job runs with the hub management key and the writer login. For a
rehearsal only, `setup.sh pin <sha> --allow-unmerged` installs it anyway and prints a warning.

The install takes four steps:

1. `git archive <sha>` into `app/.staging-<sha>-<pid>`.
2. `bun install --production --frozen-lockfile` in that copy.
3. Write the `.tokenlayer-commit` marker and rename the copy to `app/<sha>`.
4. For a downgrade to a release without the log reader, stop ship and fold its journals before the flip.
   Flip `current` atomically, then restart each label given after `--restart`. Through `setup.sh pin`/`use`,
   `com.tokenlayer.drain` gets SIGTERM and a wait for its pass to end (see `docs/after-merge-install.md`).
   Other restarts use `launchctl kickstart -k`.

If a step before the flip fails, `current` is left as it was. The flip is never undone: when a restart fails, the new
release stays selected, and that job and the labels after it (drain is always last) may still run the old code. Fix the
cause and run the same command again, or roll back to the release you noted. The flip is for the whole Mac: scheduled jobs you did not name run the
new release from their next start, if they run from `current`. A pin does not touch the bundles or the snapshot: the after-merge install renews those of Jev, usage
and ratchet-live, and the watchdog's is [installed by hand](../src/watchdog/README.md). Pinning an
installed commit again only flips and restarts; it does not repair a changed `app/<sha>`.

## Roll back

Before going back, look in `~/.config/tokenlayer` on each Mac: `open` in `wake-memory.json` must be empty and
`wake-relaunch.json` must have no `pending`. Otherwise let those turns wake or wake them by hand first, because an older
wake job drops what it does not know when it saves. `relaunch.olderOpen` alone is not enough: it leaves out the turns the last relaunch cut.

On the M1, first look whether the older release knows T3's newer worktrees:

```sh
grep -c tokenlayer_repo_v2 ~/.config/tokenlayer/app/<full-sha>/src/lib/repo.ts
```

If that prints 0 or finds no file, stop the scheduled rollup before you go back. An older rollup stores tokens that
have moved to their repo under `Gits` again, and [a newer release does not repair that](repo-attribution.md). `disable`
keeps the job stopped after a login too.

```sh
launchctl disable gui/$(id -u)/com.tokenlayer.usage-daily
launchctl bootout gui/$(id -u)/com.tokenlayer.usage-daily
```

Go on only when this prints `disabled and gone`. If it prints nothing, stop the job again:

```sh
off=$(launchctl print-disabled gui/$(id -u)) && grep -Eq '"com.tokenlayer.usage-daily" => (disabled|true)' <<<"$off" &&
  jobs=$(launchctl list) && ! grep -Fq com.tokenlayer.usage-daily <<<"$jobs" &&
  ! launchctl print gui/$(id -u)/com.tokenlayer.usage-daily >/dev/null 2>&1 && echo 'disabled and gone'
```

On either Mac, run the following from the **newer checkout**, keeping the ship plist in place.
Stop any manual backfill first. The rollback command boots out `com.tokenlayer.ship`, confirms it is
gone, folds the configured ship state and default backfill journal under their locks, switches the
pin, then bootstraps ship. An old `use --restart` flips the pin before stopping ship and can lose
a reservation if the previous insert reached the store without a reply.

For a custom backfill state, run `bun src/ship/main.ts --fold-generations <statePath>` from the
newer checkout before rollback. Never discard a nonempty log.

```sh
scripts/deploy/setup.sh use <full-sha> --restart com.tokenlayer.ship
```

If bootout or folding fails, stop here. Correct the reported problem and rerun the same command.
For a mismatched log with no matching snapshot, follow [Journal recovery](telemetry.md#journal-recovery)
before retrying. A full pass with the old release or renaming the log can lose protection
against a file rewritten in the meantime. Never delete the log.
Without `--restart com.tokenlayer.ship`, a previously unloaded shipper stays stopped.
If bootstrap alone fails, the pin has already changed. Check the plist and retry the command
with `--restart com.tokenlayer.ship`. The printed installer rollback also stops and folds ship
before restoring its previous plist and again before switching the pin.

Leave the rollup stopped until a release that passes the check above is pinned again. The after-merge install then
starts it. By hand:

```sh
launchctl enable gui/$(id -u)/com.tokenlayer.usage-daily
scripts/deploy/setup.sh usage-daily
```

`use` refuses any commit without a complete `app/<sha>`. Old releases stay until someone deletes them.

## Move a job to app/current (once per job)

A kickstart does not re-read a plist, so the first move needs a reload. Back up the live plist,
repoint its paths, lint it and reload the job. Check the result with `setup.sh drift` (see below).

```sh
cp ~/Library/LaunchAgents/com.tokenlayer.<job>.plist ~/.config/tokenlayer/backups/
bun ~/.config/tokenlayer/app/current/scripts/deploy/pin.ts repoint ~/Library/LaunchAgents/com.tokenlayer.<job>.plist
plutil -lint ~/Library/LaunchAgents/com.tokenlayer.<job>.plist
launchctl bootout gui/$(id -u)/com.tokenlayer.<job>
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.tokenlayer.<job>.plist
```

For `<job>` = drain, a bare `bootout` can stop a pass mid-insert. Use `setup.sh ship m1`, which waits for the
pass and holds drain's spool lock through the reload. A quiet log does not show that drain is idle: a pass that
finds nothing logs nothing.

Before hub maintenance, setup checks ship and then drain. It skips absent jobs and confirms each
loaded job is gone after bootout. If launchd cannot report a job's state in three attempts, setup
stops before maintenance and tries to restart every job it unloaded.

`repoint` rewrites every plist string that names `~/Gits/tokenlayer`, a direct release directory
`~/.config/tokenlayer/app/<40-hex-sha>`, or a path inside either. It refuses a plist with no matches.
`setup.sh hub` and `setup.sh ship` render new plists against `app/current`. `pin` first: without one they fail half-way.

## Every job from the repo, and drift

`scripts/deploy/jobs.ts` lists every job, the Macs it runs on and the values its template needs. One renderer
serves all of these:

| Command | Jobs |
|---|---|
| `setup.sh hub` | clickhouse (M1; also writes its config and applies the schema) |
| `setup.sh ship m1` / `ship m4 <url>` | drain (M1) and ship (both) |
| `setup.sh <job>` | agy-quota, dashboard, fable, forecast, hubupdate, modelcheck, ratchet-live, steer, usage-daily (M1); jev, [wake](hub-answers.md) (both); usage (M4) |

Each renders the template, runs `plutil -lint`, then boots the job out and in. Values that stay out of this public
repo (the dashboard's `TOKENLAYER_DASHBOARD_LOGINS` and `TOKENLAYER_DASHBOARD_ORIGIN`, ratchet-live's `TOKENLAYER_RATCHET_OUTBOX`) come from the
environment, else from the installed plist; with neither, the install refuses. `setup.sh ratchet-live` leaves the
[snapshot](ratchet.md#the-snapshot-the-job-runs-from) that job runs from as it is.

```sh
scripts/deploy/setup.sh drift [m1|m4]   # read-only; the Mac defaults to TOKENLAYER_MACHINE in ship.env
```

`drift` parses each `~/Library/LaunchAgents/com.tokenlayer.*.plist` with `plutil` and compares it with what this
tree renders: key order, whitespace and comments are ignored, and every value must match. It prints `ok`, or
`DRIFT` with each differing path, and exits 1 on any drift. It also fails for a missing required job and for a
`com.tokenlayer.*` label with no template. A missing optional job (forecast, modelcheck, steer, wake or the M4 hub
watchdog) is not named, so exit 0 does not show that it is installed. Each path reads `differs`, `only-live` or `only-template`, and its
output is safe to log: nothing under `EnvironmentVariables` is ever printed, only key names; elsewhere a value is
shown only when it is a number, a boolean, a path or a bare `--flag` (so `--password=…` and other words in
`ProgramArguments` read as `differs` with no value); a dict or array on one side only is listed key by key. A label that is deliberately not from this repo goes in `~/.config/tokenlayer/drift-ignore`, one per line.

### Optional model and account check on M1

Modelcheck compares the Claude models in the latest and installed T3 nightlies with the hub's
`/v1/models` catalog. It alerts once per Jerusalem calendar day for each distinct set of missing
model IDs, including the short names `claude-haiku-4-5` and `claude-opus-4-5`.
Every 15 minutes it also reads the hub's accounts and alerts, once a day per account and reason, when:
- Claude refuses an ordinary model and the hub shows no successful inference since that refusal.
  ACCOUNT MAY BE REFUSED means the whole subscription may be affected. Check access, organisation status and billing.
  The hub usually reports one `payment_required` cooldown per refused model (HTTP 402, 403, low-credit 400
  or no code). A credential-wide timer also counts. Modelcheck estimates the start from the retry time
  minus 30 minutes and checks `last_inference_verified_at` for a later success. It alerts once that start is five
  minutes ago, and gives the latest such retry in Israel time. A model already on a longer timer stays silent until
  25 minutes before that timer ends (about 11.5 hours for a 12-hour one). Any other refused model still alerts.
  An ordinary HTTP 400 other than low credit leaves no timer at the hub, so this check stays silent.
  Fable alone and Cloudflare challenges do not trigger this alarm. With cooling off there is no timer
  and no refusal alarm. A sign-in alarm takes precedence, including a 401 or unauthorized error on an older hub.
- the provider refuses an account and it needs a new sign-in (any provider). While only the renewal is refused, the
  post says until when its sign-in still works;
- a Claude account has had no reading for 30 minutes while another Claude account is in use. Readings come
  from response headers, even on some errors. An account waiting its turn is quiet too. It is left out while all of this holds: the
  provider answered the Fable controller's last finished usage read of that account, at most 10 minutes ago (the
  controller reads every 5); the hub shows no error, cooldown or used-up window for it; and another Claude account that is
  healthy and in use has a higher hub priority and serves every model this one serves (the hub's
  `credentials/models` list, which leaves out excluded models). What cannot be read never silences the alarm.
  An account whose last reading says 99% or more of its week is used counts as full and is left out until its weekly reset passes.
  A restarted hub has no readings, so then the week last read by the Fable controller (`fable-switch.json`) decides.

The post names the account by its email, with the provider and short ID in brackets; `modelcheck.log` shows `[redacted]` in its
place. An account with no plain email keeps its provider and full ID. For a Claude sign-in alarm the post also gives the command
that signs it in. The owner runs it, on either Mac:

```sh
~/Gits/tokenlayer/scripts/signin someone@example.com   # or the short ID
~/Gits/tokenlayer/scripts/signin                       # lists the Claude accounts and which need a sign-in
```

It opens Claude's own page and waits for the owner to approve there, so no agent can finish it; it also refuses to start
outside a terminal. The hub ties the sign-in to that one account and refuses any other. An account the hub lists without an index
cannot be tied, so its post gives no command and sends it to the tokenlayer lead. When the hub has the approval but the result
cannot be seen, the screen says so instead of "not signed in". Afterwards it waits up to a minute for
an agent's request to be answered on the new sign-in, and says so when it saw none; it sends no request of its own. On the M4 it
runs on the M1 over `ssh -t m1` and opens the page in the M4's browser. It prints no key, token or sign-in code
(`src/signin/`). `claude auth login` signs in a Mac's own Claude Code, not the hub.

A read that fails is posted as `UNREADABLE`, once a day per source, with what could not be read, the step and what happened:

```
UNREADABLE: the newest T3 nightly on GitHub
Could not read the newest T3 nightly on GitHub (tag list): timed out after 30 s. The run before missed it too.
```

- The hub's model list, the hub's accounts and the version of the installed T3 are read on the Mac itself: the first failure is posted.
- The tag list and the two model lists on GitHub are posted when the next run misses the same source too. The first miss
  is only in `modelcheck.log`; a run that does not miss it clears it.
- What happened is a time limit, an exit code, an HTTP status or another fixed text, never the raw error message.
- The sources the last run missed are in `last-run-missed.json` in the state folder. When that file is absent (also at the
  first run after an install), damaged or cannot be written, one miss is enough for a post.
- Only one run works at a time (`run.lock` in the state folder). A second one, started by hand say, logs that, checks and
  posts nothing, and exits 2, because it has no answer. When the lock file cannot be opened, the log says so and the run goes on without it.
- When the run at work started more than 30 minutes ago, the second one posts `STUCK`, once a day, with that start time and the
  process that holds the lock. It still checks nothing and leaves the lock alone. When the lock file does not say who holds it and
  since when, only the log says so. Time counts by the Mac's clock, so a run that slept with its Mac, or a clock that was set forward,
  can raise the alarm too; nothing is stopped by it, and the next run that gets the lock checks as usual. launchd starts no second
  run beside its own, so a stuck run that launchd started itself is not reported until somebody starts one by hand.
- A miss is posted before it is recorded, so a run that is killed in between is not a lost alarm.

```
STUCK: the model check
The model check has been stuck since 25 Dec, 15:02 IST, and nothing was checked since: neither the models nor the hub's accounts.
Process 4711 on the Mac that runs this check is in the way. Once it has ended, the next run checks again.
```

`--git-timeout <seconds>` changes the 30 s limit of the tag list.

Once a day, at its first run from 07:30 Israel time, the same job posts the Codex threads of the last 24 hours that
ran past 40 turns or 2 working hours over their whole life (`src/modelcheck/codex-long.ts`). A turn is one prompt with
everything it set off. Working hours leave out every gap over 30 minutes between model calls. Each Mac and file
counts a running token total only the first time it appears. A limits refresh cannot make a thread active or
shorten a gap. Older lines with only last-call usage still count at each distinct timestamp. It reads only ClickHouse.
A day with none posts the heading with 0, so a day without a post means the job is broken. A Mac with no successful
shipping pass in the last 2 hours is named in the post. A failure is logged by its code only, retried on the next run and never changes
the model check's result. The day is marked done before the post; if a failed post cannot be unmarked, the log says so
and that day has no post. `bun src/modelcheck/codex-long.ts` prints the list without posting it.

The same job posts `API CREDIT` before a free API credit is lost (`src/modelcheck/api-credits.ts`): it ends within 7 days with
more than half left, nothing was spent in its first 7 days (said only from a fresh count), or one of its keys ends within 7 days or has ended. Each is posted
once for good; `api-credits-posted` in the state folder holds what was. It reads only files on this Mac.

Replace `<path>` with the outbox file path. Later installs reuse the value from the installed plist.

```sh
TOKENLAYER_MODELCHECK_OUTBOX=<path> scripts/deploy/setup.sh modelcheck
```
