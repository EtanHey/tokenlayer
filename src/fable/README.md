# Reload-release revision: still NOT_READY_FOR_DEPLOYMENT

The lead's follow-up ruling replaces the historical disable-based draft below.
No product path disables or enables a credential. `src/fable/reload.ts` toggles
only the quoted TTL scalar `routing.session-affinity-ttl` between `1h` and
`3600s`. The default path is `/opt/homebrew/etc/cliproxyapi.conf`, configurable by
TOKENLAYER_HUB_CONFIG. It is used only after the top account changes, with a
persisted pending reload. Five minutes between successful reloads avoids global
binding-cache churn from noisy quota readings; failed attempts back off 1–30s
and deferred work is reconsidered on later ticks. An observed-allowed alternative
for every registered model is required. Session attribution remains diagnostic;
a global selector reload does not require a complete binding inventory.

The helper uses a same-directory atomic temp/rename with file and directory
fsync, preserves mode/uid/gid and a timestamped backup, parses YAML before and
after, and compares the entire readback against the expected one-scalar change.
Mismatch restores the backup and reports a fixed error without config contents.
Unsupported layouts/TTL spellings and invalid UTF-8 refuse writes. All exercised
paths used fixture files under the worktree. No live config was opened or edited.

The former disable race now passes in the reload model. A separate Target trace
still violates the retained strict availability monitor during reset amid retry,
with release completely absent; the no-release control reproduces it. The monitor
currently aliases all quota-allowed failures to preference failures. No monitor
was weakened. See the collab and `.local/receipts-reload-reset-current/run-zhptz606`.
Implementation and formal integration remain incomplete pending the lead's next
ruling; bounded lag, reload rate/timing correspondence, full-suite splitting and
review are not claimed complete. Historical draft text follows for provenance.

# Drain policy (C1, NOT READY FOR DEPLOYMENT)

New state defaults to requested `drain`. Existing persisted OFF remains OFF.
The lead explicitly selects `tokenlayer fable drain --account <email>` to opt an
existing installation in. `fable off` remains the explicit restore command.
Legacy `set` still selects manual partition mode; its rules below are not drain.

Drain clears excluded_models to null on BOTH adopted accounts on every write,
including latent wildcard exclusions that do not affect today's catalog. It
orders fresh observed allowance first, unknown next, fresh rejection last;
weekly reset breaks ties within a rank, then the configured Fable account.
The configured Fable account also uses its 7d_oi rejection. Utilization caps,
reserve and strict options never exclude a model in drain. Hub quota retry and
rebind-on quota must remain enabled; preference itself never inserts a wait.
Startup applies/readbacks before printing a confirmed ON result.

The normal tick is 30 seconds; between ticks the loop checks management quota,
cooldown and quota_blocked state plus new proxy_usage 429s every second. A changed
observation triggers the next pass. Polls and writes have network timeouts, so
there is NO absolute wall-clock bound during an API outage or a release retry.
Under responsive APIs the detection bound is one polling interval plus the poll
I/O, followed by reconciliation and write I/O. The first poll establishes a
baseline, so an event in that initial interval can wait until the regular tick.
OFF-mode usage-page reset reconciliation also runs in drain.

A priority change releases the account LEFT, never the new preferred account.
Recent proxy_usage session_id attribution (five minutes) infers bindings; no API
exposes the actual binding map. Lag can miss a binding; the model must account
for that rather than calling the query an authoritative inventory. Disable is
refused unless the alternative has fresh allowance for ALL registered models.
Both PATCHes retry with exponential backoff (1s to 30s), with durable phase saved
before I/O. Ambiguous disable is treated as possibly committed: enable is still
mandatory. Startup resumes an interrupted release even if OFF was requested.

**Open safety issue:** an alternative can reject AFTER the old account is
disabled and BEFORE enable succeeds. Eventual-success fairness guarantees eventual
re-enable, but cannot prevent a request from failing in that finite gap. This
implementation is a review artifact, not a live-green controller.

# Legacy manual partition policy v2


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
