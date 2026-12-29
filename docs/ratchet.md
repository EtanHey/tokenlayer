Add a schema-1 row to `ratchet/rows.json`. Commands exit nonzero on failure; numeric measurements print a finite last line. `real` rows include bug/fix SHAs. CI publishes the main-versus-PR table, including report-only M1 rows.

PR CI archives `ratchet/` and the benchmark from the merge commit's first parent into a separate temporary directory. Its table, policy guard, and measurement scripts judge the candidate source. Editing the PR's judge/measurement files cannot disable that gate. Row removal, looser ceilings/regression bands, command/metric/runner/direction/kind changes, and changed provenance require **both** the `ratchet-change` label and the exact `ratchet-change: <id> <field>=<JSON value> ...` line printed by the guard in the PR body (`ratchet-change: <id> removed` for removal). Ordinary improvements need no exception.

The measured source tree is exported with `git archive --output` into a separate
scratch directory, then extracted from disk. Archive size is not bounded by
Node's stdout buffer. Both Git and tar failures fail the job; the transport,
measured checkout and workflow's trusted judge directory are removed on exit.
No assets or tracked source paths are excluded, and the measured commit's own
Git index, bytes, symlinks and executable modes are retained.

For the first PR against the buffered judge at `b866396`, the workflow uses
isolated Python (`-I`) to migrate only the archive/export operation in the
archived trusted table. SHA-256 pins cover the complete input and result; all
other table bytes and every base policy, guard, runner and threshold remain
unchanged. An unknown buffered table is refused. Once base adopts the disk
transport, it runs unchanged. The workflow never imports a candidate migration
helper. `python3 scripts/test-ratchet-archive.py` exercises the actual CI shell
with an oversized fixture in both states, fault cleanup, source parity and
policy rejection; its dependency-free fixture stubs only `bun install`.

### What a push starts

| Workflow | Push of a PR | Push to `main` |
|---|---|---|
| `ci.yml` (`CI`) | 7 machines at once, then `ci` | the same, then `raise-floor` |
| `test.yml` (`test`) | nothing | 2 machines: `test-parallel` and `test-serial` |

A PR runs its unit suite once, in the three `suite-pr-*` jobs. Until 27 December 2026 `test.yml` ran it a second time.
**These things no longer run on a PR, only on `main` after the merge:**

- **The check for leftover folders.** `scripts/test-temp-cleanup.ts` gives the tests an empty temporary folder and is
  red when anything is left in it. The runner in `ci.yml` does not look. A test that leaves a folder behind now shows as
  a red `test` run on `main`, with the names after `leftover=`. The run belongs to one push, so it points at one merge.
  To check a branch by hand, commit and run `bun scripts/test-temp-cleanup.ts parallel` or `serial`; this is a full
  suite run.
- **The suite with ClickHouse prewarming on.** `ci.yml` turns it off (`TOKENLAYER_CH_PREWARM=0`); the tests of the
  prewarming itself run in both.
- **The suite with its temporary folder outside the repository.** `ci.yml` uses `.local` inside the checkout.
- **The suite with its checkouts in memory,** where the job stops at 4 GiB in use.
- **The smallest pass counts.** `scripts/test-temp-cleanup.ts` is red under 1000 passes in the parallel group or under
  100 in the serial group. The runner in `ci.yml` has no such minimum.
- **A second try.** A test that fails only now and then had two chances to show up on each push, and has one now.

`test-serial` keeps the whole serial group on one machine, because nobody waits for it on `main`.

### The jobs of a CI run

`ci` is the only check that `main` requires. It runs always and is green only when every other job ended with
exactly `success`; failed, cancelled, skipped, missing and unreadable are red. A PR whose base is not `main` gets
`ci (base is not main)` instead: its judge is that base's, and moving the PR to `main` must not carry the result over.

**One run per push.** Opening, reopening or pushing to a PR starts CI. Adding a size label or editing the review
record leaves the suites running. A second push can still cancel them and leave a red `ci` on the earlier run.
Keep `if: always()` because GitHub treats a skipped required check as passing.

After the five jobs succeed and before checkout, `ci` reads the current labels and body from GitHub. It fails
if GitHub doesn't answer after three tries or returns a different head. Only `ci` gets pull request read access.
If the disclosure was wrong, fix the label or the exact line and choose **Re-run failed jobs** or run
`gh run rerun <run> --failed` with the run ID. When only the judge failed, only `ci` runs again on the PR.
[GitHub retains outputs from jobs it skips on rerun](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs).
The judge checks the four saved suite records and the record of the measured rows against the same commits before using them.

**A rerun of `ci` alone measures nothing again.** When a row was missing or a timed row looks like noise, run the job
`property` again, from its page or with `gh run rerun --job <job ID>`. `ci` follows by itself. The red line of a
missing row says which job measured it.

The check covers the disclosure at read time. Previously, removing either part started another run. Now even
removing it after green leaves the check green. A reviewer can notice the removal, and the next PR run reads
the changes. The push to main compares main with itself and won't catch a missing disclosure.

**After changing the base to main, take main in and push.** Changing the base alone no longer starts a run.
The job name selects `ci` only for a push to main or a PR with `github.base_ref == 'main'`. A stacked PR's
green check therefore cannot satisfy main's requirement. Without a qualifying `ci` the merge stays blocked.

Do not add an early check named `ci` while the suites run. PR #455 tested three alternatives. A first job that is also
named `ci`, whether it fails or is cancelled, counts beside the real one, and the PR stays `BLOCKED` after a green
result. A check made through the API needs a write right, waited 2 minutes for a machine, landed among the checks of
another workflow and stays pending until something ends it.

