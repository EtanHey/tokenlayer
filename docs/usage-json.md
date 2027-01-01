# Keyless usage snapshot (M4)

The launch agent runs `src/usage/main.ts` every 60 seconds. BatchMode SSH to `m1`
sources the management key on M1 and reads credentials and Claude OAuth catalogs. The key
never enters the M4 environment or filesystem. Remote stderr and exception text
are discarded. The remote shell builtin printf pipes the key to Bun over stdin.
Bun sets the Authorization header in memory and refuses redirects. No key appears
in argv or a header file. The only published hub error is `hub unavailable`.

`~/.config/tokenlayer/usage.json` contains Claude OAuth accounts plus a `vendors` block (below). Labels are
`labelHash(auth_index || id)` from `src/lib/hash.ts`: 16 hex characters using the
shared `tokenlayer:v1:` domain prefix. The hub credential auth_index is preferred over
the filename (which may contain an email). Labels equal steer and
proxy_usage credential values, allowing direct joins. The prefix is public, not a
secret salt; this is pseudonymization, not protection against guessing known IDs.
Old eight-character labels are rejected on stale reload and replaced on the next
successful refresh. Raw identifiers,
emails and headers are excluded. All persisted strings pass through `redactDeep`.
Fractions become percentages; absent windows remain null. A known reset at or
before the collection time becomes `{used_pct:0,resets_at:null,rolled_over:true}`
for either window unless the account is still blocked. A quota refusal lasts
until its own window resets. Without a known reset it still counts. The writer
does not invent a new reset time. A blocked account is rejected. Otherwise,
utilization or rollover makes it allowed, and without either its status is unknown.
A refusal that belongs only to the Fable window (representative claim
`seven_day_oi`, or the Fable window rejected while `7d` allows) does not reject
the account. For ordinary requests the writer ignores model-scoped Fable
cooldowns for `model_not_supported`, `not_found`, `transient_error` and
`transient_rate_limit`. It also ignores a model-scoped Fable cooldown when the
hub reports `reason: "unknown"` with numeric `http_status: 529` (overloaded).
These faults give no evidence of shared quota exhaustion.
It ignores a Fable model `quota` cooldown only if neither shared window (5 hours
or 7 days) shows at least 99% used with a future reset. The last reading can
stop at 99% just before a quota refusal. Credential cooldowns and all other
reasons, including `credential_quota`, `cloudflare_challenge`, missing reasons
and other unknowns, still block.
If Fable is the only recorded model and the hub reports
an account error with a retry time, the account stays rejected.
Stale projection preserves the rollover marker and remains marked stale.
Snapshot freshness describes collection time; unexpired utilization still comes
from passive last-response headers, not a new upstream usage probe.

`active` marks the account the hub picks for an ordinary (non-Fable) request.
The highest applied priority wins among non-rejected accounts that do not exclude
ordinary models. Ties use ascending credential ID (`Auth.ID`) byte order.
The credentials list currently omits `excluded_models`. In the same SSH session,
the writer reads `GET /v8/management/credentials/models?name=<encoded Auth.ID>`
once per Claude OAuth account in parallel, with a three-second timeout per request.
Only a yes/no/unknown result accompanies each credential back to the writer.
A catalog qualifies if it contains at least one `claude-` model outside `claude-fable-`.
This checks ordinary availability in general, not support for a specific model.

When the list also supplies `excluded_models`, only an array of strings counts. The writer trims each
pattern, lowercases it and ignores empty patterns, as the hub does; only `*` is a
wildcard. A pattern is Fable-only when a piece of it between wildcards contains
`fable`, because every model it can match then contains `fable` and no ordinary
Claude model does. Any other pattern, including an ambiguous one such as `*able-5-2`
or a model name the writer has never seen, excludes the account from the ordinary
choice. The writer uses the effective catalog without reading global settings.

Top-level `catalog_incomplete` is true if any Claude OAuth catalog is unavailable,
empty or malformed. Fresh quota readings still publish. An account whose catalog could
not be read counts as unknown, not ineligible: the hub still routes to it, so it keeps
its place in priority order (only a catalog that lacks every ordinary model, or an
ordinary exclusion, removes an account). An outage preserves the previous flag
and treats older snapshots without it as incomplete.
If all candidates exclude ordinary models, the same priority and tie rules
apply across all non-rejected accounts. A stale winner is cleared without selecting a replacement.
The controller may route Fable separately, and session affinity can keep a running
session on its previous account.

