# Hub routing: Current witnesses and weekly-only Target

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
| FreshChoiceCorrect | First dispatch with no live binding, after the latest policy write, with fresh truthful weekly observations/reset times: choose a weekly-allowed, hub-eligible account with earliest weekly reset; configured Fable account breaks ties. |
| FableCoolingAdmission | A Fable-rejected account may receive one Fable try before its model cooldown is learned. At most one rejected Fable attempt per account per cooldown epoch; cooldown expiry or reset starts a new epoch. |
| ConvergesWhenFresh | In the stable fresh/healthy convergence configuration, non-preferred bindings eventually clear or move. Poll/rate progress and eventual successful reload are fair. |
| SingleWriter | Handover stops the old/steer writer before starting drain; steer starts running in the witness case but its new binary cannot write. |
| NoStaleAsCurrent / NoFalseActive | Render-time aging of per-window observations and active candidates. This is the usage consumer contract; its implementation belongs to U1. |
| ReleaseSafety | A successful or failed reload leaves request pc, flight, tried set and model cooling unchanged. |
| ReloadRateLimit / BoundedReplanLag | At least five abstract minute ticks between attempts; observed changes replan within two logical polling ticks. |

Ordering uses **weekly only**: fresh-allowed, unknown, fresh-rejected, then weekly
reset, then Fable tie-break. A Fable-only rejection or model cooldown never lowers
an account globally. A 429 cools only the serving account/model. Cold-choice
monitoring captures binding existence BEFORE dispatch; it does not recompute
eligibility after a later cooldown change. The clean-selection property excludes
cooling/disabled accounts from its eligible set, as the actual selector does.

F2's finite observation-to-write interval is covered by bounded lag, not an
instantaneous latest-observation oracle. Runtime polling is 1 s with a 30 s
fallback deadline; poll I/O counts toward that deadline. Once a changed poll
returns, drain writes before usage-page reconciliation. With already-adopted
state, before the first PATCH it awaits one management observation (15 s timeout)
and best-effort attribution (5 s timeout): at most 20 s of awaited I/O to initiate
the first write, plus local scheduling/lock work. There is no successful-write
bound during transport outage. Startup reports ON only after policy readbacks.

Reload is a global selector refresh: all bindings clear, in-flight requests and
mid-retry tried/cooldown state remain intact. The model abstracts the watched
TTL scalar mutation and 150 ms debounce, supplied by upstream 8.0.80 recon; no
live acknowledgement is assumed. RateTick is one minute, PollTick one observer
step. Runtime and model constants are checked by formal-conformance.test.ts.
The runtime's maximum 30 s backoff is subsumed by the conservative five-minute
attempt gate. This gate counts ambiguous failures too; rollback is part of the
same controlled attempt. The model does not count internal watcher events.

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
