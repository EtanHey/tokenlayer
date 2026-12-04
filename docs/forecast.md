# Usual-week forecast and its weekly check

Every Usage card predicts its meter with the **usual week**, the hour-of-week model from #294
(`src/forecast/seasonal.ts`, shared with `scripts/forecast-backtest/evaluate.ts`). Each hour of the week moves the
line by that hour's typical increase. The increase is learned only from that meter's own readings, and only from the
same hour in at least two earlier weeks. If an hour has no such support, the line stops rather than guessing. A
meter with less than two weeks of history shows no line, says why, and shows no flat substitute. **Recent pace** is
still available as the second view (`?forecast=pace`) until two more full weekly checks confirm the result.

## What the cards show

- **Usual week**: where the line ends (at the reset, or where support runs out) and the reset.
- **Learned from**: the days of history used and how many earlier weeks support each hour.
- **Accuracy line**: the meter's own last measured error from the weekly check, with the date, horizon, sample size
  and completed cycles. Fewer than 30 checks or 2 completed cycles is labelled a thin sample. A meter that was not
  scored says so. Claude's pooled total is never given an accuracy number; each account has its own.

## The weekly check

`launchd/com.tokenlayer.forecast.plist.template` runs `src/forecast/weekly.ts` every Monday at 04:17 (M1 only,
`Nice` 10, low-priority I/O). The job:

1. Reads the last 30 days of numeric meter history from ClickHouse with SELECT only. Claude rows carry their
   ingestion time, so each forecast uses only readings available at its origin.
2. Replays the evaluator at every hourly origin and scores 6 h, 24 h and reset horizons per meter.
3. Writes `~/.config/tokenlayer/forecast/scores.json` (mode 600, atomic rename) and appends one line to
   `runs.jsonl`.

The score file holds only aggregates per meter key: n, MAE, coverage, the best recent-pace MAE, paired count and
completed cycles. It holds no readings, no addresses and no error text. A failed run leaves `scores.json` as it
was and appends `{at, ok:false, stage}`. The cards then show the last valid date and the failed check's date.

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

```sh
launchctl bootout gui/$(id -u)/com.tokenlayer.forecast
rm ~/Library/LaunchAgents/com.tokenlayer.forecast.plist
scripts/deploy/setup.sh use <previous-sha> --restart com.tokenlayer.dashboard
```

The score directory can stay. An older dashboard ignores it, and a newer one shows "no weekly check has run yet"
when it is missing.
