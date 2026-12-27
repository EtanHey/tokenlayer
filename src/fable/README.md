# Automatic Fable routing

```sh
tokenlayer fable partition
tokenlayer fable plan
tokenlayer fable status --json
tokenlayer fable off
```

By default, with a known reset on either account, partition gives every model, including
Fable, the same priority order by earliest projected weekly reset. A five-hour
reset breaks ties. A matching recovery meter can supply a missing weekly
reset. Reset-first drains the top account until the provider refuses it,
Fable included. A weekly warning or a high Fable meter keeps the same order.
Weekly exhaustion (100%), rejection, a credential cooldown or unavailability
moves the account behind usable alternatives. A past reset rolls forward by
whole weeks and the previous window's usage expires.

Both accounts normally stay eligible. On a quota refusal the hub uses
`request-retry` and rebinds session affinity to try the other eligible account
within the same request, without waiting for a controller tick. A model cooldown
or Fable rejection excludes the affected model on the top account only when
the other account can take it and at least one model stays on the top account.
If every model would move, the other account takes first priority for all
models and both catalogs stay open. A transient refresh or a past 429 message
alone leaves priority unchanged.

The unified status represents one quota window. A Fable claim or a rejected
`7d_oi` alongside an allowed `7d` scopes the refusal to Fable unless the claim
names a shared window. An explicit weekly or five-hour refusal still blocks
the account. Reset-first uses the newest fresh Fable status from the account
or Fable model snapshot, so later ordinary traffic cannot erase that refusal
by omitting the Fable headers. A refusal needs no utilization reading.

With no weekly or five-hour reset, the original partition applies. Fable
prefers the adopted account (A). Other models go to B, with spill to A
when enabled and B is capped for that model. If B's baseline catalog lacks
a model, A keeps it even with spill disabled. This also holds for `--fable-on-a`.

`tokenlayer fable partition --fable-on-a` restores this split even with known resets.
`tokenlayer fable partition --reset-first` restores the default. Plain `partition` keeps the saved choice.

The controller checks `TOKENLAYER_FABLE_ACCOUNT` first, then the saved
`fableAccount`. Without either, it requires exactly one baseline credential
with an `@heyman.net` email before applying policy.

If an older version left an account without any models, turn routing OFF
(`tokenlayer fable off`), then ON (`tokenlayer fable partition`).
Requested OFF survives restart and restores both credentials to normal. The
old `drain` CLI name is an alias for enabling partition. The next ON
tick replaces saved manual and drain preferences. The CLI accepts legacy
account choice, non-Fable spill, strict, reserve and spillover flags for
compatibility. The old planners remain for historical proof. The
dashboard's Fable split button uses the same `off` and `partition` operations,
with confirmation before sending the request. The former dashboard write routes
return HTTP 410 after login and CSRF checks.

Policy runs before usage recovery. The controller ticks every 30 seconds and
can wake early from one-second management polls for quota status/reset,
cooldown or newly observed rejection changes. The writer confirms priorities
and catalogs through the management API. Before the first PATCH it journals
an affinity release for any catalog shrink or any change of the top account
under reset-first ordering, in either direction. Before removing models from
one account, partition updates its peer first if needed and confirms the peer
lists every model being removed. Priorities can briefly tie during a swap.
Both catalogs can stay open
while a session remains bound to the old top. With no reset times or with
`--fable-on-a`, a priority change triggers release when A recovers or when
A has no Fable model and B takes over the entire catalog.
An unchanged top and unchanged catalogs create no new obligation. A pending
release survives failed readback and restart, and the usage check that follows a
failed pass: that check starts from the state the pass saved. If the file cannot
be read then, the check is skipped, the log says so, and nothing is written over it.

