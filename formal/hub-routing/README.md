# Hub routing: Current witnesses, drain and partition

This is MODEL_ONLY. The controller reads passive quota observations and writes
global priority. The hub selects by affinity, then priority, skipping disabled,
excluded, cooling and already-tried accounts. Controller actions never read true
quota; monitors and simulated upstream outcomes may. No installed or live hub
behavior is certified by these checks.

## Run

```sh
python3 formal/hub-routing/check.py --output "$PWD/.local/receipts-c1" --jar "$PWD/.local/tla2tools.jar"
```

The jar and native Java are pinned by hash/version in toolchain.json. Both
recorded M4 and M1 pins are accepted. The default cached jar may differ from the
pin; supply the matching existing jar explicitly. No tools are downloaded.
One worker, 512 MiB heap, fixed seed 1/fingerprint 0, **90 s per configuration**,
900 s total. Each run retains copied inputs, tool/source/config/log hashes,
commands, raw TLC traces, counts, timing and classified JSON receipts.

Exit **0** means all expected checks/witnesses matched, **1** means design
findings only, **2** means an invalid run (including parse/tool/timeout/source
drift). Expected-violated environment witnesses are not Target design findings.
Warnings and unexpected diagnostics receive no proof credit. Counts can vary
between pinned JVMs and are not fingerprints. Earlier invalid experiments stay
local and are not included in the final green receipt.

The runner splits the formerly expensive combined configuration. Selection
exhaustively enumerates both weekly statuses, both Fable statuses, both reset
orders/ties, all model cooldown combinations, cold and bound sessions, and both
model classes. Telemetry, cooling/retry, policy lag, release and stable convergence
are checked separately. There is no arbitrary transition-depth cutoff. Publication
has no routing feedback and is sliced to telemetry; selection's clean-snapshot
property is local to dispatch, so outside-use/reset interleavings invalidate its
antecedent rather than manufacturing a selection proof. These are bounded,
compositional projections, not an unlimited-session production theorem.

## Required Target bar

| Property | Scope |
|---|---|
| NeverBlocks | Drain never writes an exclusion or disables an account. External credential failures and hub cooling still affect eligibility. |
| NeverWaits | Drain has no request-admission WAIT state. |
| FreshChoiceCorrect | First dispatch with no live binding, after the latest policy write, with stable policy observations (fresh, stale or unknown): choose the hub-eligible account by fresh non-reset rejection then projected next weekly reset; configured Fable account breaks ties. |
| FableCoolingAdmission | A Fable-rejected account may receive one Fable try before its model cooldown is learned. At most one rejected Fable attempt per account per cooldown epoch; cooldown expiry or reset starts a new epoch. |
| ConvergesWhenFresh | In the stable fresh/healthy convergence configuration, non-preferred bindings eventually clear or move. Poll/rate progress and eventual successful reload are fair. |
| SingleWriter | Handover stops the old/steer writer before starting drain; steer starts running in the witness case but its new binary cannot write. |
| NoStaleAsCurrent / NoFalseActive | Render-time aging of per-window observations and active candidates. This is the usage consumer contract; its implementation belongs to U1. |
| ReleaseSafety | A successful or failed reload leaves request pc, flight, tried set and model cooling unchanged. |
| ReloadRateLimit / BoundedReplanLag | At least five abstract minute ticks between attempts; observed changes replan within two logical polling ticks. |

The drain model's `OrderingCases` table covers the weekly projection of
`weeklyRank`. TLC and the TypeScript test share those cases. Runtime ranking
also considers the following inputs.

- Each account with its own reset clock keeps the best rank until blocked,
  including weekly warnings above 95% usage. An account without a clock of
  its own drops a rank above 95% even if its peer has a clock. Blocks include
  exhaustion at 100%, fresh weekly rejection or another
  disallowed weekly status, `quota_blocked`, disabled or unavailable accounts,
  non-active status (except unknown, pending and refreshing), live credential
  cooldown or retry time, and five-hour or shared unified exhaustion or rejection.
  A rejection without a reset time in one of those shared windows stops counting once a later usage reading, still
  fresh, shows room in every window it can mean.
  A 429 message alone has no effect. Model cooldowns and the Fable-specific
  reading affect only that model.