Each published account adds `stale`, `observation_age_s` and `last_status`.
`ACCOUNT_STALE_MS` is five minutes: five 60-second writer cycles and twenty
15-second drain cycles, matching the dashboard's existing Claude freshness bound.
The newest valid `observed_at`, `weekly_observed_at` or `fable_observed_at` determines
age in seconds. More than five minutes old, missing, or future-dated means
`stale: true`, `status: "stale"` and `active: false`. Unknown age is null.
`last_status` retains the last raw derived status (`allowed`, `rejected`, `unknown`).
Percentages and individual window timestamps remain available as historical readings;
a fresh Fable observation does not make an old weekly reading fresh. Readers using
a particular window must still check that window's observation time.

The top-level shape and whole-snapshot `stale` retain their existing meaning.
On failure, previous accounts and timestamp survive with top-level stale=true and a
fixed error; per-account ages are recomputed at publication time, including when
loading a snapshot from before these additive fields existed.
Before any successful retrieval the timestamp is null and accounts empty. Consumers
must check stale. Writes use an exclusive temporary file, chmod 644 and atomic rename.
SSH connects within 10 seconds and has an overall subprocess deadline of 25 seconds.

## Vendors (not on the hub)

`vendors.{codex,cursor,antigravity}` start with T3 Code's provider caches
(`~/.t3/caches/<instance>.json` → `usageLimits`), read on every run,
hub or no hub. Each has `pct` (the fullest window still before its own reset; on a tie, the one that
resets last; an expired window never hides a current one),
`window`, `resets_at`, `observed_at`, `source` (`t3-cache:<instance>`), `stale` and
`windows[]`. Only numbers, timestamps, short window ids and each window's `kind` are copied;
Codex and Grok Build (`cursor`) keep only their main allowances (the transfer's id allowlist),
never a model-scoped limit, judged by the transfer's own rules (first readable window of each id, in
allowlist order; a window name the transfer does not accept becomes null). A window whose supplied reset
does not parse is dropped; one with no reset is still a reading. `stale` is true
when the observation is over 10 minutes old, more than one minute in the future,
or every window has passed its reset (the binding one then has too). These stale readings retain their numbers without
`last_error`; consumers must gate those numbers on `stale`. Unavailable readings
have null numbers, `stale: true` and a fixed `last_error`; a cache with no usage at all gets a
`note` listing its top-level key names. Kiro was retired on 2026-12-04: its cache is not
normalized and there is no `vendors.kiro` (consumers such as golems `schedule-provider.mjs`
already read an absent driver as unknown).

T3 can stop refreshing Codex while idle. When its selected reading is stale or missing,
the writer asks `~/.local/bin/codex app-server` for `account/rateLimits/read` without
starting a turn. A fresh answer has source `codex-cli` and follows the same window rules.
The CLI fallback skips the monthly credit limit (`individualLimit`).
The writer records the attempt time and numeric window data in a private
`codex-limits.json` beside `usage.json`. For five minutes it reuses the answer with its
original `observed_at` and checks resets again. After a failed retry (including a missing CLI,
15-second timeout or more than 64 KiB of stdout), the last CLI answer remains available
until stale. Then the writer falls back to T3. A fresh T3 reading always wins.

The CLI reply cannot confirm that the account still matches T3's cached sign-in.
CLI readings omit `account_handle` and `account_proof`. The transfer still carries the
meters, but the M1 cannot verify a shared account. It can still combine history for
matching windows and reset times. Without a handle, a different reset time puts M1 rows
in their own series, so the page can say “account not matched” when only the M1 reports.

### Counted use (`vendors.<v>.use`)

