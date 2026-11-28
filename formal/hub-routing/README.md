# Current scope: cold/rebound choice; model-quota ordering failure

FreshChoiceCorrect now uses a dispatch history flag, `hadLiveBindingAtDispatch`,
to exclude requests with a live binding BEFORE their first try. The old bound-hit
trace is retained as the expected-reachable **BoundSessionFollowsBinding** witness,
not a green-bar failure. The original cold-choice scenario now passes (5620
states generated, 1600 distinct).

A new REQUIRED failure is within the stated cold-session scope:
- A and B both truly allow Other (weekly allowed_warning), all observations fresh
  and equal truth, no outside use or reset since observation, no session binding.
- A resets at 1, B at 2. A's Fable-only meter is rejected and A is cooling only
  for Fable; this does not block Other in the hub selector.
- The current global ranking demotes A on its Fable rejection/model cooldown,
  writes A50/B100, and the NEW Other session's first try goes to B.
Thus both are allowed for this model but the first choice is not earliest.

Classified receipt `.local/receipts-cold-choice/run-q8b0et3c`: 2/3 matched, one
required-property design finding, zero invalid runs, exit 1. The model-quota trace
has four states (251 generated, 125 distinct). This is not the retired binding or
concurrent-use failure. `CleanObservations` is a stronger antecedent than required,
so failure with obs=quota and matching reset maps also falsifies the requested bar.

The actual TypeScript planner reproduces it in retained scratch test
`.local/cold-choice-repro.test.ts`: `bun test ./.local/cold-choice-repro.test.ts`
returns 1, expected A100, received A50. Both weekly observations allow Other; only
A's Fable status/cooldown differs. The existing policy's global Fable-rejection
ranking conflicts with model-specific earliest-reset ordering for Other.

Stopped under the REQUIRED-property gate. No policy reinterpretation or scope
exception was added. The lead owns resolving that contract; full split TLC,
remaining conformance/witness work and PR remain unfinished, and no deploy is
claimed. Historical sections below are superseded wherever their binding scope
or required green bar differs.

# Revised green bar: OrderingIncomparable proved; FreshChoiceCorrect fails

Latest classified receipt: `.local/receipts-revised-bar/run-eayp86d5`: five
cases, four expectations matched, one required-property design finding, zero
invalid runs. Every case completed below one second; no live hub was touched.

**OrderingIncomparable** is the named pair:
- `OrderingIncomparable-drain-loss`: drain rejects, OFF serves.
- `OrderingIncomparable-baseline-loss`: OFF rejects, drain serves.
Both have seven-state witnesses (13 generated, 10 distinct). Mirror swaps which
account starts exhausted and which still-allowed account the shared external
user later exhausts; the controller order remains B-first and baseline A-first.
`PreferenceNoWorseThanBaseline` is RETIRED as a C1 requirement. Its rejected claim
and both witnesses remain, showing neither ordering dominates the other.
Dispatch-time allowance invalidated by concurrent outside use and the strict
HubRetryResetRace are also documented environment/hub limits, expected violated.
No controller can cure the latter; upstream retry-after-reset would be needed.

**Required failure: FreshChoiceCorrect**, read literally for a request's FIRST
attempt including a hit on an existing binding. The four states are:
1. Both accounts allowed; all meters/reset observations equal the true state,
   age zero, no outside use/reset, existing Fable binding A (weekly reset 2).
2. Handover stops steer and starts the single drain writer.
3. First successful priority-only write raises earlier-reset B (reset 1).
4. First Dispatch honors the live A binding; A is allowed but is not earliest.
TLC: exit 12, 337 generated / 166 distinct. The release-race scenario DOES enable
ReloadRelease; its finite scheduling/inference gap permits Dispatch before reload.
No exclusion, disable, rejection, reset, external use or stale observation appears.
The stronger CleanObservations antecedent also requires obs=quota and matching
reset maps, so this is a failure even within the requested fresh/undisturbed case.

Eventual convergence with reload fairness can hold alongside this counterexample;
it cannot imply immediate first-pick correctness on an existing binding. The
five-minute reload rate limit can also extend such a gap. A selection-time hub
change or a different scope for FreshChoiceCorrect is needed; no bound-session
exception has been silently added to the property.

