# Review round 1 proof

Status: implementation fixes; fixture evidence, not deployed or live-hub proof.
Candidate reviewed: `6629c379bbb0b6700abc76e06336d9a6b1ef5328` (PR #314).
Reviewer: Claude Opus, lead-owned review reported CHANGES_REQUESTED in the lane collab.
Implementer: GPT-6.1 Sol, T3 Code Nightly.

## Six review defects

| Finding | Result | Regression |
|---|---|---|
| Quota error excluded forever | Server sends `blocked: null` for quota errors; dispatch recovers after credential cooling or reset. Auth errors remain blocked. | Quota-error cooldown, refill and auth-failed controls |
| Pool empty waits for disabled allowance | Exhaustion checks serving-capable accounts; stranded disabled/auth quota does not prevent an empty timestamp. | Both blocked reasons, B exhausts at +2h |
| Requested OFF treated as applied | Dispatch requires requested `off` and applied `OFF`; unknown applied state is disclosed. | UNKNOWN, ON and absent confirmation preserve independent paths |
| Management list mistaken for selector order | Server sorts priority descending then Auth.ID UTF-8 bytes, exposing only `route_rank`; browser dispatch uses rank. | Reversed management order and API priority/ID ordering |
| Waiting/pace wording | Waiting notes skip disabled/auth-failed accounts; account pace stays its own measurement, pool demand goes beneath it. | Blocked waiting notes and idle account Unknown vs pool 1%/h |
| No cooling represented as epoch | No active credential-wide cooling returns `null`. | API cooling vs no-cooling, model cooldown omitted |

## Fail-first receipts

On the reviewed source, `bun test tests/dashboard/pool-routing.test.ts tests/dashboard/overview-api.test.ts`:
35 pass / 6 fail, 278 assertions. The five behavior defects are also covered by the dashboard model tests.
Dedicated waiting-label red: 8 pass / 5 fail, 48 assertions (includes the four other new model regressions).
The API rank fixture initially failed its catalog lookup after changing synthetic IDs; the fixture catalog was
corrected before its passing run. Rank behavior's fail-first evidence is the model's reversed-management-order test.

Hosted run `47947387005`, job `147076295971`, failed the usual-week idle `+0%` assertion while showing Recent pace
and `+69%`. The cleanup wrapper also failed because its child render suite returned 1. Local natural UTC timing did
not reproduce the race (2 pass), so the fixture now forces a 150 ms fetch delay. Before the wait fix, the delayed run
reproduced the exact usual-week assertion at both widths: 0 pass / 2 fail, 52 assertions. The assertion is unchanged.
The test now waits for the requested pressed view, no busy region, and matching view content before account clicks.

## Passing focused evidence

- UTC focused model/API/render run: 36 pass / 0 fail, 339 assertions.
- UTC real Chrome scratch harness: 1 pass / 0 fail, 3 assertions; child runs all 120 renders and leaves no scratch entries.
- Pinned-clock 1440/390 captures with the same forced delay: 2 pass / 0 fail, 70 assertions.
- Full `TZ=UTC bun scripts/test-temp-cleanup.ts`: 2300 pass / 284 skip / 0 fail, 55243 assertions across 263 files (172.72 s); isolated TMPDIR empty on exit.
- Typecheck, whitespace and source/artifact SHA256 checks pass.

All eight refreshed after captures and the eight retained base captures were opened full-size. All 16 regenerated
difference images were inspected in contact sheets at 0% and 5% tolerance. The recent pool continues falling after
Account A empties; Account B starts using the shared demand. The usual-week control stays independent and shows
`+0%` for Account B. No horizontal overflow was observed or measured in these fixtures.

## Scope and limits

Confirmed OFF Recent pace only. Usual week/rough and usage.json projection parity remain lead-approved follow-ups.
Selector ranking is source-grounded; session affinity and per-model cooldowns are not simulated. No credential IDs
or emails were added to browser responses. No live hub calls, ClickHouse/config/launchd writes or merge.
Native ClickHouse cases are skipped locally because its binary is absent. Hosted Linux CI and lead recheck remain
separate gates; local macOS UTC/TMPDIR proof does not replace them.