The writer still publishes every minute. It refreshes counted use for both providers
in one query about every five minutes. It reuses both blocks unchanged while their
shared `observed_at` is less than 290 seconds old, allowing ten seconds of timer
jitter. If the query fails, the writer records the same error and attempt time
for both providers. If the store refuses the query for exceeding its byte or row
limit (exception header 307 or 158), the writer retries after 24 hours. Other
failures retry after one hour. Both allow ten seconds of timer jitter.
A success returns to the five-minute schedule.
The writer asks again immediately if the previous file is missing or unreadable,
the blocks disagree, the failure reason is unknown, or either timestamp is missing,
invalid or in the future.
Use `use.observed_at` to check the age of counts independently of quota readings.

Counted use complements vendor quota readings: `vendors.{antigravity,codex}.use` counts
what the shippers recorded in `tokenlayer.session_events`. Recent events are bounded
to the last 7 days. Codex additionally looks behind that boundary for the first
observation of cumulative usage on those same machine/path identities, so a refresh
cannot re-credit an older response. The query caps reads at 20 million rows and
8 GB, memory at 2 GB and execution at 20 seconds (client timeout: 25 seconds).
Cap failures remain unavailable; the writer never retries uncapped. The historical
0.15 s / 0.3 GB measurement predates logical crediting and does not qualify this query.
The address and the capped `tokenlayer` login come from `~/.config/tokenlayer/ship.env` and
`clickhouse.env`, which the M4 already has for ship. These use standard dotenv syntax (the native
`node:util` parser): quote values containing `#` or whitespace; `clickhouse.env`
overrides `ship.env`. The writer never falls back to a default store.

`use` has `observed_at`, `source` (`clickhouse:session_events`), and `24h` and `7d` windows.
Each window has:

- `sessions`: session files.
- `requests`: model responses. These are Antigravity planner responses and Codex `token_count` events with real usage. Repeated cumulative totals and rate-limit-only refreshes contribute neither requests nor tokens.
- `input_tokens`, `output_tokens` and `credits`. Credits are always null here: only Kiro has them, and its counts stay internal because `vendors` has no Kiro slot.