NeverBlocks and NeverWaits pass the focused release-race projection (4302 states
generated, 1218 distinct each). These projected checks do not certify the whole
controller. SingleWriter/stale rendering, reload safety, convergence, model/rate
correspondence, runner cleanup and a full split green run remain unfinished under
the explicit required-property trace-stop instruction. No PR/deploy is claimed.

Historical revisions below are superseded where they describe older green bars.

# Latest ruling: distinct dispatch, causal and strict hub-limit monitors

`NoFailOrWaitFromPreference` now reads `dispatchAllowed`, captured at the FIRST
Dispatch of each request. It is no longer an alias of the terminal-quota monitor.
`NoFailWhileOtherAllowed` is retained as the expected-violated **HubRetryResetRace**:
no controller can fix that race; upstream retry-after-reset would be needed.
That strict terminal-time property is not C1's green bar.

The revised required dispatch property still fails in a 12-state no-reset trace:
`.local/receipts-dispatch/run-vzexif3k` (one classified design finding, no invalid
runs). At the second request's dispatch, A is truly allowed and B is exhausted.
Drain prefers earlier-reset B using its last fresh allowed_warning response.
B rejects; external use rejects A before its response; the request fails although
its dispatch-time antecedent was true. There is no reload or disable in this trace.

A separate **paired product**, `PairedPreference.tla`, establishes preference
causation on the same common pre-request snapshot and external event schedule:
OFF chooses A and serves in the first attempt round; drain chooses exhausted B
and gets 429. The SAME external A rejection follows that round in both lanes.
Drain then retries A and fails; OFF has already served. This snapshot is reachable
in HubRouting after the preceding successful B/Fable response exhausts B's meters
while recording allowed_warning. The paired proof starts at this shared snapshot;
it does not claim identical earlier workload consumption in counterfactual runs.
Paired lanes use lockstep attempt/finish rounds and no per-branch quota mutation
within the request. This is a concrete permitted schedule, not a dominance proof
across arbitrary clock-time schedules.

Classified paired receipt: `.local/receipts-causal/run-86_b2v9e`. Both required
properties fail: 13 generated / 10 distinct states, seven-state causal trace.
With the ONLY change `DrainEnabled=FALSE`, both properties pass exhaustively:
6 generated / 4 distinct. Same model SHA in all four cases, config hashes retained.
Result: 2 design findings, zero invalid runs, runner exit 1. The no-wait part has
no extra admission-wait state; general liveness still requires its own full check.

The lead's explicit preference-causal trace-stop gate fired. No full split GREEN,
PR, deployment or installed-hub theorem is claimed. Remaining bounded-lag/rate
conformance and runner integration work was stopped rather than silently assumed.
Historical revisions below remain superseded wherever they alias the monitors.

# Reload follow-up: Target NOT_GREEN (retry/reset control also fails)

`HubRouting.tla` now uses atomic ReloadRelease: clear every binding, leave the
in-flight account/pc and disabled map unchanged. `RejectedDisable.tla` preserves
the previous rejected design. Current remains byte-for-byte in CurrentRouting.tla.
The dedicated release-race and convergence cases pass on the reload revision.

A separate 14-state trace fails the strict availability monitor without any
release action: after both ids reject and enter tried/cooldown, a weekly reset
makes B quota-allowed before terminal dispatch; the request still rejects. A
minimal reset-race projection reproduces the failure with ReloadRelease enabled
AND with ReleaseEnabled=FALSE. This is a model finding, not installed-hub proof.
NoFailOrWaitFromPreference currently aliases the broader NoFailWhileOtherAllowed
monitor, so this witness establishes no causal failure from preference.
Both retained properties remain expected-pass, with actual design findings.

Classified current focused receipt: `.local/receipts-reload-reset-current/run-zhptz606`:
2 design findings, 0 invalid runs; 179438/47751 and 136625/36006 generated/distinct.
The prior broad failure is retained under receipts-reload-safety/run-ua00thjl.
The broad continuation was stopped on the explicit trace-stop instruction.
No full Target GREEN or completed runner integration is claimed.

