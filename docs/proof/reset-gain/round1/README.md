# Review round 1: reset gains survive the chart window

Baseline: PR #318 at f719b9274c3351ca2805289759829996f27138c1.
The final 13-case regression file against that isolated source gives **6 pass,
7 fail**. The seven failures cover own-pace and routed gains with chart ends
20 hours ahead or 24 hours behind Now, used-up accounts without pace (both
independent and routed), and the pooled Usual-week resetting share.

The fix computes reset stats through the reset, independently of the chart end.
The chart's own routes remain clipped to the chosen window. Used-up accounts
return +100% at their known reset even without pace. A pooled Usual-week stat
uses sumForecasts.gain for the first resetting share; it never substitutes the
whole pool's level or a server estimate at today's level. Missing support still
says gain unknown; rough fallback is identified as rough. dispatchPool's body
is unchanged.

The early-reset fixture puts idle Account B's reset at Now +30 hours. Account A
exhausts at +23 hours, so B's routed gain is +7%; B's usual-week forecast reaches
60% used at its reset, giving the pooled Usual-week stat +60%. The baseline pool
Usual-week stat shows the server's +0% despite the plotted +60% reset step. Moving one week earlier previously
lost the routed reset gain; it now stays +7%.

Captures use identical masked fixture services and a pinned clock in both
browser and server, TZ=UTC. Both 1440 and 390 widths are checked, including
horizontal overflow and committed view switches. No live hub access or installed
proof. No layout, controls, or motion changes.

Reproduction (run each phase separately):

```sh
TZ=UTC W10_EARLY=1 IDENTITY_CLOCK=1796688000000 D2_SHOTS=<after-folder> \
  bun test tests/dashboard/tools-render.test.ts -t 'fill-first forecast spillover fixture'
```

For before, add W10_BASE=<folder containing baseline base-overview.js and base-app.css>.
Only baseline expectations for the newly fixed behavior are omitted; all other
fixture assertions still run. Committed selected frames show the pooled usual
stat today and the waiting account's routed stat with the chart one week earlier.
Other capture frames and full raw logs are retained in the private handoff.

All eight selected frames were inspected:

| Scene | Before | After |
| --- | --- | --- |
| pooled usual, 1440 | [before](before-usual-pool-1440.png) | [after](after-usual-pool-1440.png) |
| pooled usual, 390 | [before](before-usual-pool-390.png) | [after](after-usual-pool-390.png) |
| routed account, previous week, 1440 | [before](before-pace-idle-previous-1440.png) | [after](after-pace-idle-previous-1440.png) |
| routed account, previous week, 390 | [before](before-pace-idle-previous-390.png) | [after](after-pace-idle-previous-390.png) |

Final focused validation: **70 pass / 0 fail**, 403 assertions across
account-reset-gain, pool-routing, forecast-ui and overview-ui. Pinned real-page
fixtures: before **2 pass / 0 fail** (70 assertions, newly fixed expectations
excluded); after **2 pass / 0 fail** (90 assertions). Typecheck passes.
The initial capture attempt had **0 pass / 2 fail** because the base folder used
incorrect filenames. It is retained privately; final baseline captures use the
harness's required base-overview.js / base-app.css names. No assertion was weakened
to fix that harness setup error.

Checked entry points: accountLab, poolModel/poolStats, usualLab and the real-page
pool view. Checked clients: browser scripts at both widths and VM arithmetic.
Checked providers: Claude weekly account/pool; other providers have no account
resetAt/models collection on their lab charts and receive no reset-stat change.
Checked contracts: resetRoutes is internal, no API/schema change. Checked reverse
states: unknown/zero pace, used-up accounts, inferred starts, missing/short/rough
usual forecasts, and chart ends on either side of Now. Checked connection modes:
fixture services only; no installed/live claim. Checked docs: these committed
receipts/captures and the PR description. No new interactions or motion.

Full local UTC suite and isolated-TMPDIR cleanup audit: **2313 pass / 284 skip /
0 fail**, 55,303 assertions across 264 files (170.71 s). ClickHouse integration
cases are skipped because its binary is unavailable; skipped is not passed.
The suite's real Chrome cleanup child also passes. No current-head hosted or
installed result is inferred from these local receipts. A separate isolated
baseline probe reorders only the paired assertions to show the routed pool's
own failure directly (also 6 pass / 7 fail); both assertions pass in the final
committed suite.
