# Focused meter source mutation testing

Run `bun run test:meter-mutations [receipt-path]` manually. Default receipt: docs.local/meter-mutations.json. It is not in CI. No new dependency.

The runner copies src and the focused meter test into its own temporary directory, applies one exact, unique source mutation at a time, runs the actual test against that copy, restores the copy, verifies working-source hashes, writes a receipt, then removes only its own scratch directory. It stops below 20 GiB free. A clean baseline is mandatory; import/syntax/runtime-reference errors, timeouts, missing anchors or a changed test count are ERROR, not KILLED. A surviving mutant makes the command nonzero.

22 mutants cover vendor reset boundaries, multi-window roll, exact duration, refill, stale precedence, clamping, unknown duration, allowance reset/basis; Claude reset boundary/week roll/refill; recovery selection/ties/future timestamps; summary disabled accounts, inferred staleness, totals and full-account count. See scripts/meter-mutations.ts for exact transformations. The week-for-all-windows mutant makes its isolated local length binding mutable so it exercises a semantic failure rather than a const-assignment crash.

## Receipts

- Initial G tests: **20 killed / 2 survived (90.91%)**, clean baseline 3 pass, source unchanged.
- Surviving recovery-future-accepted exposed missing future-recovery rejection coverage. Surviving summary-full-count-reversed exposed missing accounts_full coverage. These were missing tests, not newly discovered production defects.
- H adds independent examples for those gaps (plus disabled-only total). Final: **22 killed / 0 survived (100%)**, clean baseline 4 pass, source unchanged.
- Focused meter/date suite: 46 pass / 0 fail. Typecheck passed.
- G full adverse receipt remains 2300 pass / 284 skip / 3 fail; old No-reading assertions were corrected and actual complete 120-render cleanup child then passed. H changes no production code or UI. Hosted full CI and cross-vendor review remain pending at handoff.
- **dispatchPool: NOT_RUN**. Fresh origin/main at mutation admission remained 2f08a6af0d5ffb2d0ac0a1c42350d51450eedcd5, without w5 PR A (#315). Per brief, rank/refill dispatch mutations are rowed for after A merges. No assertion that dispatch mutation coverage is complete.

This is sampled synthetic test sensitivity, not exhaustive correctness, live quota or native production proof. The script is intentionally focused; any anchor drift fails closed and must be reviewed before running it on another implementation.