| Job | What it runs |
|---|---|
| `property` | The 300-trial property suite, the regressions of the judge and the workflow, and last every row that needs nothing from the suites, on both trees, on this one machine |
| `suite-main-parallel`, `suite-main-browser`, `suite-main-serial` | One phase each of the unit suite on `main`'s tree |
| `suite-pr-parallel`, `suite-pr-browser`, `suite-pr-serial` | The same on the PR's tree. `suite-pr-serial` runs `tsc` first. |
| `ci`, after all of them | First that each job above succeeded, then the judge, with the suites' three rows and the values that `property` measured |

There are only two stages, because every stage waits for a free machine again when many PRs run at once. "Main" is the
commit that GitHub merged the PR into (the first parent of the merge commit), which is the same for every job of a run.

The files in `ratchet/ci-unit-serial-files.json` must have a machine to themselves, one after another. Two machines
per tree share them: `browser` runs `tests/dashboard/tools-render.test.ts`, about half of the group's time, and
`serial-rest` runs every other one. The runner makes the phases from the tree's own list of test files, so a new file
is in exactly one: `parallel`, or `serial-rest` once it is in that JSON file. A phase is cut off after 320 s, and a
cut-off phase is red. From 75% of that the run shows a warning for the PR's tree; from 80% its summary names the phase.

The six suite jobs use the base's runner, `ci-unit-suite.mjs parallel`, `browser` or `serial-rest`. Each prints its result (commit,
side, phase, passed count, and passed and skipped tests per file) into its own job output. In the job `ci` the
same runner takes the three results of a tree instead of running it, lists the tree's test files itself, and accepts
only results that together hold exactly those files. A failed suite on `main` stays "main is red". A result that is
missing, malformed or about another commit fails the job before the judge starts (`ci-unit-suite.mjs check`). After a
red job the judge does not run: the red job's own log names the failed tests, and a warning says when `main`'s suite
is red as well.

**Who can write a result.** GitHub ties a job output to the job that set it. `main`'s three jobs check out `main` and run
the base's runner, so no code of the PR runs on the machine that makes `main`'s number. Artifacts and caches are not
used for results: any job of a run can write those. As before, a PR can change `.github/workflows/ci.yml` itself, so
workflow changes need review.

**PRs with an older base.** The event's `base.sha` can lag behind the base GitHub merged into. Using it for policy
would charge the PR for limits already raised on the base. The judge, rows, trusted files, suite runner and baseline
measurements all use the first parent of this run's merge commit. The judge resolves `github.sha^1` locally.
Both sides of the suite read that parent through the API before checkout. A push to main uses `github.sha` itself.

GitHub builds `refs/pull/N/merge` with the target first and the PR head second, even for a fork or a head
that is itself a merge. [Conflicts prevent a pull_request run](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request).
After a base change, GitHub can still run the merge into the old branch. For PRs targeting main, `ci` checks
immediately after checkout that the first parent lies on main's first-parent history before loading policy.
A stacked branch can become an ancestor through a merge without ever being main's head. If the check fails,
merge main into the PR and push. Rerunning keeps the same merge commit.

A stacked PR uses its target branch's judge. Its check is named `ci (base is not main)`, so moving it to main
requires a fresh `ci` result. If that branch predates phases, the six suite jobs say so and leave both suites
to run in sequence in `ci`.

The judge is the base's and the workflow is the merge's, so the two can differ in age. Each pairing ends in a verdict
about every test file:

| Judge (base) | Workflow (merge) | The serial group | Verdict |
|---|---|---|---|
| two serial machines | two serial machines | `browser` and `serial-rest` | needs both results of both trees |
| one serial phase | two serial machines | the job `suite-*-serial` runs all of it as `serial`; `suite-*-browser` says so and hands nothing over | the old judge gets that result as `serial` |
| two serial machines | one serial machine | the runner still knows `serial` | takes the whole result; a whole one beside a half is refused |
| before phases | either | `ci` runs both suites itself | nothing is handed over |

**The other rows.** `property` ends with the base's judge, called as `table.mjs measure <record file>`. It measures
`main`, then the PR, one command after another, and ingest alternates between them. So each timed row still
compares two trees on one machine, with no suite beside it. The values go to `ci` in the job output, together with the base commit, the
measured commit, the PR's commit and the hash of the PR's `ratchet/rows.json`. A row that failed to measure is `null`
there and is judged like any missing measurement. If the measuring itself stops, `property` is red.

The judge gets that record in `RATCHET_ROWS_RECORD`. One that is missing, cut short, over 16,000 bytes, about another
commit or rows file, or that has a row too few or too many or a value that the measuring cannot make (a negative
number, a speed of 0), stops it with one sentence. It never counts as a red `main`, and
nothing is measured again. Without the variable, as in a local run, `table.mjs` measures everything itself.

A base from before this has a judge that measures every row in `ci`. `property` says so and hands nothing over. For
such a base `ci` still installs the packages and ClickHouse.

Unlike the suites of `main`, `main`'s numbers for these rows come from a machine on which the PR's code has already run.
That was so in `ci` too: the package install came first there, and now the property suite does as well. The checks on
the record find mistakes. They do not stop code that makes up a likely number.

First-adoption boundary: base `e1cd4224f3d6adc84f46c899cf043f5702104667` predates this guard. Only that SHA runs its own trusted legacy measurements and then the new candidate judge; that reviewed bootstrap cannot prove the new guard's trust until merged. Every later base must supply the guard; there is no generic fallback. Workflow changes still require review; the lead must separately require this check in branch protection.