- A matching recovery meter can supply a missing weekly reset. Partition can
  retain an older weekly rejection until reset. Drain drops stale rejection.
  Past weekly resets advance by whole weeks and their old usage expires.
- Within a rank, earlier projected weekly reset wins, then earlier five-hour
  reset, then the adopted account A. Missing times sort last.

Cold-choice
monitoring captures binding existence BEFORE dispatch; it does not recompute
eligibility after a later cooldown change. The clean-selection property excludes
cooling/disabled accounts from its eligible set, as the actual selector does.

F2's finite observation-to-write interval is covered by bounded lag, not an
instantaneous latest-observation oracle. Runtime polling is 1 s with a 30 s
fallback deadline; poll I/O counts toward that deadline. Once a changed poll
returns, drain writes before usage-page reconciliation. With already-adopted
state, before the first PATCH it awaits one management observation (15 s timeout)
with a 15 s timeout per observation, plus local scheduling/lock work; the discarded
attribution query is removed. There is no successful-write
bound during transport outage. Startup reports ON only after policy readbacks.

Reload is a global selector refresh: all bindings clear, in-flight requests and
mid-retry tried/cooldown state remain intact. The model abstracts the watched
TTL scalar mutation (3600 versus 3599 seconds) and watcher debounce; independent
v8.0.80 source citations for normalized routing state and fresh cache construction
are in src/fable/README.md; no
live acknowledgement is assumed. RateTick is one minute, PollTick one observer
step. Runtime and model constants are checked by formal-conformance.test.ts.
The runtime's maximum 30 s backoff is subsumed by the conservative five-minute
attempt gate. This gate counts ambiguous failures too; rollback is part of the
same controlled attempt. The model does not count internal watcher events.
The partition model omits the gate, so an unconditional partition release
on every tick would still pass TLC. `tests/fable/partition.test.ts` ("A recovery journals Fable
binding release before writes and releases once") is the guard against that.

The initial handover has equal priorities (old tie-break A); bounded sessions
are cold or bound to either account. Stable-convergence checks start healthy.
Arbitrary pre-existing policy/affinity histories outside that initial condition
are not certified. Deployment must stop the legacy writer, adopt/verify the
inventory, and verify migration/reload on the real hub before acceptance.

## Witnesses and controls

- **MidRetryReload**, **ReloadInFlight**, **ReloadRequestCompletes**: a reload
  during retry preserves tried/cooling; a reload during a flight preserves that
  exact request and it completes. **ReloadFailureRetry** reaches a failed attempt.
- **BoundSessionFollowsBinding**: an existing binding can override priority until
  fair reload; this is why convergence is a separate liveness property.
- **HubRetryResetRace**: reset after all accounts were tried does not reopen the
  request's tried set. No controller can fix it; upstream retry-after-reset would.
- **DispatchAllowanceInvalidated**: outside use may exhaust allowance after first
  dispatch. Dispatch-time allowance alone cannot guarantee the later outcome.
- **OrderingIncomparable**: the paired model has mirror witnesses where drain
  loses and OFF wins, and OFF loses and drain wins. PreferenceNoWorseThanBaseline
  is retired: no deterministic ordering dominates against adversarial outside use.
- **RejectedDisableRelease**: the preserved rejected design loses availability
  between disable and enable. Target has no disable/enable release path.
- Restart kills a flight and is excluded from Target progress under named F5.
- Disabling release breaks the same convergence property. Mutants must also break
  writer handover, render aging, model cooling, reload rate and request preservation.

CurrentRouting.tla is byte-for-byte T1 head 47a92eb's model (module HubRouting,
copied under that name by the runner); Current.cfg is unchanged. The rejected
C1 disable design is retained separately in RejectedDisable.tla. Historical
receipts are evidence of prior findings, not the current required bar.

Source conformance includes the weekly planner, read-only steer path/template,
durable reload timing/guards, real CLI against a local fixture HTTP server,
fixture-only atomic config edits/rollback, and recovery tests. Multi-account,
multi-model concurrency beyond one representative request and one following
request, arbitrary provider failures, crash consistency between API PATCHes,
watcher implementation and installed-app acceptance remain outside TLC's bounds.

