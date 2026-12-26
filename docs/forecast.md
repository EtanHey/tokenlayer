# Usual-week forecast and its weekly check

The default Usage view predicts each account or vendor meter with the **usual week**, the hour-of-week model from #294
(`src/forecast/seasonal.ts`, shared with `scripts/forecast-backtest/evaluate.ts`). Each hour of the week moves the
line by that hour's typical increase. The increase is learned only from that meter's own readings, and only from the
same hour in at least two earlier weeks. If an hour has no such support, the line stops rather than guessing. A
meter with fewer than two usable earlier weeks explains why its usual-week line is unavailable. **Recent pace** is
still available as the second view (`?forecast=pace`) until two more full weekly checks confirm the result.

The header shows only the controls that change the view on screen. The usual week has no pace lookback, so its picker
is hidden there, and so is any recent-pace stat; its rough fallback names its own 24 h basis ("Based on …"). In
**Recent pace**, "Pace over" picks how much history the straight line stands on: 1h, 3h, 6h, 24h or 7d (`?pace=`,
default 3h). That is not the chart's dates, which the range beside it shows. A 24 h or 7 d pace that restarted at a
reset, or whose readings begin inside the lookback, says how much it really used ("2 d 11 h of readings, since its
reset"). The chosen lookback survives a reload and comes back after a visit to the usual week; a lookback that fails
to load leaves the shown one in place, with a way back.

## What the cards show

- **Usual week**: when the line reaches 100%, else where it ends (at the reset, or where support runs out), and the reset.
  A meter that is used up already says "Empty now" and when it resets, as Recent pace does. When the page's clock is
  past the end of a served line, usual week or rough, the line's last point holds until the reset. After the reset the
  card says it has no reading since then.
- **Learned from**: the days of history used and how many earlier weeks support each hour.
- **No usual-week line**: the card says why (no recent reading, too little history, this hour too thin, reset unknown or
  passed), the last reading, the history on record and what would bring the line back. When the meter's current level is
  known and it has readings at least 15 minutes apart in this reset cycle, the card instead draws a dotted **Rough estimate**
  from its recent readings and says what it is based on. The fallback is unscored. Claude's account and pool
  fallback uses the shared estimate below. The usual-week explanation gives the usable earlier-week count
  and distinguishes missing hour slots from unknown or changed resets and pairs that cannot establish a pace. A line running past the chart's last date is cut at the
  edge; its summary still describes the whole line. With neither line, the card says why each is missing. An
  Antigravity pool too new for a chart still states its weekly forecast state beside the five-hour one.
- **The line and the current reset**: a rough line is drawn only from readings of the reset cycle the card's current
  reading is in (its reset within a minute of the recorded one), and never past the earlier of the two resets. Readings
  from another cycle give no line and say it needs readings from this one. The usual-week line of Codex, Grok Build and
  Antigravity follows the same rule: a line that starts from another cycle's last reading is not drawn. The shared fill-first estimate
  includes reported refills over its seven-day horizon.
- **History did not load**: when the forecast history read fails, Antigravity, Codex and Grok Build keep their current
  meters (and an Antigravity meter's off state and chart) and say the forecast history did not load. The time and that
  the next refresh (every minute) tries again are said once per card. That is distinct from too little history and from
  an older server that sends no line.
- **Allowances of the same length** (Grok Build's all share its billing cycle): a line is drawn only for the allowance the card
  shows. When the binding allowance resets and the card moves to another, the old allowance's line is not drawn for it;
  the card says so until the next refresh makes one for the new allowance.
- **Accuracy**: the meter's own last measured error from the weekly check, with the date, then one row per horizon
  with its sample size and completed cycles. Fewer than 30 checks or 2 completed cycles is labelled a thin sample. A meter that was not
  scored says so. Claude's pooled total is never given an accuracy number; each account has its own.
- **The card's other limits**: Fable on a Claude account and each Antigravity pool's five-hour limit show their own
  line, basis and error. A Codex or Grok Build window other than the tightest says it is not tracked (only the tightest
  is recorded); an off limit says Off. When the page moves to another window after a reset, it shows that window's own
  line or says why there is none, never the expired window's.

## Claude Recent pace and routing

When Fable routing is requested **off** and confirmed **OFF**, Recent pace works out one combined demand for the pool,
then dispatches that demand one account at a time in the selector's priority-descending, auth-ID byte order. This view
still adds up each account's own pace over the chosen lookback (`src/dashboard/overview.js`). After a change of account
it can therefore count one stream of use twice until the old account's readings leave the lookback. The default view and
`usage.json` do not: they use the [shared estimate](#shared-claude-exhaustion-estimate). An exhausted account is skipped;
a credential-wide cooling deadline defers it until recovery. A refill restores its allowance and the first available
account in that fixed order serves again. The pool line, each account's dashed line, Runway and predicted reset gain
use the same dispatch. A waiting account inherits pool demand when it takes over; its missing individual pace does not
freeze the pool. The comparison at the 24 h pace dispatches the sum of known 24 h paces separately.

This is labelled **“Routing: fill-first, hub order”**. Read-only upstream source at CLIProxyAPI
`8bba7a77c6bcbfd993516d26606bfecaa4ff49d0` sorts available candidates by auth ID within the selected priority tier
(`sdk/cliproxy/auth/selector.go:1037`) and fill-first picks the first (`:1234`). The server computes `route_rank`
by descending priority then auth-ID byte order; only that ordinal reaches the browser. Management-list order is
not used for dispatch. Session affinity and model-specific cooling can change which account serves; neither is
modelled here. Credential-wide cooling is included, and quota errors recover after cooling or refill;
disabled and auth-failed accounts stay excluded. Pool exhaustion ignores their stranded quota. Waiting notes
exclude those blocked accounts. Each account's pace stays its own measurement; combined pool demand is stated
separately beneath it. An unconfirmed routing state keeps independent projections and discloses its applied state.

No known pace on any account means **Pool demand unknown**, with no Recent pace line or predicted reset gain.
A measured zero remains a valid zero-demand forecast. Account percentages are added as if every account were the same
size: one point of a large account counts as much as one point of a small one, because the hub does not report
allowance sizes. Unknown current quota still prevents a pooled projection.

## Shared Claude exhaustion estimate

`predictClaude` in `src/forecast/claude-prediction.ts` supplies the default Claude pool estimate, each account's
rough fallback, and the weekly exhaustion fields in `usage.json`. Both callers pass current levels, resets,
credential cooling, selector ranks and numeric readings. Given the same inputs and clock, both return the same
exhaustion times. The dashboard reads recent quota observations from ClickHouse. The writer reads its own
polled observations from `usage-history.jsonl`. The readings and eligible account set can differ between the
two callers, so live exhaustion times can differ slightly. The **Recent pace** view compares a user-selected
lookback separately.

Each account's own pace, shown on its own row, prefers the last hour and falls back to up to 24 h. It needs two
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
route is unknown. Missing current capacity or unknown demand leaves the date blank and the dashboard says why.

Other routing states use the accounts' own paces. The dashboard labels a rough pooled total that holds unknown slopes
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
removed when there was none), `{at, ok:false, stage}` is appended when possible, and the job exits 1. The cards then
show the last valid date and the failed check's date.

The dashboard draws from the same readings the check replays (`src/forecast/history.ts`): at one hourly origin the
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
- On the Usage page, each Claude account (pick it in the card's switch) shows "Checked <date>" with its own
  numbers per horizon, or says it was not in the last check.

## Roll back

The last line goes back to an older release, so first check whether the scheduled rollup has to stop
([pinned installs](pinned-installs.md#roll-back)).

```sh
launchctl bootout gui/$(id -u)/com.tokenlayer.forecast
rm ~/Library/LaunchAgents/com.tokenlayer.forecast.plist
scripts/deploy/setup.sh use <previous-sha> --restart com.tokenlayer.dashboard
```

The score directory can stay. An older dashboard ignores it, and a newer one shows "no weekly check has run yet"
when it is missing.
