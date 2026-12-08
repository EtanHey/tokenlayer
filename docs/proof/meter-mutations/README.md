# Focused meter source mutation testing

Run `bun run test:meter-mutations [receipt-path]` manually. Default receipt: docs.local/meter-mutations.json. It is not in CI. No new dependency.

The runner copies src and the focused meter test into a newly created worktree-local `docs.local/meter-mutation-scratch/run-*` directory, independent of the system TMPDIR, applies one exact, unique source mutation at a time, runs the actual test against that copy, restores the copy, verifies working-source hashes, writes a receipt, then removes only its own scratch directory. It stops below 20 GiB free. A clean baseline is mandatory; import/syntax/runtime-reference/TypeError errors, timeouts, missing anchors or a changed test count are ERROR, not KILLED. A surviving mutant makes the command nonzero.

25 mutants cover vendor reset boundaries, multi-window roll, exact duration, refill, stale precedence, clamping, unknown duration, allowance reset/basis, inferred-tile forecast binding and future vendor observation refusal and its one-minute clock-skew allowance; Claude reset boundary/week roll/refill; recovery selection/ties/future timestamps; summary disabled accounts, inferred staleness, totals and full-account count. See scripts/meter-mutations.ts for exact transformations. The week-for-all-windows mutant makes its isolated local length binding mutable so it exercises a semantic failure rather than a const-assignment crash.

## Review round 1

Lead-routed r8 Claude Opus approved the original H at 4fd41f3, conditional on refreshing its G base. Review item 6 required worktree-local scratch and TypeError crash classification. G 2f18c326f7f144e8a1189e0823cd284cfbe086c5 was merged into H without force; final head verification remains lead-owned.

DEFECTS FOUND: system tmpdir scratch did not meet fleet locality; TypeError could count as a semantic kill. Both fixed. Adding TypeError classification exposed Bun's numeric matcher throwing on a null semantic output; explicit numeric-contract assertions now fail before calling that matcher. A first matcher ERROR and a subsequent comment-text false positive are preserved, not called kills. The classifier matches `TypeError:` (the runtime class delimiter), so the word TypeError in a source comment is not a crash.

[Current receipt](mutations-review.json): **25 killed / 0 survived / 0 errors (100%)**, baseline **7 pass / 0 fail**, source_unchanged=true. Inferred binding, future observation and skew-allowance mutants all KILLED. [Seeded runtime TypeError probe](typeerror-probe.json): **ERROR**, nonzero exit, source unchanged; not part of the 25-mutant kill denominator. The probe runner was a temporary copy with one extra throw mutation and was removed. Both initial ERROR receipts are retained in this directory.

Final focused meter suite **7/0**, 11,193 assertions; exact date audit and typecheck PASS. Scratch directory was empty after execution. H adds tests/tooling only beyond G; production source is byte-identical to G. No second full run for H; G's full adverse and successful complete-render cleanup receipts remain as described in `../vendor-reset-review/README.md`.

Differential scope: dashboard meter and writer share claudeReading; their pair is adapter-contract coverage. Vendor is independently compared on shared current-measured and inferred domains, receiving the already-selected upstream reading. Independent seeded draws yield 720 distinct complete inputs and 362 semantic tuples ignoring age jitter at a fixed clock.

## Historical w8 receipts

- Initial G tests: **20 killed / 2 survived (90.91%)**, clean baseline 3 pass, source unchanged.
- Surviving recovery-future-accepted exposed missing future-recovery rejection coverage. Surviving summary-full-count-reversed exposed missing accounts_full coverage. These were missing tests, not newly discovered production defects.
- H adds independent examples for those gaps (plus disabled-only total). Final: **22 killed / 0 survived (100%)**, clean baseline 4 pass, source unchanged.
- Focused meter/date suite: 46 pass / 0 fail. Typecheck passed.
- G full adverse receipt remains 2300 pass / 284 skip / 3 fail; old No-reading assertions were corrected and actual complete 120-render cleanup child then passed. H changes no production code or UI. Hosted full CI and cross-vendor review remain pending at handoff.
- **dispatchPool: NOT_RUN**. Fresh origin/main at mutation admission remained 2f08a6af0d5ffb2d0ac0a1c42350d51450eedcd5, without w5 PR A (#315). Per brief, rank/refill dispatch mutations are rowed for after A merges. No assertion that dispatch mutation coverage is complete.

This is sampled synthetic test sensitivity, not exhaustive correctness, live quota or native production proof. The script is intentionally focused; any anchor drift fails closed and must be reviewed before running it on another implementation.