A pending release toggles only the quoted
`routing.session-affinity-ttl` value between `"1h"` and `"3599s"` in
`/opt/homebrew/etc/cliproxyapi.conf` (override TOKENLAYER_HUB_CONFIG). This requires
a normal two-space routing mapping with that scalar on its own line; unsupported
layouts/values refuse edits. Upstream CLIProxyAPI v8.0.80 source was independently read for this fix:
[`sdk/cliproxy/service_config.go:84-90`](https://github.com/router-for-me/CLIProxyAPI/blob/v8.0.80/sdk/cliproxy/service_config.go#L84-L90)
parses the scalar with `time.ParseDuration`; lines 58-63 store a numeric duration.
[`service_config.go:282-285`](https://github.com/router-for-me/CLIProxyAPI/blob/v8.0.80/sdk/cliproxy/service_config.go#L282-L285)
replaces the selector only when normalized routing state differs.
[`service_config.go:108-134`](https://github.com/router-for-me/CLIProxyAPI/blob/v8.0.80/sdk/cliproxy/service_config.go#L108-L134)
constructs a new affinity wrapper, and
[`sdk/cliproxy/auth/selector.go:1584-1603`](https://github.com/router-for-me/CLIProxyAPI/blob/v8.0.80/sdk/cliproxy/auth/selector.go#L1584-L1603)
allocates `NewSessionCache(cfg.TTL)`. Thus 3600 and 3599 seconds rebuild it;
`1h` and `3600s` do not. The model now clears bindings on a successful changed
numeric duration. On 12 Dec at 05:59:07Z the lead manually toggled
`"3599s"` to `"1h"` on the live hub. The watcher applied the change and the
bound session's next request landed on the new top. This verified watcher
delivery for that toggle. In-flight behavior and automatic controller delivery
still need separate live verification. No credential is disabled.

A partition tick uses the plan it confirmed by readback. A standalone retry
recomputes the plan and waits unless it is ON. Both use fresh observations
to check weekly allowance. If the top excludes no models, the controller
checks the current top, even after a flip back, because sessions could have
bound to the interim top. If the top excludes any model, the controller keeps
the journaled direction and checks the destination, whether a catalog shrink
or a top change created the entry. For example, when B regains the lead and
excludes Fable again, the global reload waits for fresh allowance on A.
That can delay moving other sessions to B, but only A can take Fable.

The controller retries on later ticks and across restarts. It limits global
binding churn to one controlled attempt every five minutes, including ambiguous
failures. Failure backoff grows 1–30 s but cannot bypass that five-minute gate.
While the routing is ON and a deferred/failed release remains, the reason (`fable status` and the
saved state) says affinity refresh pending. If a hub upgrade held the last try back, it adds why, for
example `(routing reload held back: a hub upgrade is unfinished)`, until a later try succeeds or fails
for another reason, or the reload waits for another account's allowance instead; the controller's log
says it once per change, also when the rest of the pass fails. After a failed rollback that lasts
until a person [clears the upgrade](../hubupdate/README.md). Any other error of the reload is not
quoted, since it may carry a path.
proxy_usage session attribution is only a lagged diagnostic inference, not an
inventory or precondition for a global flush.

The config helper keeps at most three timestamped backups beside the file (0600), writes an exclusive
same-directory temp file, fsyncs, preserves owner/group/mode, renames and fsyncs
the directory. It parses YAML before/after and compares the entire readback to
an expected one-scalar change. Mismatch restores the backup and reports a fixed
error, never config contents. Symlinks, hardlinks, invalid UTF-8 and unexpected values refuse.
Failed renames remove the private temp. The entire edit holds hubupdate's `run.lock`
(default hubupdate state directory; fixture override TOKENLAYER_HUBUPDATE_LOCK),
so an active updater defers the release. So does an unfinished upgrade, whose next run puts its
saved config back, and an upgrade `state.json` beside the lock that cannot be read (the same guard as
[the hub's answer](../../docs/hub-answers.md)). A final mtime/inode/content-hash check
also aborts before rename if another writer changed the file. Uncoordinated writers
can still race an OS rename; filesystem compare-and-swap is not claimed.
The controller tests use fixture configs. The lead owns deployment and live
acceptance.

Formal properties, environment-limit witnesses, exact bounds and fairness are in
[formal/hub-routing/README.md](../../formal/hub-routing/README.md). A model/test
pass is not installation or live proof.

# Historical manual partition policy v2 (retired CLI)

The following describes retained internal planning/proof code for prior receipts.
`set` no longer enables it, and daemon migration never resumes this mode.


The legacy switch defaulted to OFF. The Fable sidecar is the single writer of
`excluded_models` and `priority` on the two adopted credentials. Stop any older
sidecar before enabling this version. Catalog equality proves registered models,
not the absence of rules affecting future models; same-identity external rule
changes cannot be detected through this API.

`tokenlayer fable set --account <email>` requests ON. Non-Fable prefers B100 and
spills to A50. Strict is optional (`--strict` / `--no-strict`) and excludes only
concrete models B can currently serve. Active session affinity slides on every
hit; priority alone does not migrate existing sessions.

The Fable reserve is on by default: inferred non-Fable usage is
`7d - 0.5 * 7d_oi`, confidence medium. Missing Fable readings use `7d` conservatively.
A Fable reading whose reset has passed is expired, so it counts as zero use and
not rejected, but only when a fresh weekly signal shows a later window. An idle
account's Fable reading only refreshes on a Fable request, so after a weekly
reset it would otherwise keep refusing. A stale reading whose reset is still
ahead, or one with no reset time, still refuses.
The hub learns weekly use only from responses it serves, so an idle credential
(and every credential after a hub restart) can have no weekly reading. Then the
switch reads the hub's last served weekly reading from ClickHouse `proxy_usage`
(exact `7d` key, 14 days, one SELECT; never a model request). If that reading's
reset has passed, the credential is in a new window the hub has served nothing in:
usable, estimated at zero use. If its reset is still ahead, the reading is a
lower bound: rejected or at `weeklyExhaustedAt` means exhausted; below that the
level is unknown and the plan stays UNKNOWN. A present hub reading always wins.
The controller discards history when its automatic cooldown recovery
supersedes the corresponding quota snapshot. `plan` marks these credentials
in `weeklyEstimated` and the reason. Usable fresh capacity ranks above estimates
when reserve and strict partition policy permit; exhausted estimates exclude
non-Fable models in the routing catalog.
At 0.45 the reserve excludes non-Fable from A even if B cannot serve it. That
conflict is DEGRADED. `set --allow-non-fable-on-fable-account` persists an override;
`set --protect-fable-reserve` restores protection. These commands use the saved
account when `--account` is omitted.

`tokenlayer fable off` restores both fields to null on both credentials without
the dashboard or daemon. It durably saves requested OFF before contacting the
hub. If unreachable, it exits 3 with the saved-request message; the daemon applies
OFF on its next reachable tick and never reasserts ON over requested OFF. OFF
nulls both rules on both baseline identities, then checks current catalogs against
the current registry and each other, plus priority field absence. Added or retired
models never require baseline adoption for OFF. Identity checks still apply.
Absent and null have equivalent runtime meaning on the attested installed hub
version. `status --json` uses indexed account arrays for desired maps (including
pending plans), omits the private baseline inventory, and exposes requested intent,
independently observed applied status, a reason, and any pending operation.
APPLYING/UNKNOWN never imply confirmed ON. Interrupted operations replan from
actual API observations. The daemon replans every 30 seconds; upstream failures
between ticks can interrupt availability.

WAIT_AT_CAP applies only to a real Fable cap (7d_oi rejected or at fableCapAt)
with spillover off (or auto without confirmed zero). A model cooldown alone is
transient: B serves Fable regardless of spillover, applied is DEGRADED, and the reason identifies the failure. Stale
but present signals on A also allow B to serve Fable. NO_UPSTREAM leaves both
catalogs unrestricted for that model. RESERVE_CONFLICT is the explicit D2 override
of the last-route rule for non-Fable. Missing weekly data or stale B observations
restore baseline policy and result in UNKNOWN.

Baseline import is limited to the digests of the exact lead-attested Nov 10
inventory (name/id, auth_index, email). It runs under the shared kernel lock and
records full model catalogs and provenance. Legacy pending operations are
replanned, not blindly replayed. Replacement inventory refuses ON policy writes and OFF refuses changed identity bindings.
`tokenlayer fable baseline adopt --credential <exact-name>` explicitly clears
both fields on that credential, reads its full catalog, and binds a new baseline.
Adopt each unrecognized identity before policy writes. This command is an explicit
adoption of normal routing, not a capture of unknown exclusion rules.

The executor expands all obsolete exclusions, sets priorities, and then refreshes
both catalogs and inventory before each restriction. Exact concrete catalogs and
priority readbacks must match. An empty 200 catalog is an error. Ambiguous PATCH
responses require the same readbacks as acknowledged responses. Every restriction
checks remaining usable routes and records permitted policy exceptions.

The executor's optional proof hook fixes writes to one non-Fable credential and
always reports UNKNOWN. It is for bounded operational receipts, not a CLI mode.

## Reset accounting and cooldown recovery

The controller checks adopted, active or quota-errored Claude OAuth accounts
about every five minutes, including while routing is OFF. Polls are sequential
under the existing writer lock and reuse the hub's existing usage API call and
15-second HTTP timeout. A failed check retains the previous successful meters
and public balance. Attempt timing survives restarts, including failures.

An account is checked about every minute instead while it holds a cooldown this
controller may clear, on a model no other account can serve. After an early reset
the hub then serves again in about a minute, a minute and a half at most when the
controller ticks normally. Another account can serve a model when it is adopted,
active and available, its adopted catalog has the model, the routing policy does
not exclude it there, no cooldown covers it, and its own usage read from the last
ten minutes is under 100% for the week and for a five-hour window that has not
ended (and for Fable's own limit, when the model is Fable). Anything missing or
malformed counts as unable to serve, except that state saved before the five-hour
reading was kept, or a read that names no such window, says nothing against it.

After a clear attempt, whatever came of it, the next check of that account waits
the ordinary five minutes. A weekly window allows three attempts, and the fast
checks stop once they are spent. They also stop while the hub repeats a refusal
that an attempt already used, because only a new one can be cleared.

Failed usage reads in a row double the wait: about two, then four, then five
minutes. The next good read ends that. The most this controller asks the provider
is 66 reads an hour per account (the limit is 55 seconds, so 60 at the normal
30-second tick), 12 an hour once it keeps refusing, and 12 an hour in the ordinary
case. The ratchet row `hub_refuses_with_room` reads on its own, every 15 minutes:
up to 4 more an hour for each account that holds a lasting quota cooldown.
`reconcile` runs one pass with the same cadence. `status` and `plan` do not poll.

The controller compares consecutive fresh, same-source samples with the same
reset time. It reads `weekly_all` (or legacy `seven_day`) and only the
`weekly_scoped` entry whose model display name is Fable. Fresh hub `7d` and
`7d_oi` signals are fallbacks for missing meters. A drop of at least 40
percentage points to 5% or less can signal a reset. To explain a shared weekly
drop, the controller matches the Fable limit's index in `weekly_scoped_shares`
and uses `used_percent_of_weekly` from the sample before the drop. When that
value is missing, it multiplies the prior Fable meter by the reported
`allowance_percent_of_weekly`. Without either share value, the comparable
Fable drop bounds its weekly contribution at 100% allowance. Without a
comparable Fable drop, there is no evidence to bound its contribution.

A weekly collapse at least 15 percentage points larger than the Fable
contribution classifies as weekly. That margin allows for rounding and lag.
When both meters collapse and this residual falls short, the controller uses the
ledger's known grant kind. An unknown kind, including accounts whose grant
types cannot be distinguished, defaults to Fable and leaves the balance alone.
Window rollovers, small changes and source changes establish a new baseline
without charging a reset. Detection of a grant that changes `resets_at`
remains unverified until a real reset is observed.

`resets[account]` stores `left` (a number or null), `kind` (`fable`, `weekly`,
or `unknown`), `confirmedByEtan` and optional `confirmedZero`, `expiresAt`,
`checkedAt`, `lastUsedAt` and `source` (`etan` or `detected`). Old entries
without kind read as `unknown`. The usage endpoint supplies no grant count.
The CLI seeds a confirmed balance and emits a `resets-set` event:

```sh
tokenlayer fable resets set --account <email> --left <count> --confirmed --kind fable --expires <ISO>
```

A detected reset stamps `lastUsedAt` and emits `reset-used` with source
`detected`. Only a matching known balance is debited, with a floor of zero.
A successful evaluation stamps `checkedAt`. At expiry status and the
dashboard read zero while the stored balance preserves its history.
Expiry comes from the seed.

Cooldown recovery still requires an adopted identity and only long quota
cooldowns (at least one hour remaining).

When the provider returns a usable `limits[]` list, recovery uses the snapshot
that latched each cooldown: `model_quotas[model_key]` for model scope, `quota` for
credential scope. A rejected header status or utilization of at least 99% marks
an exhausted meter. Its `7d` headers map to `weekly_all`, and `7d_oi` to every
`weekly_scoped` entry, regardless of display name. Every exhausted meter must now
report at most 50% usage, and no entry may report 95% or more. A snapshot without
an exhausted meter cannot prove recovery, even when all provider meters are low.
Every list entry needs a string kind and a finite numeric percent in [0, 100].
Only 0% with a missing or null reset time counts as idle. It counts as a
successful read and shows room, but supplies no dated meter for reset detection.
During an idle week the controller keeps the last dated pair separately for
weekly reset detection. Only a matching dated week can prove the drop. A reset
already detected during the gap discards that pair.
An idle attempt carries forward the count unless its dated week has ended.
The first dated read binds both the count and the last attempt to that week,
even when the provider omits the list.
All other entries need a valid future ISO reset time. One malformed or stale
entry makes the whole list unusable and the check UNKNOWN, with no reset attempt.
An empty list or a list without a needed meter refuses recovery.
A cooled model with no saved quota snapshot blocks recovery for the credential.
Only the `7d` and `7d_oi` headers select exhausted meters; representative-claim
and five-hour headers do not select them.

Only an absent or null list retains the shared-weekly fallback: a same-window
drop of at least 50 percentage points from a prior observation of 90% or more,
or a naturally advanced reset window, with at most 50% currently used.
A present exhausted or invalid five-hour window prevents recovery on both paths;
null/missing windows remain UNKNOWN. Disabled credentials, auth failures,
short throttles, unchanged usage and ambiguous evidence do not release caches.
Identity and quota/cooldown observations are rechecked after metadata awaits.

Only the exact credential's local routing cooldown is reset. Durable attempt
snapshot hashes allow only one direct-meter attempt per latching snapshot, across
restarts and ambiguous attempts. A new rejection snapshot can qualify again in
the same weekly window; the fallback still suppresses repeats by allowance.
Both response shapes share at most three attempts per credential per validated
weekly reset window, persisting the count before each POST across restarts.
Readback records `cleared` or
`unconfirmed`; neither proves a successful inference. Superseded passive quota
snapshots become UNKNOWN for policy decisions until new upstream observations
arrive, restoring normal routing instead of reapplying a stale rejection.
The page and the usage file drop the same snapshots (`current-readings.ts`).
An unconfirmed clear retains cap policy while its quota cooldown remains active.
On the fallback path, natural weekly advancement permits one attempt without
proving that a separate Fable meter recovered; an early window move requires
the manual fallback. Direct-meter evidence does not depend on the window moving.

If conservative
evidence rules prevent automatic recovery after a known human reset, use
`tokenlayer fable reset-pressed --account <email> --op-id <unique-id>` to report
the reset and attempt local cooldown recovery. Reuse its operation id on
retry. The CLI records the recovery outcome and leaves the balance and meter
baseline intact. Use `resets set` to reconcile a confirmed balance.

Expiry requires the Fable observation to precede its reset, and a fresh weekly observation strictly after that boundary with a still-future reset. Post-reset rejections and contradictory timing keep their cap policy.

History fallback requires a valid observation strictly before its reset and no future observation timestamp. Contradictory or invalid history stays UNKNOWN. A legitimate passed reset remains an explicitly estimated new window. Estimated exhausted accounts exclude non-Fable models from their hub catalog; reserve conflicts still exclude them on A as well. When reserve and strict partition policy permit, usable fresh A ranks above estimated B (A100/B50); there is no implicit cold-account exploration policy. History query timeouts abort the HTTP request and clear their timer on settlement.
