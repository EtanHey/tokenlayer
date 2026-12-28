# Usual-week forecast and its weekly check

The **usual week** is the hour-of-week model from #294
(`src/forecast/seasonal.ts`, shared with `scripts/forecast-backtest/evaluate.ts`). Each hour of the week moves the
line by that hour's typical increase. The increase is learned only from that meter's own readings, and only from the
same hour in at least two earlier weeks. If an hour has no such support, the line stops rather than guessing.

`GET /api/overview` and `GET /api/vendors` still send these lines with their score, but no page draws them any more. The
Usage limits page has a forecast of its own (`src/limits/`): the pace of the last 24 hours, or of the last week when fewer
than six of those hours count, carried ten days ahead. It has no Recent pace picker and shows no score
([what it draws](dashboard-data.md#usage-limits-get-apilimits)).

## How the Claude estimate follows the routing

When Fable routing is requested **off** and confirmed **OFF**, the [shared estimate](#shared-claude-exhaustion-estimate)
works out one combined demand for the pool, then dispatches that demand one account at a time in the selector's
priority-descending, auth-ID byte order. An exhausted account is skipped;
a credential-wide cooling deadline defers it until recovery. A refill restores its allowance and the first available
account in that fixed order serves again. A waiting account inherits pool demand when it takes over; its missing
individual pace does not freeze the pool.

Read-only upstream source at CLIProxyAPI
`8bba7a77c6bcbfd993516d26606bfecaa4ff49d0` sorts available candidates by auth ID within the selected priority tier
(`sdk/cliproxy/auth/selector.go:1037`) and fill-first picks the first (`:1234`). Management-list order is
not used for dispatch. Session affinity and model-specific cooling can change which account serves; neither is
modelled here. Credential-wide cooling is included, and quota errors recover after cooling or refill;
disabled and auth-failed accounts stay excluded.

Account percentages are added as if every account were the same
size: one point of a large account counts as much as one point of a small one, because the hub does not report
allowance sizes. Unknown current quota prevents a pooled projection.

## Shared Claude exhaustion estimate

`predictClaude` in `src/forecast/claude-prediction.ts` supplies the Claude estimates of `GET /api/overview`
and the weekly exhaustion fields in `usage.json`. Both callers pass current levels, resets,
credential cooling, selector ranks and numeric readings. Given the same inputs and clock, both return the same
exhaustion times. The dashboard reads recent quota observations from ClickHouse. The writer reads its own
polled observations from `usage-history.jsonl`. The readings and eligible account set can differ between the
two callers, so live exhaustion times can differ slightly.

Each account's own pace prefers the last hour and falls back to up to 24 h. It needs two
readings at least 15 minutes apart ending at the current reading, with a known reset and no decrease or reset change
in between.

The pool's demand is not the sum of those paces. It is **what all accounts used together over one common span, divided
by that span**, so a stream of use that moves from one account to another is counted once:

- The span is the last hour for every account, or the last 24 h for every account when the hour has under 15 minutes
  of readings. Accounts used at the same time still add up.
- The divisor is the time in which the readings show use, each minute once. Time that nobody read is left out instead
  of counted as quiet, so a gap never makes the pool look slower and its life longer.
- An account that stands still says nothing about the others. Its flat readings before its first and after its last rise
  count for at most the time it took per point, because levels move in whole points and a rise may just be due. A flat
  step of more than 15 minutes between two readings counts for nothing. So with one stream the pool's pace can be too
  low by at most two points of use, one per account.
- An account whose readings did not move adds nothing. While only the account serving now moved, the pool's demand is
  exactly that account's own pace, as in a pool with one account.
- A refill inside the span splits the account's readings into two cycles. The use in each counts; the step between them
  does not, so it is never negative use. A dip of one point is overlapping requests, not a refill.
- A waiting account without readings in the span is unknown. It adds no use and no time, and only its capacity counts.
  With nothing measured at all, demand is unknown and there is no date.
- One fresh reading does not show recent use. When the serving account's readings in the last hour are too few for a
  pace of its own, demand is the largest of the hour's, the day's and that account's own pace over the day.
- **The first 15 minutes after a change of account** are such a case. If the day was faster than the last hour, the pool
  shows the day's pace until the new account has 15 minutes of readings, so its date is then too early, not too late.
  The day's pace leaves out long flat steps too, so it is the pace while the accounts were in use, not a day's average.
- A disabled account's readings still count as use, since the stream may just have left it. Its capacity does not.
- One case can still read too low: two accounts used at once, with a gap in the readings of only one of them. The use
  inside that gap is unknown, while the other account's readings cover the time.

Confirmed fill-first projects that demand through the routes. An idle waiting account supplies
capacity without an individual pace. A missing reset leaves the date blank and keeps the line based on
reported refills only. A measured zero on a waiting route cannot establish demand when the serving
route is unknown. Missing current capacity or unknown demand leaves the date blank.

Other routing states use the accounts' own paces. `GET /api/overview` then sends a rough pooled total that holds unknown slopes
flat until the first known reset. It gives no pooled exhaustion date in that mode. A pooled usual-week forecast
would need uncapped hourly demand to route, while the existing usual-week model predicts individual meters.

## The weekly check

`launchd/com.tokenlayer.forecast.plist.template` runs `src/forecast/weekly.ts` every Monday at 04:17 (M1 only,
`Nice` 10, low-priority I/O). The job:

1. Reads the last 30 days of numeric meter history from ClickHouse with SELECT only. Claude rows carry their
   ingestion time, so each forecast uses only readings available at its origin.
2. Replays the evaluator at every hourly origin and scores 6 h, 24 h and reset horizons per meter.
3. Writes `~/.config/tokenlayer/forecast/scores.json` (mode 600, atomic rename) and appends one line to
   `runs.jsonl`.

The check uses the earliest stored `ingested_at` for each Claude reading. When ClickHouse merges a replay
with the original row, only the later receipt survives. The reading can then appear to have arrived later
than it did, never earlier. The weekly check can be slightly pessimistic because it may miss a reading
the dashboard had at the time.

The score file (version 2) holds only aggregates per meter key and horizon: eligible origins (target time passed),
origins with an observed target, origins with a prediction, matched predictions (`n`) and their MAE, target and
prediction coverage, and, on the paired targets where every model predicted, the hour-of-week MAE beside each recent
pace's MAE and the best of them. Plus completed cycles. It holds no readings, no addresses and no error text. A
version-1 file from the first draft still reads: its matched count, MAE and cycles show, and the counts it lacked read
as unknown.

A run succeeds only when the new score file is in place and its receipt line is appended to `runs.jsonl`. If any
step fails, including that append after the file was replaced, the previous `scores.json` is put back (or the new one
removed when there was none), `{at, ok:false, stage}` is appended when possible, and the job exits 1.

The server reads the same readings the check replays (`src/forecast/history.ts`): at one hourly origin the
served line and the replay's predictions are equal at 6 h, 24 h and the reset, or both abstain
(`tests/forecast/api.test.ts`).

`TOKENLAYER_FORECAST_DIR` overrides the directory (tests use temporary directories).

## Install (M1)

The job is optional in `scripts/deploy/jobs.ts`, so drift stays clean until it is installed. After the PR merges:

```sh
scripts/deploy/setup.sh pin <merge-sha> --restart com.tokenlayer.dashboard
scripts/deploy/setup.sh forecast m1      # render, lint and load com.tokenlayer.forecast
launchctl kickstart gui/$(id -u)/com.tokenlayer.forecast   # one run now instead of waiting for Monday
tail -n 3 ~/.config/tokenlayer/forecast/runs.jsonl          # expect {"ok":true,"series":N}
```

The run reads 30 days and fits in memory. It needs no download and no model. Check that at least 38 GiB is free
before pinning (`df -h ~`).

## Verify

- `runs.jsonl`'s last line has `"ok":true` and today's date.
- `jq '.scored_at, (.series | keys | length)' ~/.config/tokenlayer/forecast/scores.json` prints the date and a
  meter count. Print keys and counts only; the keys hold credential hashes, so never paste the file elsewhere.

## Roll back

The last line goes back to an older release, so first check whether the scheduled rollup has to stop
([pinned installs](pinned-installs.md#roll-back)).

```sh
launchctl bootout gui/$(id -u)/com.tokenlayer.forecast
rm ~/Library/LaunchAgents/com.tokenlayer.forecast.plist
scripts/deploy/setup.sh use <previous-sha> --restart com.tokenlayer.dashboard
```

The score directory can stay.
