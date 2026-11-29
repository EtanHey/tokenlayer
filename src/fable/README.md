# Fable partition mode

```sh
tokenlayer fable partition --account <email>
tokenlayer fable partition --no-non-fable-spill
tokenlayer fable partition --non-fable-spill
tokenlayer fable status --json
tokenlayer fable off
```

Partition persists across daemon restarts. Fable prefers account A (the configured
Fable account), with both accounts always eligible for Fable retry. Non-Fable
uses B. When B is known capped for a model, `nonFableSpill` (default true) lifts
that model's exclusion on A; false keeps non-Fable waiting at B's cap. The
checkbox beside Cap policy on the dashboard saves this preference under the
same writer lock without turning partition off. Turning the dashboard split on
now selects partition mode. Historical reserve/strict/spillover flags belong to
the retired manual policy and do not control partition.

A is priority 100 and B 50 normally. When A is known capped for every Fable
model, B is promoted to 100 and A becomes 50. Fable is never excluded on either
account. Non-Fable exclusions are exact ids derived from A's baseline catalog.
Unknown/stale quota is neutral like drain: it does not establish exhaustion,
so it neither promotes B speculatively nor lifts A's non-Fable exclusions.

The shared executor confirms priorities and effective catalogs. Before shrinking
a catalog, it persists the binding-release obligation so failed readback or a
restart cannot lose it. When B recovers, A's non-Fable exclusions return and the
existing rate-limited release clears old bindings. Release can remain pending
until fresh weekly allowance and the five-minute gate permit it. Existing
bindings may survive until that release. No native/live acceptance is claimed
by local fixtures or the MODEL_ONLY partition checks.

# Weekly drain policy

New state defaults to requested `drain`. Existing requested OFF stays OFF,
including migration from a mismatching applied mode. Enable it explicitly:

```sh
tokenlayer fable drain --account <email>
tokenlayer fable off
```

Drain is the single priority/exclusion writer on the adopted two-account
inventory. Every write sets excluded_models=null on BOTH accounts, including
latent wildcard rules invisible in today's catalog. Only a fresh weekly rejection whose reset is still ahead demotes an account.
Staleness never demotes. Otherwise order by the last known weekly reset, advanced
in seven-day steps until it is in the future; the Fable account breaks the final
tie. Unknown utilization is neutral, including when both accounts are unknown. Utilization thresholds, Fable
reserve, strict partition flags, 7d_oi rejections and model cooling do not demote
an account globally. The hub's per-model cooling and retry handle Fable spill:
one rejected Fable attempt per account per cooldown epoch is admitted before
cooling skips that account for Fable. Other models remain eligible.

`set` refuses with guidance to use `drain`. Saved manual/on/auto states migrate
to drain, preserving the configured Fable tie-break account; saved OFF stays OFF. OFF restores normal routing. Replacement
identities still require baseline adoption. Startup applies and reads back the
policy before reporting ON. The regular tick remains 30 s; management quota,
model cooldown and quota_blocked changes plus proxy_usage 429s are checked between
ticks at 1 s intervals. A changed poll starts the next tick immediately. Weekly
ordering changes only on weekly evidence, even when a model-only event wakes it.

After an observed change returns, policy precedes usage-page recovery. For
already-adopted state, initiating the first PATCH awaits management observations
(up to 15 s per observation), plus local lock/scheduling. The discarded
attribution query has been removed from policy execution.
No confirmed-write bound is claimed during API failure. OFF recovery duties also
run in a separate finally after policy on every daemon tick, including catalog,
inventory and transport failures. Drain failures persist DEGRADED and their reason.
Manual reconcile is unchanged. PATCHes occur only when read-back priorities or
exclusions differ. Traffic timestamps and cooldown countdowns do not wake policy;
meter status/reset changes, cooldown presence and new 429s do.

When the top account changes, a durable pending release toggles ONLY the quoted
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
numeric duration. Installed watcher delivery and in-flight behavior still require
lead-owned live acceptance. No credential is disabled. Existing session hits can continue
on their old account until the pending reload takes effect.

Release requires another account with fresh weekly allowance. It retries on
later ticks and across restarts. At most one controlled attempt per FIVE minutes
limits global binding churn from noisy observations; an ambiguous failed attempt
counts too. Failure backoff grows 1–30 s but cannot bypass that five-minute gate.
Status says affinity refresh pending while a deferred/failed release remains.
proxy_usage session attribution is only a lagged diagnostic inference, not an
inventory or precondition for a global flush.