Bun and ClickHouse on PATH are required. Under Node, the runner looks up Bun once per batch of rows that includes direct `bun` commands. It skips relative and empty PATH entries, so a tree under measurement can never supply its own `bun`, and it skips any `bun` linked to the vite-plus executable `vp`. If no usable Bun remains, direct Bun rows report missing measurements and independent rows still run. The baseline install still requires Bun before measurements begin.

Unit-test count must be at least main's passing count, so removed/skipped tests reduce it. Integration tests must execute without skips.

Throughput uses a trusted median-of-five benchmark on both source trees: >=15 MB/s and >=75% of main. After a green main push, a separate read-only job puts a raised floor, `max(existing floor, floor(0.8 * median * 100) / 100)`, in its job summary as a diff. It commits nothing: apply the diff with a normal PR. Nonfinite medians are refused. The M1 floor remains 20 MB/s, report-only until R1.

Local: `RATCHET_BASE_REF=origin/main node /path/to/trusted/ratchet/table.mjs ratchet/rows.json`. Approved migrations also need a saved PR event in `GITHUB_EVENT_PATH`; omit it to verify fail-closed behavior. Main push runs compare main against itself, since PR policy was checked before merge.

R1 numeric max rows may specify `allowance` (absolute units), `growth` (fraction of main), or both; the budget is main plus the smaller allowance. Missing main measurements fail. All changes to these fields on existing rows require the existing `ratchet-change` label and exact per-row disclosure; they cannot silently relax a ceiling.

The trusted base archives its R1 harness and fixtures, then imports each source tree's serializers, shipper and schema. Policy is checked against the PR base; measurements use the first parent of the merge commit, on a stack the target branch ([why](#the-jobs-of-a-ci-run)). A push to main compares with itself. One run-scoped receipt per tree shares the expensive replay across rows and never reuses a previous invocation.

The replay generates 50,000 deterministic lines and verifies every row through FINAL. The judge samples `ship-ingest-rows-s` using five alternating base/PR pairs through the same trusted harness, comparing the two medians and printing all ten samples. Each sample includes production parsing, batching and confirmed inserts at unlimited replay rate. `--ingest-sample` never reuses a receipt. A PR whose median is below 75% of the base's fails. Append-to-FINAL lag is one observed replay per tree.

Numeric CI rows may set `reportOnly: true`: they still run, display main/PR values, budget and delta, and show REPORT ONLY without gating on the threshold. Missing/failed measurements still fail. Changing this flag on an existing row requires the same exact disclosure and label as other policy changes. Use report-only CI wall times alongside `runner: m1` twins until deployment activates hardware measurements; CI still reports M1 rows as pending deploy.

Queries have two warmups plus 20 timed requests (nearest-rank p95). After OPTIMIZE and stopping background merges, the harness also runs each golden query with the query cache disabled, one thread and fixed block size. It flushes logs and identifies exactly one QueryFinish by a unique log comment, yielding `<query>-read_rows`, `-read_bytes`, `-result_rows`, `-result_bytes` and `-memory_usage`. Query row policy should use `growth: 0.02` (memory: `0.05`); memory allocation can vary slightly. The harness emits `session-active-parts`, `ship-insert-batches`, and `ship-insert-batch-<n>-rows` for deterministic ingest budgets. Storage remains active bytes_on_disk after OPTIMIZE scaled to 10k rows. In CI each phase of a suite is cut off after 320 seconds; the jobs have limits of their own (`timeout-minutes` in `ci.yml`).

M1 rows are report-only until deployment; `bun ratchet/live.ts <row-id>` reads local credentials without printing them. Cache ratio is read tokens divided by total creation tokens (W5m + W1h); w1h share uses the raw one-hour creation breakdown. Both read `FINAL` per partition, like `ch_live_query_p95_ms` below. Both leave out events dated more than five minutes ahead. Unknown/zero-denominator telemetry fails the probe, and so does an empty answer: it is MISSING, never 0. Live ship lag is, per machine, the p95 of first ingest minus event time over events written in the last hour, and the worst machine is reported; 1970-dated imports, history replays and generation replays do not count, an event up to five minutes ahead of the M1 clock counts as on time (0), one that landed further ahead never counts, and no live events reads 0 (a shipper that stops trips the row once its backlog lands). A shipper that stops and never restarts lands nothing, so `ship_heartbeat_age_s_m1` and `_m4` read the age of each Mac's newest `tokenlayer.ship_heartbeat` row by the server's clock (`ingested_at`); the ship daemon writes one row a minute, and at once when a pass's error class changes (`src/ship/heartbeat.ts`). Ceiling 900 s; no heartbeat at all is MISSING. The M4 row first asks the M4 over the same ssh probe as `usage_json_age_s`: asleep or off the tailnet prints `skip`, and so does a wake under 300 s ago with no heartbeat since, so a dead shipper on an awake M4 posts one FAIL and sleep never clears or re-posts it. A `--backfill` run never beats. `usage_json_age_s` reads the M4's `usage.json` over `ssh macbook-pro`; an asleep or offline M4, or one that woke under 180 s ago with no post-wake snapshot, prints `skip` and the scheduler holds the row's state. `ch_live_query_p95_ms` times a 1-day `FINAL` query with `do_not_merge_across_partitions_select_final=1`: without it `FINAL` cannot prune by `ts` and reads the whole table (see `ratchet/live-sql.ts`). `v_session_events_context` and the archaeology `existing.sql` export read `session_events FINAL` the same way. `jev_unreconciled_24h` counts Jev reservations with no reconciliation 15 min after reservation, over the last day (ceiling 0; see docs/jev.md). No M1 values are claimed by CI.

### Live rows on a schedule (M1)