LagTick now counts at most two logical polling ticks from an observation change
to Replan; fair tick progress is assumed, not a measured wall-clock guarantee.
The model still owes reload rate-limit/pending-top correspondence, the mid-retry
reload witness, and updating historical runner cases for rejected-design witnesses.
Publication/render actions are sliced to telemetry configurations because they do
not affect Target routing; projected passes are not a proof over an omitted union.

The earlier documentation follows as historical provenance and is superseded
where it describes disable/enable as Target's release.

# C1 Target: NOT_GREEN — release gap contradicts strict availability

Current is frozen byte-for-byte in `CurrentRouting.tla` (still declares module
HubRouting, copied under that name by the runner). `Current.cfg` is unchanged.
The working Target `HubRouting.tla` is a C1 prototype, not a green specification.

The retained release-race trace has nine states: infer A binding; handover;
first priority-only write prefers B; disable A while B is freshly observed
allowed for all models; dispatch B; external weekly rejection on B; 429; retry
has no candidate although A's real quota remains allowed. No exclusion exists,
no restart happens, and no PATCH failure is needed. Strong fairness for successful
PATCH retries permits enable after this finite trace, so it cannot repair safety.
The named `NoFailOrWaitFromPreference` property remains required, expected pass,
and fails. A safe non-disabling affinity release in the hub is needed to meet both
strict availability and proactive binding migration without a stability assumption.
No stability assumption has been added to obtain a pass.

C1 changes include priority-only ordering, fresh/unknown/rejected observation
ranks, Fable as tie-break only (F1), initialization before dispatch (F3), an
inferred binding snapshot distinct from the actual map, retried disable/enable
with strong fairness of successful PATCHes (F6), and a steer-running initial
case. The lag bit marks an observed response awaiting replan; it is NOT yet a
proved wall-clock/bounded-event replan guarantee. Binding inference is a lagged
snapshot abstraction, not yet an executable proxy_usage conformance adapter.
These outstanding model obligations are not green claims.

FablePreference follows F1's global soft ordering (the configured account is
preferred only when it wins the global ranking). SoonestResetFirst remains
checked after the first write. Failed properties are not reclassified as expected
violations. Restart is excluded from progress's green bar under F5, with a named
restart witness kept. The unrestricted routing scenario also omits restart.
The explicit `release` witness scenario retains restart only to demonstrate it.

Runner exit codes: 0 all expectations met; 1 design findings only; 2 invalid run
(parser, timeout, tool pin, unexpected diagnostic, source drift). Every prior
invalid attempt is retained without proof credit. Use the existing pinned jar:

```sh
python3 formal/hub-routing/check.py --output "$PWD/.local/receipts-c1" --jar "$PWD/.local/tla2tools.jar"
```

The historical T1 description below applies to `CurrentRouting.tla` and the
pre-C1 Target. It is retained for provenance, not as the C1 model's current contract.

# Hub routing: round 2, MODEL_ONLY, Target NOT_GREEN

Round 1's oracle-based Target result is withdrawn. This revision composes a
controller with the hub. Controller actions never read `quota` or `reset`.
They read passive `obs`, `seenReset`, per-meter ages and management-visible
cooldown/disabled state, and write global credential priority and per-model
exclusions. The hub reads those persisted fields, bindings and model cooldowns.
Only upstream response, external-use/reset actions and outcome monitors read true
quota. No installed controller, API behavior or live traffic is certified.

Target still violates required properties. These counterexamples are design
findings for C1, not accepted expected-green cases. The runner exits **1** when
Target fails, retaining named traces. Do not weaken a property or turn its expected
outcome into a violation to get exit 0. The PR body retains the historical first
round; the round-2 PR comment contains the current receipts and corrections.

## Run and receipt contract

```
python3 formal/hub-routing/check.py --output "$PWD/.local/receipts-t1-r2"
```

M4's default cached jar differs from the inherited pin. Use
`--jar "$PWD/.local/tla2tools.jar"` with the matching jar copied from M1 during
round 1. No tool is downloaded, replaced or installed by the runner. The jar hash
is pinned. `toolchain.json` accepts either recorded M4 Java 26 or M1 Java 27
binary **and exact version**, records the selected pin and actual hostname, and
rejects unknown binaries. Unicode escapes in the Java 27 version encode literal
dots in JSON, avoiding the publication hook's address-shaped-version false
positive. They decode to the original exact version before comparison.

