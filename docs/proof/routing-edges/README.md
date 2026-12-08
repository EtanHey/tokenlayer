# Routing-edge fixture evidence

Before: origin/main 2f08a6a, with only regression/capture tests added.
After: this commit's server/overview implementation. Fixed test clock
1796688000000, TZ=UTC; masked Account A/B, no hub or external data access.

Capture: `TZ=UTC IDENTITY_CLOCK=1796688000000 D2_SHOTS=<before|after>
bun test tests/dashboard/tools-render.test.ts -t 'routing blocked pool fixture'`.
Before also sets `W5_BASE=1`, suppressing only the assertions of fixed behavior.

At 1440 and 390 pixels, the same all-blocked fixture changes Pool empty from
"Not by Tue 15 Dec" to "Now", with disabled/signed-out reasons. Both after
images were visually inspected; the phone subtitle wraps within its stat column.
No layout, motion, controls or keyboard behavior changed. These are real page
renders using fixture data, not live or installed hub proof. The retained quota
headline is a quantity reading; the Pool empty stat describes serving availability.

Formal: pinned jar/JVM verified. Existing hub-routing runner matched 49/49
expected outcomes in 165.781 seconds, including adverse witnesses and mutants;
no invalid runs/design findings. Summary retained here. The separate forecast
binding checked 192 distinct states (384 generated); raw TLC output retained here.
No live hub, API, LaunchAgent, ClickHouse or config access was performed.

Published TLC receipts mask workstation paths; originals are retained privately.
Counts, outcome classifications and source/tool hashes are unchanged.
Pinned JVM version strings are masked where publication rules treat them as addresses.


## Review round 1

The earlier implementation treated temporary credential cooling as an empty pool.
The cooling fixture now keeps Account A's capacity through its two-minute cooldown,
names its recovery time, and forecasts exhaustion after it resumes. Account B is
signed out. No controls, layout rules or motion changed. Before source behavior is
35371fc (with only fixture coverage and the equivalent selector-rank extraction).
The four new images are under `r1-before/` and `r1-after/`; comparison images are
under `r1-diff/`. Capture uses the same clock and command above, adding
`W11_COOLING=1`; baseline additionally uses `W5_BASE=1`.

The server uses one auth classifier for both `blocked` and identity handles.
Only explicit 401/unauthorized/invalid_grant or unavailable without recovery blocks
auth; quota/transient/model-scoped cooldown states retain their handle. The public
credential snapshot omits the hub's LastError, refresh scheduling and token-expiry
state, so this classification is a projection of its status/message/cooldowns,
not a certification of every installed-selector admission condition.

The binding now takes reversed management order through the actual server
`selectorRanks` function, then browser `poolModel`, which sorts by route rank.
No sorting implementation remains in the binding test itself. The 192 TLC samples
still exclude affinity, retry and concurrent-request state. The 600 generated
properties require every expected reset and the exact first exhausted state.
Two isolated VM mutants remove the refill block and force isEmpty=false; each
must be rejected by the corresponding assertion in ordinary `bun test`.

The previous forecast-binding log accidentally retained seven temporary module
paths. Those fields are now masked as well; counts and outcomes are unchanged.
The earlier 49/49 hub-runner receipt is retained as prior-run model evidence.
Current checks and their exact counts are recorded in the PR body.

Surface sweep: entry points checked are overview API and masked identity handle;
client is the dashboard at 1440/390; provider is the Claude weekly pool (vendor
meters are unchanged). Contract is ordinal route_rank and the unchanged
dispatchPool signature. Reverse states cover model/credential cooling, recovery,
auth/disabled blocks, full capacity and refills. Connection mode is local fixture
handlers only; live hub is prohibited. Documentation is this receipt plus the
formal forecast-binding scope. Installed/live proof is NOT_RUN.