Proof boundary: NeverBlocks/NeverWaits and release/rate monitors verify the encoded
actions. Their mutants show sensitivity of that encoding, not behavior of the hub.
Steer writes are disabled by construction after handover; CLI exclusion writers
are separately refused/migrated by runtime tests, not represented as model actors.
Selection includes explicit unknown and aged observations and reset-clock movement.
The reset clock is bounded to two days, so adding one seven-day period implements
projection within this model; runtime handles arbitrarily many periods.


## Partition policy (MODEL_ONLY)

`Partition.tla` models one request with stable allowance, two accounts and
one representative model (Fable or other). At equal healthy account ranks,
`TimedCases` orders both model classes by weekly reset, then five-hour reset,
then A. The runtime conformance test reads those same rows. Zero in both
weekly columns represents missing weekly evidence. With either clock known,
only a known model refusal on the first account can trigger exclusion, and
only if the other account can take the model. `TimedChoiceCorrect` checks
the exclusion set and first cold dispatch. Timed refusal means a model
cooldown or a Fable rejection. A high Fable meter alone counts as uncapped.
The untimed split retains its meter thresholds. Both accounts list the model
except in the untimed non-Fable cases where B may lack it. The model treats
a Fable-only representative rejection as a model cap at equal weekly rank.
The runtime conformance test exercises the header interpretation in both orders.

`NoFailWhileOtherAllowed` covers both classes with clocks, Fable without
clocks, and untimed non-Fable requests when B lacks the model or a known B
cap allows spill. When B lists the model and spill is inactive, an unexpected
B refusal can still fail until the split changes. Actual allowance can be
smaller than the set of accounts without known caps, exercising in-request retry.
The model assumes a known cap remains valid through the request. It excludes
the retry/reset race described above. Both model classes can bind a session.
The model carries that binding and the previous top across epochs. A successful
release clears a binding on an excluded route or on any timed top change,
even when both routes remain eligible. The original split also releases when
A recovers. For untimed non-Fable requests the model assumes A has no Fable cap.

`RecoveredAfterRelease` checks that the binding is clear before the next request
after a timed top change and never points to an excluded account once ready.
The runtime test checks the journal for both previous tops against every
`TimedCases` row. This abstract release assumes success and gives no watcher
delivery or wall-clock guarantee. It has no pending direction across epochs.
`tests/fable/partition-release.test.ts` checks which account must cover a
deferred release when the top or model eligibility changes before the gate opens.

`HubRouting.tla:102–103` keeps a release pending and sets `releaseFrom` to
the previous top on every top change. With two accounts, `ReloadRelease`
(lines 182–183) therefore checks coverage on the current top, matching the
runtime's full-catalog rule. `NewController` leaves exclusions empty, so this
model does not cover the runtime's excluded-top case.

Without clocks the original split still applies. `NonFableOnlyAtCap` is
untimed only because timed priority can legitimately send non-Fable traffic
to A before B is capped. An untimed A binding also qualifies if only A lists
the model, regardless of spill. The runtime fixtures cover both spill settings,
each account first, Fable caps and rejection, and model cooldowns.

Run the following cases with repeated `--case` arguments to the pinned
`check.py` command above. A violation is expected only in a fault injection.

| Configuration | Expected result |
|---|---|
| partition-NoFailWhileOtherAllowed | Pass |
| partition-TimedChoiceCorrect | Pass |
| partition-NonFableOnlyAtCap | Pass |
| partition-RecoveredAfterRelease | Pass |
| partition-no-spill | Pass |
| partition-broken-release | Violates RecoveredAfterRelease |
| partition-fable-excluded-a | Violates NoFailWhileOtherAllowed |
| partition-fable-excluded-b | Violates NoFailWhileOtherAllowed |
| partition-missing-catalog | Violates NoFailWhileOtherAllowed |
| partition-mutant-a | Violates NonFableOnlyAtCap |

The Fable faults inject a hard exclusion without changing actual allowance.
The catalog mutant excludes A even when B lacks the model. The last mutant
removes the untimed non-Fable exclusion and tries B first.
Installed routing and restart require separate live acceptance.