`com.tokenlayer.ratchet-live` runs every `bun ratchet/live.ts <id>` row every 15 min (`ratchet/live-schedule.ts`).
A row that turns red appends one line to the orc outbox, `### tokenlayer-ratchet → @tokenlayer-lead @orc — <time> FAIL <row>: value <v>, threshold <limit>`,
and one `cleared` line when it turns green again; nothing while it stays the same or while a probe prints `skip`. State: `~/.config/tokenlayer/ratchet-live-state.json`.
Rows that cannot be measured are a state of their own (next section), and several of them share one line.
`TOKENLAYER_RATCHET_OUTBOX` is required; `TOKENLAYER_RATCHET_OVERRIDE='{"row": value}'` forces values, or what a probe prints as JSON, for a proof run (lines say `(override)`).
`ch_live_query_p95_ms` posts only on its second failing run in a row (below), so forcing it red takes two runs.

#### Rows that cannot be measured

On 26 December 2026 the M1 was overloaded (load about 96). Eleven rows could not be measured and one was over its limit:
twelve `FAIL` lines at once, ten `cleared` lines 23 minutes later. That night now gives two lines, the real alarm first,
and then one:

```
FAIL <row>: value 101, threshold ≤ 100 ms
FAIL 11 rows could not be measured: <row>, <row>, …; load 96.0
cleared 10 rows, measured again and good: <row>, <row>, …; load 8.2; still not measured: <row>
```

- **Several is three** (`SEVERAL` in `ratchet/live-schedule.ts`). When three or more rows are missing in a run, all that
  went missing in that run share one line; when three or more were missing before a run, all that come back good share
  one. One broken probe takes two rows with it (both hub latencies, a Mac's two heartbeats), and two lines bury nothing.
  Three have a cause in common. With one or two missing rows, or only one piece of news, each row has its own line, with
  its limit: `FAIL <row>: value MISSING, threshold <limit>`. Hub and heartbeat probes can append the reason on either line.
- `load` is the Mac's 1-minute load, read after each row; the line has the highest one read after the rows it names.
- If other rows were missing already, the line says `2 more rows could not be measured, 6 in all: …`.
- A row that was measured and is over its limit always has its own line, above the shared one.

What is posted for each pair of states. "Own" is a line that names only that row, "shared" is the shared line, or an own
line when there are not several:

| last posted ↓, this run → | good | over its limit | missing | `skip` |
|---|---|---|---|---|
| good (or a new row) | nothing | own `FAIL` | shared `FAIL` | nothing |
| over its limit | own `cleared` | nothing | shared `FAIL`, which adds `over the limit when last measured: <row>` | nothing |
| missing, good before | shared `cleared` | own `FAIL` | nothing | nothing |
| missing, over its limit before | own `cleared` | own `FAIL` | nothing | nothing |

A row taken out of `ratchet/rows.json`, or renamed, while its alarm is open posts `cleared <row>: no longer checked`: it
closes the alarm and does not say the row is good. Under a new name, or when it returns, the row starts as good.

So whoever reads only the lines knows the state of every row after each run. The one exception is
`ch_live_query_p95_ms`, whose first failing run is only in the log. The states in the state file are `pass`, `fail`,
`missing`, `fail, missing` and `unknown` (after a damaged file, below). A file without a `version` is from before this rule, when `fail` meant either kind of
failure. It is read as missing: still missing posts nothing (its `FAIL` is open already), good posts `cleared`, and over
its limit posts an own `FAIL`, at worst a second time. `fail` in the job's log line has all rows that are not good,
missing ones included.

The new state is saved together with its lines (`unsent`) before they are appended to the outbox, and without them after.
A run that was killed in between, or could not write the outbox, leaves them there: the next run posts those the outbox
does not have yet, with their old time, and then its own. A line may be repeated if the kill came in the middle of the
append, or if the outbox was emptied before the next run. If lines are waiting and the outbox is there but cannot be read,
the run cannot tell which of them it has already. It adds its own lines to `unsent`, saves, posts nothing and exits 1; the
first run that can read the outbox posts all that is missing there, in order, with the old times. While it cannot be read,
`updated_at` keeps the time of the last run that could, so an alarm of a run that could not save is still found later
(after the clock was set back: its own time, if that is earlier). With no line waiting, a run still appends to an outbox
that it can write and not read; the first run that can read it may then tell a row that failed meanwhile once more.
Nothing limits the list: it grows by the lines of each change of state, not by runs without news. If the state cannot be
saved, the job fails, and of its new lines only `FAIL` is posted; that may repeat at every run. `cleared` waits for a run
that can save: a row whose end was told but not saved would fail again unheard. The next run also reads the outbox for a
`FAIL` newer than the state, and then tells how that row is. `ch_live_query_p95_ms`, which cannot count two runs without a
saved state, posts nothing. A power cut is not covered (nothing is flushed to the disk by force).

Before rolling `ratchet-live` back to a job whose state file has no `version`, post by hand those lines under `unsent` in
`ratchet-live-state.json` that the outbox does not have yet: the old job drops them. It also posts a second `FAIL` for a
row that was missing already. After the rollback, compare the `fail` list in the job log with the open alarms.
The old job can leave the `ch_live_query_p95_ms` alarm open after recovery.
A rollback to the version before the store's clock counts a reading by that clock still under `waiting` together with the
next one by the old clock: remove nothing, but check the first `ch_live_query_p95_ms` line after the rollback by hand.
An old job reads the rest of a newer file. It drops `causes` and `unreadable`, so it is quiet again in the cases below, and
posts a row that is `unknown` when it next measures it, on a line of its own.

#### A quiet job means that it measured and that all is well

Four things once kept it quiet without that being so. What the owner sees now:

- **An alarm turns into another one on the same row.** A row whose one `fail` can mean things that call for different
  actions also gives its cause, a word from a fixed list (`CAUSES` in `ratchet/live-schedule.ts`), kept under `causes` in
  the state file. A new cause posts one more `FAIL`; the same cause with other numbers posts nothing. `claude_burn_2h` has
  `under`, `over` and `no target`. `hub_tells_the_truth` has a set: which answer the accounts call for, and for each Mac
  its wake job or its threads. Its line lists every fault, so the last one is the whole truth, also when one of two ends.
  A fault ends when its own Mac was read and is well, also while the other one sleeps: `cleared hub_tells_the_truth: nothing
  is wrong where the job could look (the M4 is not reachable)`. A Mac that cannot be looked at does not end its own fault: a
  line posted meanwhile says `not looked at now, still open: M4 threads`. An alarm that is open when this version is
  installed has no cause yet and is posted once more.
- **The state file is damaged:** not JSON, or a value in it of a kind this job never writes. The job measures and posts as
  always. One `NOTE the alarm job's saved state was damaged (kept as ratchet-live-state.json.damaged): …` says so, once; it
  opens no alarm, so nothing clears it. Every row is `unknown` then and is posted when it is next measured, good ones in one
  `cleared` line, because an alarm of theirs may have been open; an alarm that was open is posted a second time. The next
  damaged file replaces the copy. Whole lines in the list `unsent` that have the shape of a line this job writes are posted
  from the damaged text; one that is cut off is lost, and nothing else in the file is ever posted. `ch_live_query_p95_ms`
  still needs two failing runs: the first after the damage counts as the first of two.
  A damaged file that also cannot be replaced (a full disk, say) is found again by every run. The `NOTE` then comes once a day,
  read back from the outbox, and apart from it only rows that fail are posted, at every run. The job exits 1 each time.
- **An answer cannot be read.** Not the same as `skip`, which means that there is nothing to measure (the M4 sleeps, T3 is
  closed) and holds the row for as long as that lasts. A probe that got an answer that says nothing prints
  `{"value": "skip", "unreadable": "<why>"}`. The row is held, with the reason in the log, and when that has lasted 60 minutes
  and at least five runs in a row it is missing: `FAIL <row>: value MISSING, threshold <limit>; <why>, for 60 min`. A provider
  that refuses or a hub that restarts is over in minutes, and two readings with a sleeping Mac or a corrected clock between
  them prove no hour. A readable run, or a `skip`, starts both again.
- **ssh to the M4 is refused or cut off.** The grace after a wake is given only when the M4's own clock is in the answer.
  A refused key or broken command makes `usage_json_age_s` and `ship_heartbeat_age_s_m4` missing at once.
  If the age probe stops ssh at 13 seconds, it counts as unreadable and posts after five consecutive runs over at least
  60 minutes. When ssh itself reports that the M4 is unreachable, the row stays quiet. `hub_tells_the_truth` treats a
  broken probe as unreadable. `ship_heartbeat_failing_m4` stays held because the age row raises the alarm.

`claude_burn_2h` catches an idle Claude week (whatever is left at the weekly reset is lost) and a week burnt too fast.
It reads the hub's own `anthropic-ratelimit-unified-7d-utilization` and `-7d-reset` in `proxy_usage.ratelimit`
(fractions; `7d_oi`, the separate Fable quota, is not counted): per account, the last reading before the window, then
the max per quota cycle and 15-minute bucket, counted back from now so the last hour starts on a bucket edge. A reset inside a bucket retains both cycles in reset order. The week used is each
account's rises summed over accounts (a new weekly cycle that began in the window counts its use; one that began
earlier counts only the rise after its first reading). No request at all reads 0%/h.