One worker, 512 MiB heap, default 64 MiB offheap, 90 seconds/config, 900 seconds/run;
fixed seed 1 and fingerprint polynomial 0. Each invocation creates a retained
subdirectory containing copied inputs, tool/source hashes, per-case model/config,
exact command, raw log, trace, counts, elapsed time, exit and classification.
Warnings, unexpected diagnostics, wrong named properties, malformed counts,
parser/tool failures and timeouts get no proof credit. A TLC temporal property
containing a safety conjunct can report exit 12 with an invariant diagnostic;
a liveness violation reports exit 13. NoStrand names its safety conjunct
`NoFailWhileOtherAllowed`, so that exact component diagnostic also identifies a
NoStrand failure. Other property names or source-location diagnostics are rejected.
Counts are informational and may differ between JVMs. Fingerprint collisions
remain possible. Historical failed attempts are retained without reclassification.

`matched` compares the result to the case's original expectation. A named failure
of a Target pass case records `design_finding=true`, keeps `matched=false`, and
makes the process nonzero. `invalid_runs` separately identifies parser, timeout,
wrong-property and other unclassified failures. The combined Target.cfg is run
unchanged, followed by isolated property cases so the first error cannot conceal
later findings. No CI or product/Bun test result follows from this runner.

## Properties and sensitivity

| Property | Checked effect |
|---|---|
| NoFailWhileOtherAllowed | At a request's terminal rejection, all accounts must have rejected relevant true quota. Disabled, excluded or cooling accounts still count as quota-allowed alternatives; those routing restrictions can cause a design failure. |
| NoKnownRejectedFirstTry | The hub's first selection must not have a relevant rejected meter in its latest fresh passive observation. Retry selections are separate. |
| FablePreference | Cold/rebound Fable selections must choose A when both accounts' relevant observations are fresh and A's observed weekly/Fable meters allow it. Existing bound hits are exempt. |
| SoonestResetFirst | Cold/rebound Other selections with fresh weekly observations must choose an observed-allowed account with earliest observed weekly reset. Fable's configured preference takes precedence. |
| NoStaleAsCurrent | At rendering, neither a usage.json window nor status window may be called current when its actual observation age is stale. Render uses stored observations plus age, never true quota. |
| NoFalseActive | Published active candidates must have a fresh weekly observation or an actual binding. Render also ages an already-published active flag. |
| SingleWriter | Count the old fable writer, steer and new controller across handover; at most one is enabled. |
| NoStrand | Pending/in-flight requests eventually serve or legitimately reject; killing a request is not success, and a rejection with a quota-allowed alternative is forbidden. Restart can therefore falsify it. |
| ConvergesWhenFresh | If observations eventually stay fresh, each live non-preferred binding eventually clears or moves to the observed preferred account. |

The failure-enabled convergence case remains the primary Target check. A separate
`convergence-reliable` environment allows successful disable/enable responses only;
it checks the **same** property. Its release-disabled control must fail while that
reliable baseline passes, proving that release affects convergence. This does not
repair or replace the failure-enabled result. Effect mutants leave the old writer
running at handover, remove render-time aging, or admit stale active candidates;
each must violate its designated otherwise-passing property.

Required negated witnesses reach the exact incident, AUTO retaining exclusions,
stopped-sidecar exclusions, a terminal WAIT_AT_CAP quota failure, disable failure,
enable failure, release during a
request on that exact account, reload in flight, restart killing a flight, and
meter reset while a binding's TTL is still live, and completion of the exact
request whose account was released. Their expected failures prove
reachability, not safety. No unused-for-16-hours duration theorem is claimed.

## Bounds and environment