Vendor roots are `/.gemini/antigravity-cli/brain/`, `/.t3/userdata/providers/antigravity/`
and `/.codex/sessions/` (including T3-run Codex sessions). Similar words elsewhere in a path
do not select a vendor. A replayed line counts once, at its latest value. `vendors.cursor` is Grok Build, whose sessions are not shipped, so it has no `use`.
[Cursor's own transcripts](cursor.md) are shipped, but not counted here. A failed
query produces `{observed_at: null, source, last_error, failed_at}`.
`last_error` is `"too much to read"` for a byte or row limit and `"store unavailable"` otherwise.
`failed_at` is the UTC time the attempt began. Without a store address the writer
sends nothing and omits `failed_at`, so it can use a newly configured address on
the next tick.

## API credits (`api`)

Free monthly credits for calls with an API key. No vendor tells a balance, so this is our own count. When
`~/.config/tokenlayer/api-credits.json` exists on the M4, the job's companion (`src/usage/api-credits-m4.ts`) adds `api`:
the typed credits that run (with an ended one they shared a key with), each key's end date (`key-dates.json`; with `state`:
`ended` for the list's word `expired`, `missing` for `not made yet`, and nothing for any other word), and the M4's requests from
`~/.local/state/golems/api-spend/` added up per stretch of time, key file and purpose. Names, dates and dollars only; an
account is its short name. Without that file there is no `api`. What cannot be read leaves the block of before with its own
`observed_at`. The block also goes to the M1 with the newest vendor snapshot of each minute, never in the outbox. A snapshot too large for the M1 goes without the block, and a file
that does not answer within five seconds leaves the block of before, or sends `null`, which the M1 does not take for no credits: neither holds the vendors' readings back.

## Private M4 thread titles

After saving usage, the writer loads the adjacent `threads-m4.js` bundle for queued vendor transfers
and private thread titles. Without this bundle the writer sends the latest vendor snapshot directly.
After the vendor transfer attempt, the title publisher reads the M4 T3 SQLite state read-only with
the same immutable fallback as the dashboard. It sends up to 2,000 distinct Claude session bindings
updated in the last seven days, newest first. The snapshot contains only `observed_at`
and the session-id map of `{threadId, title, deleted?}`. It strips control characters and caps titles
at 200 UTF-16 code units. An empty local marker delays the next attempt until ten minutes after a
successful transfer. Read and SSH failures leave usage publication intact and can retry on the next run.

The publisher sends bytes over BatchMode SSH stdin to an atomic, mode-600
`~/.config/tokenlayer/threads-m4.json` on the M1. This is private title data for the authenticated
dashboard. It does not enter ClickHouse, logs, public artifacts, `usage.json`, or the vendor envelope.

## M4 installation

The after-merge installer builds and stages both bundles on the M4 before restarting the writer and
restarts the M1 dashboard on the pinned release. For a manual M4 install, build
`src/usage/main.ts` as `usage.js` and `src/usage/m4-main.ts` as `threads-m4.js` with `bun build --target=bun`.
Install both into `~/.config/tokenlayer/bin/` atomically, placing the transfer publisher first.
Create the bin directory first. Render `__HOME__` and `__BUN__` (absolute Bun path)
in `launchd/com.tokenlayer.usage.plist.template` into
`~/Library/LaunchAgents/com.tokenlayer.usage.plist`. Create `~/Library/Logs/tokenlayer/`.
Run `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.tokenlayer.usage.plist`.
No worktree is needed at runtime. Replace the bundle atomically for updates.
Stop using `launchctl bootout gui/$(id -u)/com.tokenlayer.usage`.

Verify two successful timestamps more than 60 seconds apart and mode 644. Scan the
file and log for email/auth markers and compare the key prefix on M1 without printing
or transferring it. Never paste raw credentials responses into logs or reports.

## Weekly and Fable projections

Accounts also publish `weekly_pct`, `weekly_status`, `weekly_resets_at`,
`fable_pct`, `fable_status`, `fable_resets_at`, and `observed_at` (weekly observation).
`weekly_observed_at` and `fable_observed_at` distinguish each passive observation.
Percentages use 0–100 with one decimal of precision; missing values remain null.
Fable comes specifically from `model_quotas["claude-fable-5-2"]` and its `7d_oi` headers.

`usage-history.jsonl`, beside the snapshot, retains 24 hours of weekly and two hours of
Fable observations, content-free and by hashed account. Duplicate observation timestamps do not add samples.
`burn_weekly_pct_per_hour` and `burn_fable_pct_per_hour` use the first and last distinct observations
within the last hour, at least 15 minutes apart. Without such a pair, only weekly falls back to 24 hours.
A reset change or utilization decrease starts a new series. Positive burn projects
`projected_weekly_empty_at` and `projected_fable_cap_at`; otherwise they are null.
`projected_fable_cap_at` is also null when the measured pace would reach the cap at or after the next known refill.
The top-level `projection` identifies this linear pace estimate. Routed weekly
forecasts use that pace as combined demand as described below. Own-pace weekly forecasts
count from the moment of the calculation, and are null when the date is after the reset or more
than seven days away. The Fable cap counts from its reading. All are estimates, not promised exhaustion times.
Consumers must check `stale` and observation ages. An outage preserves validated
published fields and marks the snapshot stale; it does not invent observations.

## Usage bundle budget (successor to #183)

Bun 1.4.3, unminified `target: bun`, against main `38747f4`:
main is 27,849 B; this successor is 31,251 B, a 3,402 B increase.
Main's growth=0.1 / allowance=2560 policy would permit 30,409 B,
so the remaining gap is 842 B. This PR discloses growth=0.125 /
allowance=3456, retaining #183's final allowance and giving a 31,305 B
limit with 54 B headroom against today's main.

Trimming the reviewed 31,905 B reader with native dotenv parsing,
native JSON decoding, shared vendor-root matching and a shared unavailable
projection saves 654 B. A generated aggregation/window projection was tried
and was larger. The remaining query handles exact replay, Kiro revisions,
canonical Codex totals and first observations before both window cuts;
removing those parts would break the refresh fixture. Getting below the
remaining allowance would require a broader writer rewrite, rather than
removing a redundant dependency from this reader. No query cap is raised.
The separate #203 tighten-back remains lead-owned; remeasure it after this
successor rather than treating these feature measurements as its proof.

## Readers in this repository

- `src/usage/main.ts` checks the previous file for reusable counts through
  `src/usage/use.ts` and reloads it during an outage through
  `src/usage/snapshot.ts`; that validator accepts the added fields and stale status,
  allowlists the raw status, and recomputes freshness rather than freezing ages.
- `src/dashboard/tools.ts` reads only `generated_at` and `vendors`, called by
  `src/dashboard/server.ts` as `GET /api/tools` (no page shows it any more: Usage limits
  reads `/api/limits`).
  Claude dashboard readings come directly from the hub, with their own five-minute
  check; these surfaces do not consume `accounts` from usage.json.
- `src/dashboard/identity.ts` runs on the M4 when somebody presses "Show email" for Codex or Grok Build.
  It reads `source` and `account_handle` of `vendors.<provider>` before and after it reads the current account.
- `ratchet/usage-age.ts`, dispatched by `ratchet/live.ts` for `usage_json_age_s`
  (`ratchet/rows.json`), checks collection age and top-level `stale`. Its 120-second
  ceiling measures writer health, independently of passive account observations.
- `scripts/after-merge-install.ts` reads collection age, top-level `stale` and the
  presence of `vendors` for installation verification. Account staleness is not a
  writer/install failure. Neither this check nor the ratchet needs a schema change.
- `tests/usage/{writer,vendors}.test.ts`, `tests/dashboard/tools.test.ts` and
  `tests/ratchet/usage-age.test.ts` exercise those file readers using fixtures.

Inventory: `rg -n 'usage\.json|usage_json_age_s'` (excluding ignored local files).
Other matches document the snapshot, or refer to unrelated Jev `usage.jsonl` ledgers.

### Claude capacity after a reset

Each masked account also carries `left_pct` (0–100), `basis` (`measured`,
`inferred`, or null when unread), `next_reset` (ISO), and `observed_at` (the
actual reading time). `fable_left_pct` and `fable_basis` describe the Fable
meter separately. The top-level `claude` object contains `left_pct_total`,
`accounts_full`, `soonest_reset`, and a short `summary`. The total adds account
percentage points, since account allowance sizes are not reported.

The M4 writer optionally reads a sanitized recovery-meter envelope over its
existing M1 SSH route. Only credential hashes and the fixed meter fields cross
that new transfer. A newer validated recovery reading beats the cached hub
header, independently for weekly and Fable. Recovery polls adopted OAuth
accounts every five minutes in all routing modes, including OFF, and about every
minute while no account can serve a cooled model; unadopted, disabled or changed identities are not read. Missing state falls back to headers.

When the controller clears a hold after an early reset, the hub still lists the
header that said "used up". `currentReadings` (`src/fable/current-readings.ts`)
drops exactly the readings that clear superseded, on the hub, before anything is
sent; the page and the controller's own planner use the same function. A newer
header, another account index, or a quota hold still running keeps the header.
The hub's `quota_blocked` flag is such a hold, dated or not. A later dated reading
is then shown. If the last usage read said 0% with no reset time, the week has not
begun: `left_pct: 100`, `basis: "measured"` and `next_reset: null`. With neither,
`left_pct` is null.

The page and this file never show more room than the planner would use at that
moment; `currentReadings` holds that rule for both, with the planner's own header
readers (`src/steer/quota.ts`):

- A week not yet begun is not called free while a hold, any cooldown, a retry
  time, an account error or a refusal keeps the planner off the account, nor while
  the same usage read says the week or the five-hour limit is used up: no request
  can start it now. It is then null. A measured, dated percentage stays as read
  during a five-hour limit; `status` and `active` show that wait once the hub has
  met the refusal.
- A hold on Fable alone leaves the account's own week as it was read.
- Fable follows the newest fresh status from the account or the Fable response.
  The account wins ties. A later percentage alone cannot lift a refusal.
- While a weekly or Fable refusal applies, a percentage from that window means
  zero left, even at 20% or 99% used. The refusal supplies the reset time when
  available. Otherwise the reading supplies it. History keeps the measured
  percentage, reset and time. Without a current measurement, room is unknown.
  Usage limits also excludes Fable capacity behind an exhausted week. Routing
  and the file still report Fable separately.
- A dated usage reading with room does not end a quota hold. After five minutes
  a newer usage reading can show an early weekly refill before the controller
  clears the old representative hold.
- The controller's saved copy of a hub header names that header and the time a
  clear superseded it, so it stays gone after the hub lists another. Neither mark
  is sent.

When a known reset passes without a later reading, capacity is 100% left with
`basis: "inferred"`; the next reset advances by whole seven-day windows. This
keeps the original observation time and does not invent a pace sample.
With enough prior measured history, the usual-week
and rough forecasts of `/api/overview` start full at that reset, carry inferred capacity flat to
Now, then predict future use from historical rates. The inference never becomes
a measured training sample; rough pace comes from the last measured episode. `/api/usage` preserves its existing used-percentage shape and
adds `basis`, `inferred`, and `left_pct` to each Claude meter. Outage snapshots
retain the validated additive fields and remain top-level `stale: true`.

### Routed Claude forecasts

The writer and `GET /api/overview`, which no page loads any more, call `predictClaude` in
`src/forecast/claude-prediction.ts` for account and pool exhaustion. The same
input observations, clock and routing produce the same output. The Usage limits page
has [its own forecast](forecast.md). `/api/overview`
reads quota history from ClickHouse and the writer reads its own polled
observations from `usage-history.jsonl`. The readings and eligible account set
can differ between callers, so live exhaustion times can differ slightly.
The writer uses the last hour when it contains a measured pace, or falls back
to up to 24 hours of retained weekly readings. Fable retains its one-hour estimate.
A weekly pace needs at least 15 minutes of distinct readings in the current
known reset cycle.

When the controller confirms `mode=off` and `applied=OFF`, the shared estimator
uses `dispatchPool` with measured combined demand. Priority descends, with Auth.ID
byte order breaking ties. Over seven days the estimate accounts for refills,
credential cooling, and disabled or authentication-failed accounts. Waiting
accounts serve in turn even without their own measured pace. A zero measured
only on a waiting account leaves demand unknown if the serving account lacks a pace.
Session affinity and per-model cooling can affect actual routing.

`accounts[].projection_basis` is `routed` for that confirmed model, otherwise
`own-pace`. This describes the weekly forecast; `basis` still describes the
capacity reading (`measured` or `inferred`), and the Fable cap forecast remains on
its own measured pace. Missing route ranks fall back to own pace. Unknown demand
or missing weekly capacity or reset information produces null routed dates, never invented zero
burn. A null projection can also mean no exhaustion within the seven-day horizon.

`claude.first_empty_at` is the earliest known enabled account exhaustion;
`claude.pool_empty_at` is the first time all enabled quota is exhausted, or null
when unknown or outside the horizon. Credential cooling skips a route temporarily;
it does not exhaust capacity. If every account is blocked or used up, the pool is empty now even when demand is unknown.
Authentication failures use the same classifier as the dashboard; model cooling and temporary upstream errors do not by themselves remove account capacity.
For confirmed routing, `claude.pool_demand_pct_per_hour` is the measured combined
demand, or null when demand is unknown. It is the use of all accounts over one common span, not the sum of
the accounts' `burn_weekly_pct_per_hour` ([rule](forecast.md#shared-claude-exhaustion-estimate)). The summary explicitly says `pool demand
unknown`; a measured zero stays zero. This field also survives validated outage
fallback. Other modes retain own-pace account forecasts and publish no pool exhaustion estimate. When
pool exhaustion is known, `claude.summary` appends `pool empty <Israel time> IST`.
These additive dates and `projection_basis` survive outage fallback after strict
validation; the summary is rebuilt, never copied from untrusted text. A snapshot
marked `stale` still describes its last successful forecast, not a new forecast.

The existing SSH credentials read also reads optional controller state on M1.
The routing addition transfers only whitelisted mode/applied values and a map of
credential hash to numeric selector rank; no raw controller identities, ledgers,
account labels or error text are added. Rank derives from the same current hub
response, not saved baseline priorities. State read failure leaves routing
unconfirmed. A routing extraction failure leaves the fresh credentials and recovery
meters available for own-pace forecasts. The catalog reads need no remote companion
installation.