The config helper keeps at most three timestamped backups beside the file (0600), writes an exclusive
same-directory temp file, fsyncs, preserves owner/group/mode, renames and fsyncs
the directory. It parses YAML before/after and compares the entire readback to
an expected one-scalar change. Mismatch restores the backup and reports a fixed
error, never config contents. Symlinks, hardlinks, invalid UTF-8 and unexpected values refuse.
Failed renames remove the private temp. The entire edit holds hubupdate's `run.lock`
(default hubupdate state directory; fixture override TOKENLAYER_HUBUPDATE_LOCK),
so an active updater defers the release. A final mtime/inode/content-hash check
also aborts before rename if another writer changed the file. Uncoordinated writers
can still race an OS rename; filesystem compare-and-swap is not claimed.
Only fixture configs were exercised in this lane. The lead owns actual deployment,
legacy daemon shutdown, installed-hub acknowledgement and live acceptance.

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
level is unknown and the plan stays UNKNOWN. A present hub reading always wins,
and an unconfirmed reset press drops history too. `plan` marks these credentials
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

An unconfirmed reset press makes the count UNKNOWN: auto waits until the count is confirmed.

`fable run` reconciles external Claude usage-page resets even while policy is OFF.
For adopted Claude OAuth credentials (active or explicitly quota-errored) with only long quota cooldowns
(at least one hour remaining), it checks usage metadata through the hub API-call
endpoint at most once per three minutes when a cooled model has no other active,
neither disabled nor unavailable Claude OAuth credential free of a covering cooldown.
Any policy exclusion keeps the three-minute rate.
Otherwise it checks every 30 minutes: a reset on an account whose models another
account still serves is noticed within 30 minutes instead of three. Unknown route
observations keep the three-minute cadence. The last check records its urgency.
The check time is saved
before I/O, including failures, so restarts retain the cadence. It never reads
OAuth secrets or logs upstream bodies/headers.

When the provider returns a usable `limits[]` list, recovery uses the snapshot
that latched each cooldown: `model_quotas[model_key]` for model scope, `quota` for
credential scope. A rejected header status or utilization of at least 99% marks
an exhausted meter. Its `7d` headers map to `weekly_all`, and `7d_oi` to every
`weekly_scoped` entry, regardless of display name. Every exhausted meter must now
report at most 50% usage, and no entry may report 95% or more. A snapshot without
an exhausted meter cannot prove recovery, even when all provider meters are low.
Every list entry needs a string kind, a finite numeric percent in [0, 100], and
a valid ISO reset time in the future; one malformed or stale entry makes the
whole list unusable and the check UNKNOWN, with no reset attempt.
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
Direct recovery permits at most three attempts per credential per validated
weekly reset window, persisting the count before each POST across restarts.
Readback records `cleared` or
`unconfirmed`; neither proves a successful inference. Superseded passive quota
snapshots become UNKNOWN for policy decisions until new upstream observations
arrive, restoring normal routing instead of reapplying a stale rejection.
Reset inventory is never decremented or confirmed by reconciliation.
An unconfirmed clear retains cap policy while its quota cooldown remains active.
On the fallback path, natural weekly advancement permits one attempt without
proving that a separate Fable meter recovered; an early window move requires
the manual fallback. Direct-meter evidence does not depend on the window moving.

`tokenlayer fable reconcile` performs one pass with the same cadence and safety
checks. `status` and dry-run `plan` never trigger reconciliation. If conservative
evidence rules prevent automatic recovery after a known human reset, use
`tokenlayer fable reset-pressed --account <email> --op-id <unique-id>` to report
that press and attempt local recovery; reuse its operation id on retry. This
manual command updates reset bookkeeping, unless `--skip-count` is supplied for
recovery of an already-accounted press. No command presses Anthropic's reset.

Expiry requires the Fable observation to precede its reset, and a fresh weekly observation strictly after that boundary with a still-future reset. Post-reset rejections and contradictory timing keep their cap policy.

History fallback requires a valid observation strictly before its reset and no future observation timestamp. Contradictory or invalid history stays UNKNOWN. A legitimate passed reset remains an explicitly estimated new window. Estimated exhausted accounts exclude non-Fable models from their hub catalog; reserve conflicts still exclude them on A as well. When reserve and strict partition policy permit, usable fresh A ranks above estimated B (A100/B50); there is no implicit cold-account exploration policy. History query timeouts abort the HTTP request and clear their timer on settlement.