Two accounts, Fable and Other, two independently stored meters/account: `7d` and
`7d_oi`. Fable uses both; Other uses weekly only. Statuses are allowed,
allowed_warning and rejected, with unknown reserved for missing observations.
Use advances allowed to warning, warning to rejected. Initial meters are warning;
initial weekly resets are A=2 and B=1. Each meter resets independently to allowed
and a later reset of 3. One external-use event, one reset, two reset-clock ticks,
one real idle expiry, one reload, one restart, at most two sequential requests,
and two legacy mode/spill changes. There is no arbitrary transition-count cutoff.

One representative provider/session has **separate model keys** for Fable and
Other, standing for provider::sessionID::model. Initial keys are cold or bound to
B. A hit slides its model TTL; an idle expiry requires a live TTL and clears it.
An active session with no idle interval never expires. Reset-clock progress,
observation aging and idle expiry are independent actions. A reset therefore can
occur with a live binding. Age is per account **and meter** and saturates at stale;
traffic refreshes only the selected account's relevant meters, including 429
observations. Other traffic cannot freshen the Fable-only meter. No management
poll capable of manufacturing fresh upstream readings is modelled.

`Publish` stores observation-derived candidates and window labels. The proposed
Target renderer re-evaluates age when consuming saved labels/active flags; an old
payload cannot remain current simply because it was published while fresh. This
is a required consumer contract for usage.json and status, not a claim the source
at this baseline implements it. Current ignores observation age, computes active
by priority then observed reset then deterministic account order, and can display
an idle account as active. True quota is never used to compute displayed values.

Both versions use the **same** affinity-first hub selector, then maximum global
priority and deterministic account order, respecting persisted exclusions,
disabled status, model cooldown and retry exclusions. Three additional retries
are allowed; exhausted candidate pools can fail earlier. Dispatch freezes the
account in `flight`; Finish evaluates its actual outcome and refreshes passive
observations. Cooldown starts on a model rejection and ends independently, even
if a meter reset happens first. Cooldown/disabled fields are management-visible
reads, not live quota or allowance oracles. No direct Target routing shortcut exists.

Current OFF clears priorities/exclusions at Replan. ON persists the Fable partition;
when A's observed Fable meter rejects and spill is off/unconfirmed-auto, B stays
excluded. The hub **tries**, receives 429, retries and can terminate rejected;
there is no fictitious admission wait. AUTO throws/no-writes, leaving the last
ON fields intact. Stopping the sidecar and setting manual priority also leaves
exclusions intact. Spill auto confirmation remains unconfirmed in this bounded
projection; manual on/off alternatives are present.

Target starts with steer explicitly disabled and one old fable writer. Its atomic
handover stops the old writer and enables the new controller. Old OFF writes may
precede handover. The new controller ranks observed-allowed weekly accounts by
observed reset and excludes Fable from B while A is believed usable for Fable.
It excludes fresh observed rejection/cooldown per model. Priority is global and
never depends on the pending request kind. Neither handover nor observation
refresh creates an atomic replan/admission barrier. That gap is intentionally
checked, rather than hidden behind an initialization assumption.

ReleaseDisable and ReleaseEnable are distinct PATCHes with independent success
or definitive failure. Failed disable leaves bindings; successful disable clears
only that account's bindings and marks it disabled. Failed enable leaves it
disabled. Neither operation edits an in-flight request. No automatic retry or
rollback of failed release is assumed. Ambiguous commit-after-failed-response is
outside this projection. ConfigReload drops all bindings and preserves in-flight
work. Restart drops bindings, wipes passive quota readings and kills an in-flight
request. The quota held by the upstream account itself survives restart.

Scenarios are explicit finite projections to keep TLC below 90 seconds: `routing`
(and `incident`) allow all bounded environment events and release/restart;
`known` retains response/retry/cooldown/second-request events; `telemetry` retains
independent aging and publication; `handover` retains old/new writes; `progress`
retains release, external use, reload and restart; `release` retains two PATCHes,
reload and restart; `release-no-restart` checks the same request-lifetime
property with successful in-flight completion under both PATCH outcomes and no
process kill; `restart` isolates the real lost-request counterexample; convergence scenarios freeze fresh observations, keep a live
binding and have no traffic/expiry that could clear it instead of release.
Shared request, publication and controller actions remain in each scenario.
Passing projected cases are not proofs over the union of every possible event.
The combined unrestricted Target check fails and is NOT_GREEN.

