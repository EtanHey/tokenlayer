# Quota forecast backtest

This offline experiment replays a bounded numeric export and compares the dashboard's 1 h, 3 h and 6 h pace estimates with an hourly seasonal baseline and Amazon Chronos-2. The entry points do not contact telemetry or change the dashboard.

## Run locally

Use an ignored worktree directory for data, requests, model files and scores. The normalizer accepts the plan's numeric JSONL projection, with the fixed fields `provider`, `meter`, `window`, `account_segment`, `observed_ms`, `available_ms`, `used_pct` and `reset_ms`. Supply the export's declared UTC cutoff. Observations must be within the previous 30 days. For another source, supply the evaluator's JSON envelope directly.

This JavaScript example builds a synthetic envelope using times relative to the current hour. Serialize it with `JSON.stringify` to produce the JSON input.

```js
const hour = 60 * 60 * 1000;
const cutoff = Math.floor(Date.now() / hour) * hour;
const at = cutoff - 12 * hour;
const input = {
  cutoff,
  series: [{
    provider: "claude", meter: "weekly", segment: 1,
    start: cutoff - 24 * hour, end: cutoff,
    rows: [{ at, available: at + 60_000, pct: 0, reset: cutoff + 24 * hour }],
  }],
};
```

Segment numbers are export-local account ordinals. Use verified, continuous account and meter identities for qualified scoring. Series bounds are inclusive at the start and exclusive at the end. A missing percentage produces no row. A missing meter reset stays null. When the lead's legacy vendor source lacks availability, the normalizer assumes availability at observation time only for the sensitivity file. The normalizer splits legacy binding series by reported window and chooses the earliest available version of each timestamp, dropping conflicting ties instead of selecting an arbitrary value. It counts both duplicates and conflicts.

```sh
umask 077
mkdir -p docs.local/forecast
bun scripts/forecast-backtest/normalize.ts SOURCE_JSONL CUTOFF_ISO \
  docs.local/forecast/qualified.json docs.local/forecast/sensitivity.json
bun scripts/forecast-backtest/run.ts prepare qualified \
  docs.local/forecast/qualified.json docs.local/forecast/requests.json
```

Install the official `chronos-forecasting==2.3.2` package in a worktree-local Python 3.13 environment. The measured runtime used PyTorch 2.15.0 and Transformers 5.26.0. Download only the pinned model repository's `config.json` and `model.safetensors` into a local directory, using anonymous access. The runner checks both SHA-256 values and loads with network access disabled at the library level, safetensors enabled and remote model code disabled. [Official model revision](https://huggingface.co/amazon/chronos-2/tree/29ec3766d36d6f73f0696f85560a422f50e8498c) · [Official Python package](https://pypi.org/project/chronos-forecasting/2.3.2/)

```sh
VENV_PYTHON -I scripts/forecast-backtest/chronos.py LOCAL_WEIGHTS \
  docs.local/forecast/requests.json docs.local/forecast/predictions.json
bun scripts/forecast-backtest/run.ts score qualified \
  docs.local/forecast/qualified.json docs.local/forecast/scores.json docs.local/forecast/predictions.json
```

Repeat with `sensitivity` and separate output paths for legacy vendor data. Use `synthetic` for constructed fixtures. Omit the prediction path to produce baseline diagnostics without scoring Chronos. The runner accepts `--device mps` as an explicit choice. Output paths must be new. The score command reconstructs the origin-only batch and checks its digest against the inference response.

## Scoring

- Evaluate fixed hourly UTC origins. Use observations whose clocks and recorded receipt times are both at or before origin. The latest reading must be within 10 minutes for Claude, Codex, Grok Build or Kiro, or 30 minutes for Antigravity. Keep only origins with a future reset.
- For 6 h and 24 h, predict at the nominal lead. Score the nearest observed same-cycle value in the half-open interval from 30 minutes before to 30 minutes after, clipped to end before the known reset. Ties prefer the earlier observation. The whole target interval must fit the export's coverage.
- For next reset, forecast the left limit of the reset known at origin, at least an hour ahead. Score the last actual reading from the same observed cycle in the final 30 minutes strictly before reset. Reset changes before the nominal target and material drops invalidate continuity. Report offsets and realized lead times. Several origins can share a reset target. The report gives both observation counts and cycle counts.
- Replay Claude's server pace helper against raw observations and the vendor chart's exported pace helper against hourly buckets reconstructed at each origin. The replay anchors on the latest visible export row. It does not reconstruct the historical management snapshot, the dashboard's stale or held handling, or the pooled Claude chart. The vendor pace helper itself can use older within-window increments when neither endpoint pair crosses a gap or reset.
- The seasonal baseline estimates each UTC hour-of-week's rate from at least two matching earlier weeks of adjacent observed hour slots from the same meter segment. Each pair must stay within its own observed reset episode, with at least 15 minutes between readings. Sum the rates across the forecast. A missing rate makes the forecast abstain. For a partially elapsed next-reset hour, scale its rate by the fraction of the hour that precedes the reset.
- Chronos sees at most 168 hourly slots from the current observed episode and needs at least four real values. Empty slots are passed as missing. Each task uses one series and one origin independently. The model returns the median and is evaluated at the nominal lead. Interpolate only between model outputs bracketing a fractional reset horizon. Clamp all forecasts to 0–100% used. No synthetic reset zeros, chart holds, or interpolated observations enter training context or truth.
- All five predictions must exist for the primary MAE comparison. Separate diagnostic intersections compare each contender with all three paces and compare the three paces alone. Each row reports target coverage, model coverage, paired sample sizes, and candidate improvement in percentage points. Positive improvement favors the candidate. A completed cycle needs an observed valid successor at or after the declared reset.
- The descriptive promotion screen requires 30 paired origins, five completed cycles with at least five paired origins each, at least 50% target coverage and 80% common prediction coverage. A contender also needs at least 1 percentage point and 10% lower MAE than the best pace, and improvement in 80% of adequate cycles. Sensitivity and synthetic analyses cannot qualify. Cycles and rolling origins are correlated, so the screen does not establish statistical significance.