The target is not a constant. Every run computes it from the in-use account (the latest reading):
`target %/h = (week % left − reserve %) / hours until that account's weekly reset`, 0 at or under the reserve.
A reset that has passed with no reading since is a new week: 100% left until the next weekly reset.
The reserve is orc's, `reserve_pct` in `~/.config/tokenlayer/burn-target.json` (`TOKENLAYER_BURN_TARGET` overrides
the path; other keys, like the old `pct_per_hour` and `until`, are not read):

```json
{"reserve_pct": 8, "set_by": "orc"}
```

No file or no `reserve_pct`: the default 8, and every line says the default is in use. A malformed file, or a
`reserve_pct` outside 0 to under 100, is a broken probe (FAIL, value MISSING). No Claude reading in 8 days gives no
target and fails. The row fails when the last 2 h ran under half the target, or the last hour over twice it.
No quiet hours. Its posts read in words, times in Israel time with IST/IDT:
`FAIL claude_burn_2h: under half the target: Claude ran 0%/h for the last 2 h and 0%/h for the last hour against a 1%/h
target (alarm under 0.5%/h for 2 h or over 2%/h for 1 h); target = (45% of the week left − 8% reserve) / 37 h until the
reset Sat 03:00 IST`. A probe judges against its own threshold by printing `{"value", "threshold", "say"}` as its last
line; `threshold: null` means report only. A probe that judges two sides adds `"fail"`, which decides the row, and `"cause"`.
Without `threshold` and `fail` the row's own ceiling judges, and `say` follows `value <v>, threshold <limit>; ` in the post.
A last line that starts with `{` but is not valid JSON is MISSING for that row only; the line itself is not logged.

`ch_live_query_p95_ms` judges the store, by the store's own clock: `elapsed_ns` in the `X-ClickHouse-Summary` header of
each answer. The probe timed the whole trip by its own clock before, so on a busy Mac its own wait for a processor
counted as query time. On 26 December 2026 it failed three runs in a row (355.7, 441.8 and 276.7 ms); during the third,
the same query from an ordinary shell had 95 of 100 answers under 122 ms. That the wait was the cause is likely, not
proven, so the line says both numbers.