Weak fairness is assumed for hub dispatch/completion, handover, replan and the
release attempt. It does not guarantee a PATCH succeeds. Clock progress, external
use, idle expiry and reload/restart have no fairness assumption. No wall-clock
latency bound, retry transport correctness or unlimited-session theorem follows.

## Transition binding and evidence boundary

Source lines refer to the baseline sources hashed by the runner. They were read;
there is no executable conformance adapter. Upstream internals below are supplied
A0 recon, **read from upstream source v8.0.80, not tested live**, not an independent
inspection of that source by this implementer.

| Action / element | Source binding or explicit environment assumption |
|---|---|
| Init, Relevant, meter use in Finish | `src/fable/core.ts:163-189,201-238,249-270`: distinct weekly/Fable meters, rejected status, usability. Discrete use is an accounting abstraction. |
| Dispatch, retry in Finish, NextRequest | Supplied upstream affinity/fill-first/quota-rebind/retry semantics. M1 config routing block `/opt/homebrew/etc/cliproxyapi.conf:18-27` was read only: fill-first, affinity true, TTL 1h, subagents true, rebind-on quota, request-retry 3, max interval 30. Tie order is a deterministic two-account abstraction. |
| Age, Publish, RenderedCurrent/Active | `src/usage/snapshot.ts:40-69`, `src/usage/projection.ts:22-35,66-73`; observations, priority/reset active prediction, baseline stale:false on a successful management read. Target per-window age/render filtering is proposed. |
| ResetClock, Reset, ExternalUse | Upstream environment events; `src/fable/core.ts:224-238` reset interpretation. No management read refreshes a passive upstream observation. |
| Expire / sliding key TTL | Supplied upstream in-memory provider::sessionID::model key; one-hour sliding TTL. Bound affinity spans priority tiers; priority changes do not move it. |
| Replan / ModeChange | `src/fable/core.ts:270-285,310-333,353-355,375-408`; OFF/ON/disabled AUTO, unknown fallback, cap/spill partition. `src/fable/main.ts:112-139,258-277,313-321` reads/applies/repeats at 30 seconds. Per-account hub writes are projected atomically except explicit release PATCHes. |
| SteerStart / SteerWrite | Separate writer admission; `src/steer/rank.ts:97-113`, `src/steer/steer.ts:41-83`, `src/steer/loop.ts:15-51`. Disabled in Target; no live daemon state is claimed. |
| StopAndManual | Brief's stopped-sidecar/manual-priority procedure. `src/fable/off.ts:43-104` is an explicit restore, not a shutdown hook; stopping alone does not call it. |
| CooldownEnds / rejection cooldown | `src/fable/core.ts:240-247,249-270`; management model-level-cooling observations plus supplied upstream quota-rejection selection behavior. Durations are abstract. |
| Handover | Proposed stop-old/disable-steer/enable-new operating contract, one action; old/new overlap is tested by a dedicated mutation. No process-installation enforcement proof. |
| ReleaseDisable / ReleaseEnable | Supplied upstream PATCH /credentials/status disable-then-enable removes one credential's bindings, not in-flight work. No management release endpoint exists. Failures are model environment responses, not observed live failures. |
| ConfigReload | Supplied upstream hot reload of any routing field drops all bindings but preserves in-flight work. CURRENT controller never uses it as a release workaround. |
| Restart | Supplied upstream process lifecycle kills in-flight work; `src/fable/core.ts:195-199` records that all passive weekly readings disappear after restart. No service restart was run. |

RESERVE_CONFLICT (`core.ts:296-307,396-398`) is explicitly out of scope: modelling
its non-Fable estimate requires correlated weekly/Fable utilization fractions,
reserve margin and thresholds beyond the three-status quotient. That numeric
state expansion is deferred to keep each configuration within 90 seconds; the
present model does not certify reserve policy. Historical quota estimates,
recovery, strict partitions, arbitrary model aliases, additional providers, API
keys, multi-session contention, filesystem durability and arbitrary partial
priority/exclusion writes are also excluded. These limits do not license deleting
tests or claiming C1 installed/live correctness.
