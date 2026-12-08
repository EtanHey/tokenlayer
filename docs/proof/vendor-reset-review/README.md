# Meter review fixes, round 1

Baseline production source: 04ef2d28ce49aa6a190c4a41825fa329c157bc06 (#319). After-source SHA-256, clock and capture coverage are in [manifest.json](manifest.json). Local fixture data only; no live hub, configuration, launchd or ClickHouse writes.

DEFECTS FOUND: an inferred zero could steal a measured zero's forecast and legend; a future observation could infer a refill; the generator coupled dimensions and overstated independent coverage; captions repeated percentages/unknown-reset wording and an all-expired header contradicted its full tiles. Fixed here. Current-producer-unreachable reset-since paths are removed, including the null-meter pool reconstruction; current none/inferred-full fixtures remain. The two new renders also required the cleanup wrapper's exact count to move from 120 to 122.

## Verification

- [Old-source fail-first](fail-first.txt): **4 pass / 2 fail**, specifically binding and future observation.
- Independent seeded generator: **720 distinct inputs, 362 semantic tuples** after ignoring age jitter, seed 7411, pinned clock. Includes explicit stale partial header, newer recovery over stale header, and recovery with its own passed reset. Dashboard `meter()` calls `claudeReading()`: that pair checks a shared adapter contract. Vendor is the independent implementation, compared on current-measured and inferred domains. Stale display policy still differs and is not graded parity.
- [Seeded disagreement](seeded-disagreement.txt): isolated vendor +1 percentage-point mutation makes the generated differential fail (0 pass / 1 fail, expected 37, got 38). Working source untouched.
- Focused meter/provider/pool checks: **92 pass / 0 fail**, 10,351 assertions, six files. Typecheck and exact date audit passed, including its +5-year rerun of this pure pinned-clock meter test.
- [Final browser baseline](render-before-settled.txt): **0 pass / 2 fail** at 1440/390, missing the correctly bound forecast. [Final browser after](render-after-settled.txt): **2 pass / 0 fail**, 30 assertions. Both scenes are captured before assertions; final captures wait for load commit and opacity 1. Earlier unsettled captures remain private and superseded.
- Full UTC isolated-TMPDIR cleanup: **2307 pass / 284 skip / 1 fail**, 65,139 assertions, 264 files, 174.70 s. Its complete render child passed **122 pass / 1 skip / 0 fail**; the wrapper still asserted 120. The exact count is corrected; the final [complete cleanup rerun](render-cleanup-final.txt) passed **1/0**, asserting all **122** passing renders and empty scratch. The full adverse receipt is retained, not regraded green. The final capture-settle assertions were added after that full run began and are separately verified by the final browser and cleanup runs.
- ClickHouse unavailable: real integration tests SKIPPED. No local CodeRabbit CLI. Hosted current-head checks and lead-routed final review remain pending; no installed/live proof.

## Visual comparison

| Scene | Before | After | Diff 0% | Diff 1% |
| --- | --- | --- | --- | --- |
| Measured-zero binding, 1440 | [before](before/review-binding-1440.png) | [after](after/review-binding-1440.png) | [diff](diff-binding-1440-0.png) | [diff](diff-binding-1440-1.png) |
| Measured-zero binding, 390 | [before](before/review-binding-390.png) | [after](after/review-binding-390.png) | [diff](diff-binding-390-0.png) | [diff](diff-binding-390-1.png) |
| All expired, 1440 | [before](before/review-expired-1440.png) | [after](after/review-expired-1440.png) | [diff](diff-expired-1440-0.png) | [diff](diff-expired-1440-1.png) |
| All expired, 390 | [before](before/review-expired-390.png) | [after](after/review-expired-390.png) | [diff](diff-expired-390-0.png) | [diff](diff-expired-390-1.png) |

All eight final destination images and eight diff images inspected at original dimensions. The shorter image in each pair is bottom-padded on #080808; [diff metrics](diff-metrics.json) preserve original sizes. Static copy/binding changes introduce no animation or interaction; existing disclosure opens in the browser checks. No new interaction recording claimed. Historical w8 images/GIFs are retained in the neighboring folder and explicitly marked historical.

| Before | After | Why |
| --- | --- | --- |
| Inferred zero wins latest-reset comparison | Only fresh measured tiles may bind | Correct allowance owns its forecast and legend |
| Full percentage repeated in caption | Figure carries the percentage, caption carries the basis | frontend-design: each piece of copy has one job in the existing hierarchy |
| All-expired header says No reading | Header says full, inferred, awaiting a reading | emil-design-eng: header, tiles and disclosure agree without added motion |

## Surface sweep and remaining work

- Entry points: Checked: `/` Usage limits, `vendorLab`, `vendorLimits`, `allowanceRows`, `boundLimit`, `forecastFor` — focused VM/provider and real fixture browser paths pass.
- Clients: Checked: browser 1440/390 and shared Claude adapter/writer interpretation — tested. Vendor menu-bar `usageSummary` remains a previously rowed disagreement, outside this browser fix.
- Providers: Checked: Codex and Grok Build vendor meter cases, Claude comparison, Antigravity existing provider/pool checks — focused checks pass; no upstream adapter contract changed.
- Contracts: Checked: fresh/measured binding, inferred-full/none states, exact reset identity, missing reset duration and future observations — explicit assertions. Claude dashboard/writer share interpretation; vendor has no recovery channel and receives the selected reading.
- Reverse states: Checked: stale/unknown, disabled and unread summaries, passed reset and future observations, all-expired and measured-zero-with-inferred-sibling — focused plus browser fixtures.
- Connection modes: Checked: fixture fresh/stale/error data and retained previous-value tests — local synthetic evidence only. Live/installed modes NOT_RUN by explicit lane scope.
- Docs: Checked: this receipt, historical proof caveats, PR descriptions — scope and adverse receipts retained.

Row request sent to the lead in collab: rolling a reported 30d/first-use cycle can imply false calendar precision; upstream cycle-kind/anchor evidence is needed before promising that schedule. Disabled-account browser totals, vendor menu-bar expired null and stale display policy remain rowed. The binding screenshot also retains the pre-existing vendor next-reset stat based on today's level; this lane does not claim forecast-gain parity. Lead owns final cross-vendor review, integration, current-head CI and merge. No worker merge.