- **What the header covers** (measured on 26.10): from the request being there to the whole result being ready. A
  client that reads slowly does not count: an answer left unread for 1.5 s still said 19 ms, while `query_duration_ms`
  in `system.query_log` said 1,568. It needs `wait_end_of_query=1`, which `src/lib/clickhouse.ts` always sets; without
  it the header goes out with the first block and said 305 of 917 ms. A request that arrives in pieces would count, but
  the probe's arrives in one.
- **No header, or one that cannot be read, in any of the 20 answers is `MISSING`**, never the other clock. So is an
  answer that is not the query's result, one or more lines of a session and its count: an error can come with status 200.
- **What this row cannot see:** a slow way to the store. That is a busy Mac, a store too busy to take up a connection, or
  a slow answer on its way back, and the dashboard would feel all three. The line says it beside the value
  (`20 trips took up to 277 ms here`, the slowest of the 20 by the probe's own clock), but only trips so slow that the
  20 do not fit in `timeout_s` fail the row, as `MISSING`.
- **The job's own time has its own row, `ch_live_query_trip_p95_ms`:** the second slowest of 20 more trips of the same
  query, by the job's own clock. It is report only. Limit 5 s: over ten times the worst reading of 26 December, so it
  marks a job that is starved and not one that is merely busy. Nothing posts it, so a slow way to the store is seen
  only by whoever reads the log.

A live row with `reportOnly: true` in `ratchet/rows.json` is only in the job's log, under `say`, at every run: `value
302.2, threshold ≤ 5000 ms; load 24.5; report only`, with `over the limit` when it is, and `value MISSING` when there is
no reading. It has no state, never fails or posts, and is not counted when several rows are missing.

The line also says what else was going on (`ratchet/live-moment.ts`), for example
`FAIL ch_live_query_p95_ms: value 271.4, threshold ≤ 250 ms; 20 trips took up to 290 ms here; load 19.2; at most 2
merges at once (3.4 GB); at most 3 other queries at once, the longest 12.4 s (Insert)`. It reads the Mac's 1-minute load, `system.merges` and
`system.processes` before the first of the 20 runs, between runs and after the last, never during one, and prints the
most seen at any reading. Its own queries share a query id prefix and are left out; query text is never read. A failed
reading leaves the number alone and is named: `merges not read (no right)`, `(timed out)` or `(failed)`, or
`(read 18 of 21 times)`. All readings of one table may take a second together; the one that uses it up is cut off, is
that table's last, and is given a second to end on the server before the next run. That adds 4 s at most, so the row's
`timeout_s` is 35: the 30 s the runs always had, those 4 s, and 1 s for timers that fire late. Something that starts and ends inside one run is not seen. Green runs keep their number and
line in the job's log, to compare a red one with.

This row, and only this one, posts when two runs in a row fail (`TWICE` in `ratchet/live-schedule.ts`). The p95 of 20
reads is the second slowest, so two reads hit by a busy moment fail a run: on 25 December 2026 five such alarms were
posted while the query was fine (still by the probe's own clock), and four of them were gone at the next run. The limit
is still 250 ms.

- The first failing run posts nothing. Its value and moment are in the job's log, ending in `not posted: posts if the
  next run fails too`, and the state file keeps the value under `waiting`; the row itself stays `pass` there.
- The second one posts, with both values: `FAIL ch_live_query_p95_ms: value 480, …; the run before: 504`. With a run
  every 15 min a lasting slowdown is posted 15 to 30 min after it starts, plus the time the job itself takes.
- A good run ends the wait without a word. After a posted `FAIL` one good run posts `cleared`.
- A run that could not measure (`MISSING`) counts as a failing one, because a query too slow for `timeout_s` gives no
  number. So ClickHouse being away also posts on this row's second run; the other rows that read it post at once.
  If a shared line is posted in that first run, this row is named in it, does not wait, and clears with the others.
- A query that is slow only now and then, never in two runs in a row, is not posted. The log has every value.
- A state file from before the store's clock (`version` under 3) can hold a slow run by the old clock under `waiting`. It
  is dropped, so it is not the first of two; a run that could not measure (`null`) is kept. An alarm the old clock posted
  ends with `cleared` at the first good run.

`hub_refuses_with_room` catches the hub refusing a model although an account has room, as after an early weekly reset
that nothing cleared. Value: Claude account and model pairs in a quota cooldown while a live usage read shows room.
Ceiling 0. It reads the hub's own credential list and never the switch daemon's state file, because a dead daemon is
one of the failures it is for. It reads usage once for each account that holds such a cooldown, and not at all when
none does. A cooldown that ends within 10 minutes, a stated reason other than quota, and an account that is switched
off (by its flag or by its status alone) do not
count; a cooldown of the whole account (the hub calls it `credential_quota`) counts once. "Room" means the five-hour window, the shared week and any other
account-wide limit are all under 99% (the provider reports whole percents, and the switch calls 99% spent). A model
with its own weekly limit (Fable) needs room there too, and that limit never holds back another model. A window
that has not begun (exactly 0% and no reset time) has room, by the same rule as the switch daemon's. An unreadable
cooldown (one without a reason included) or usage read makes the answer unreadable (missing after an hour, above), unless
another reading already proves a refusal. So does a list without any Claude account; when all are switched off it is zero. An
unreadable credential list fails the probe. The posted line names the models, never the
account; a key that does not look like a Claude model name is printed as `an unrecognised model`.

A red row says what was seen, not that the switch daemon failed. The daemon clears only a plain `quota` hold with at
least an hour left, once the limit that caused it is back at 50% or less, three times a week at most. Anything else stays
red until the hold ends or someone acts: 51% to 98% used, 10 to 60 minutes left, or a `credential_quota` block. One run
can also fall between an early reset and the daemon's clear: it then posts one FAIL and clears on the next run.

`hub_tells_the_truth` counts faults in what [the hub answers](hub-answers.md) when no account can serve, ceiling 0:

- The hub's setting does not match its accounts for over 5 minutes: 429 while an enabled Claude account needs a sign-in, or
  401 while none does. The row reads the accounts and the setting itself, because a dead controller is one of the failures
  it is for. A mismatch is held (`skip`) for those 5 minutes only when the controller itself reports, freshly, that the
  accounts just changed; otherwise it is a fault at once.
- An agent's thread on either Mac still stands by the hub's refusal over 10 minutes after an account serves again, or
  after T3 and the wake job run there again, if that was later. A delegated child that has its message but that T3 itself holds until the announced time does not count until then.
- The wake job of a Mac leaves no status, an old one (over 5 minutes), or has had a problem for over 10 minutes.

It is held (`{"value": "skip", …}` with the reason, and with the parts it could not look at under `unread`) while the M4 sleeps, is away or just woke, while T3 does not run on a Mac, while
every account is switched off, and while a problem is younger than its limit, unless another part already proves a fault. A
hub that lists no account, and an M4 that answers without its clock, are unreadable (missing after an hour, above). A hub that cannot be read is
`MISSING`. The posted line says in words what is wrong and names no thread or account.

#### The snapshot the job runs from

The [after-merge install](after-merge-install.md) replaces this copy of a merged tree and keeps the old one in its backups.
Never replace it by hand: a failure half-way leaves no alarm job. Only an M1 without a copy needs this, after a
[pin](pinned-installs.md#pin-a-single-mac). First make the copy:

```sh
dest=~/.config/tokenlayer/ratchet-live
test ! -e "$dest" && test -s ~/.config/tokenlayer/app/current/ratchet/live-schedule.ts && mkdir "$dest.new" &&
  cp -Rp ~/.config/tokenlayer/app/current/. "$dest.new" && mv "$dest.new" "$dest" && echo copied
```

Without `copied`, look at what is there. A `ratchet-live.new` is an unfinished copy: look into it, rename it, and run the
block again. After `copied`, install the job. If only this fails, repeat only this. `OUTBOX` is the orc outbox file; its
path stays out of this public repo:

```sh
test -n "$OUTBOX" && TOKENLAYER_RATCHET_OUTBOX=$OUTBOX ~/Gits/tokenlayer/scripts/deploy/setup.sh ratchet-live m1
```

Normal tests retain 40-trial shipper property smoke checks (`TOKENLAYER_PROPERTY_N` defaults to 40).
Long `*.property.test.ts` entries are excluded from default discovery. `bun run test:property` explicitly
runs them with `TOKENLAYER_PROPERTY_N=300`; the `property` job, which the required `ci` check waits for, gives that step its own 10-minute budget.
The full step retains all archive assertions and checks 300 completed operation sequences / 1,200 SIGKILLs.
Ratchet commands and limits stay unchanged; their default measurements include the short smoke checks.

### First-ingest storage (R2)

Apply schema/010a_session_first_ingest.sql before enabling the updated lag reader. Its insert-triggered
materialized view keeps a mergeable minimum per machine, event timestamp and content hash, independently
of session_events replacement. Same-key and generation replays cannot advance it. The small fact table
keeps one day by event time; imports outside that range do not populate it.

Do not backfill it from surviving session_events versions: earlier ingestion times may already be gone.
After initial schema installation, collect a complete 60-minute live window before treating this row as
qualified evidence. The empty-window value remains 0; it does not establish warm-up or shipper liveness.
Schema application and that warm-up are deployment gates, not proven by unit tests.

### Fixed-date exemptions

`session-date-exemption-count` measures `scripts/session-date-exemptions.json` on main and the PR.
Its zero-growth budget makes any increase fail CI. Increasing that budget requires the `ratchet-change`
label and the exact disclosure printed by the row guard above; editing the exemption list alone cannot waive it.

The date audit conservatively rejects exemptions whose text names a TTL table or a known route to one,
even in comments or mocks. It derives TTL roots from `CREATE`/`ALTER ... TTL` in `schema/*.sql`, then
follows references between the schema's unquoted `tokenlayer` objects to include their dependent views
and tables. Today that includes the session metadata/context/daily/provider views and first-ingest MV.
Runtime copies outside the schema are listed explicitly: `archaeology_sample` and the repartition
`session_events_daily_next`, `session_events_monthly`, and `session_events_daily_backed_out` tables.
Known entry points include `startLocalClickHouse`, `shipOnce`, `validatedDryRun`, `registerRewriteTests`,
the local ClickHouse/validation/ship-rewrites modules, ship main/ship/heartbeat modules, and history
run/stream CLIs. Literal string concatenations and literal-array `.join()` names are checked too.
This is a bounded text check, not general data-flow or import-closure analysis: variable-built names,
arbitrary helper aliases, new runtime copies and other SQL identifier syntax still need code review.

Use `tests/support/recent-day.ts` for fixtures reaching those paths. `ratchet/r1.ts` is the sole
frozen benchmark exception: it removes the local session TTL, and both its exact source hash and TTL
isolation are tested. Every exempt `*.test.ts` also runs in its own Bun process with a preload that
sets and proves the Bun clock five years ahead and propagates to Bun children. It does **not** advance
a non-Bun child process or ClickHouse's own server clock; it cannot prove server-side TTL survival.
Failures, skipped tests and missing clock proof reject the exemption. A passing run does not prove
that every assertion executed: early returns, todo tests or tests resetting their own clock still
need review. Static TTL/hash checks run before an exempt test executes, so the guard cannot
self-exempt and recursively invoke its own future proof. Numeric byte/row budgets can use unit arithmetic
without changing their values; the scanner keeps the same calendar and epoch coverage.
Run `bun test tests/lib/session-fixture-dates.test.ts` to check both rules.

### Local ClickHouse phase evidence

The baseline and candidate suites run on separate machines. Every CI job that starts ClickHouse sets
`TOKENLAYER_CH_TIMING_FILE` to a runner-temporary JSONL file and always renders it
with `scripts/summarize-local-clickhouse.mjs`, including after a suite timeout.
Each owned server records spawn-to-ready and teardown milliseconds. Teardown also
records wait-for-exit and directory removal separately. Records and percentiles
are grouped by an allowlisted suite label (`base`, `candidate`, `property`, or
`default`), supplied through `TOKENLAYER_CH_TIMING_LABEL`. The property step uses
`property`; the ratchet assigns `candidate` to its current working tree and `base`
to the extracted tree (effective once the trusted harness includes this change).
Reloads issued
through its client record a separate duration. Startup records include allowlisted
server-log milestones relative to the first log timestamp; log text, queries,
credentials and paths are never copied. The summary reports sample count, p50,
p95, maximum and count above two seconds for each observed phase. Missing samples
are explicitly unknown. Helpers outside `startLocalClickHouse` are not measured.
Timing failures emit at most one fixed stderr note per process and never change
server lifecycle or reload results. The summary skips and counts invalid records
without printing their content; unreadable files also leave CI results unchanged.

Throwaway servers use a generated minimal config with only HTTP and native TCP
ports. MySQL, PostgreSQL and interserver HTTP port keys are omitted: in ClickHouse
26.10 an explicit config without these keys opens no such listeners, whereas
setting them to zero requests random ports and triggers MySQL RSA key generation.
The real-binary listener regression checks both normal and query-log modes using
owned-process sockets (`/proc` on Linux, `lsof` on macOS). This config is generated
under `.local/ch-it-*`; the deployed `config/clickhouse.xml` is unaffected.
The minimal config replaces ClickHouse's built-in default in normal mode too, so
throwaway servers also run without binary memory locking (`mlock_executable`), the
local access storage behind `CREATE USER`/roles, and the open user network setting.
No current test relies on these; part of the faster startup may come from skipping
memory locking, not only from the removed listeners.

The hosted ratchet disables speculative ClickHouse prewarming for both source
trees. In the timed-out run 46568213420, readiness p95 reached 10.0 s on main
and 13.2 s on the candidate, while stop p95 was 12 ms on both. Each integration
still gets a fresh server, and the prewarm tests still enable and exercise the
pool explicitly. Local runs retain their default prewarm depth. The ratchet
cuts off each phase of a suite after 320 seconds and counts the entire Bun test run.
When a server exits early and startup retries, the harness removes the failed
attempt's directory after confirming process exit. The SIGINT cleanup test
forces that early exit while the two spares are starting and checks that the
runner leaves no new server directory.

Repartition reuses one throwaway server for each listener configuration, and
history-failure reuses one server with the original disk reserve. Both reset
the database synchronously before each case. The prewarm LRU test keeps the
same option sequence and assertions while limiting the number of simultaneous
starts. Hosted CI prints file wall times for these three suites after grading,
including completed file timings from a timed-out suite.

The `ci` and `test` workflows prepend the runner's own hostname to `/etc/hosts` on IPv4 and IPv6 loopback
before their ClickHouse tests. They log bounded `getent hosts` timings
before and after; the before probe may fail, while the after probe must succeed.
Without the step, a ClickHouse start can wait out a resolver timeout of about 5 s.
Revert it independently of the expanded boot diagnostics.
Milestones distinguish DNS updates, metadata loading and listener protocols using
fixed prefixes only. The trusted base keeps its older milestone vocabulary until
adoption. Acceptance requires eight consecutive green hosted CI runs, recording
each suite's wall time and ready p50/p95, with ready p95 below 2500 ms on every run.
Local helper tests establish lifecycle compatibility, not hosted DNS performance.

Both synchronous exit cleanup and async teardown verify directory removal and
make up to four removal attempts; persistent leftovers fail with the owned
path retained for diagnosis. This handles an inert zombie leader whose final
threads leave directory entries after the first removal attempt. Synchronous exit
cleanup attempts every spare before reporting collected failures; failed spares
remain registered for diagnosis or retry.

A cancelled spare stops readiness polling on its next loop check, even when Bun's
cached exit fields remain null. Cancellation has its own timing phase; it is not
reported as a failed startup after the full ready deadline. Shutdown retains
ownership of process termination and directory removal.

### Vendor reading gaps

The `vendor-reading-gap` row replays recorded Codex weekly observations from
December 8, 2026 with a simulated M1 cache refresh each minute, and checks
that the M4 outbox can replay observations after the M1 returns. The 12-minute
ceiling covers two 5-minute Antigravity refresh intervals plus two 60-second
collection ticks. The Codex replay compares consecutive observation times on
the same recorded series. It checks neither host uptime nor live provider
refresh on its own.

### Pool prediction with an idle account

The `pool-prediction-with-pace` row replays a measured Dec 8 Claude weekly pair with a
full idle sibling and confirmed fill-first ranks. It checks that the pool line exists
and that the dashboard endpoint and snapshot writer report the same account and
pool exhaustion times for those inputs.
