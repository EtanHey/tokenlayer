# Dashboard data API

Both endpoints require the existing Tailscale login allowlist and return `Cache-Control: no-store`.
They perform reads only. The page that reads them (`src/dashboard/page.ts`, `overview.js`, `app.css`) is
described in its PR; it calls only these GETs plus `/api/vendors` (or `/api/tools` until that exists).

`GET /api/overview?window=3h` accepts `1h`, `3h` and `6h` (default `3h`); other windows return 400.
Its response contains:

- `as_of`, `window`, `limits`: reference clock, linear burn window and freshness thresholds.
- `accounts[]`: short label, hashed credential, status, routing role, effective model catalog,
  `read_at`, `stale`, and `weekly`/`fable` meters (`pct`, `reset_at`, `observed_at`, `state`, `words`).
- `routing`: saved mode, spill setting and applied state. Effective catalogs in each account are the
  models actually available; a saved role alone does not establish successful routing. Roles are
  `fable`/`other` only in partition mode; drain/off report `all models (by priority)`.
- `burn[]`: each account's weekly/Fable `per_hour` in percentage points, `empty_at`, `outlook`,
  `run_out` (timestamp, `"not before reset"`, or null), and `next_reset` (`at`, `pct`, `projected`).
  Reset gain is percentage points restored when the meter resets to zero. With no measured pace,
  gain uses the recorded utilization and `projected: false`; unknown utilization gives null.
  Both reset gain and `outlook.at_reset_pct` use the reading time as their linear projection anchor.
  Each window also carries `pace_24h` (`window`, `per_hour`, `empty_at`, `run_out`, `next_reset`, `words`): the same
  method over the last 24 hours, for the page's chart tooltip. A failed 24 h read leaves it null; the chosen window stays.
- `history[]`: hour-end weekly readings over eight days, grouped by quota reset so changes within
  an hour survive. Rows carry credential, label, hour, read time, percentage, `fable_pct` (the Fable meter
  in that hour, null when the hour has none), reset time and `reset_point`. Gaps remain gaps; no readings are invented.
- `agents`: per-Mac current, hourly and daily distinct session counts, 168 hourly buckets,
  heartbeat age and freshness. A session is running if it emitted an event in the last five minutes.
- `spend`: current ISO week, Monday midnight in Asia/Jerusalem through now (DST aware),
  token totals and project rows. A project is the shipper's normalized `project`, so repo roots and
  worktrees roll up together; raw cwd paths never become project labels. An empty project on a
  folder event is `(other)`. ASOF uses session ID and exact event time, with its right side ordered
  by session and event time. Context is bounded to IST week start minus two days through now.
  A request before the first folder event falls back to that session's earliest folder in this
  bounded context. No folder in that window is `(no folder recorded)`; this does not establish
  that the session never shipped before the lookback. No session ID remains `(no session id)`.
  Later folder changes never move earlier requests. Simultaneous context events use ingestion
  time, byte offset and content hash as a deterministic tie break.

Quota readings older than ten minutes can be `held`: their value is unchanged by hub-visible traffic.
One bounded `proxy_usage` aggregate groups by credential and counts requests strictly after each
meter's `observed_at`, through the overview clock. Fable counts only `startsWith(model, 'claude-fable-')`;
the weekly meter counts all Claude requests. Zero relevant requests plus a future reset gives `held`,
with the last percentage and an Israel-time "Unchanged since …" line, without a warning icon.
This proves absence of recorded hub traffic only, not usage outside the hub or requests not drained yet.
The scan is bounded to eight days with `max_execution_time=5`; older observations, failed queries,
unknown resets or positive counts stay `stale`. A fresh reading stays `fresh`.
The existing `reset-since` state and null percentage are retained when the reset has passed.
Other quota readings become stale after ten minutes; heartbeat data after three minutes; spend after
fifteen minutes without a request. Each threshold is returned in `limits`. A passed reset without
new quota metadata gives null utilization and an explicit `reset-since` state. Burn restarts on
reset changes or a drop of two points or more below the line's high (overlapping requests interleave
readings either side of a 1% tick, so a one-point dip is noise), requires a 15-minute span, and uses the first-to-last
linear method from `src/usage/projection.ts`. These are estimates of hub-visible traffic.
A failed dependency replaces its affected overview section with `{error: "... source unavailable"}`;
other sections still return normally with HTTP 200. Account failures also make burn unavailable.
Raw dependency errors are suppressed to keep private paths and query details out of responses.
`/api/agents` returns 503 if any of its own queries fail; hub or overview-only failures do not affect it.
Heartbeat reads look back one day; older/missing heartbeats have null age and stale status.
Both query lookbacks are stated in `limits`.

`GET /api/agents` returns `{as_of, macs:[{mac, running_now, last_hour, heartbeat_age_s}]}` for m1
and m4. Missing heartbeats have null age. This poll omits the seven-day hourly query and hub reads.

## Routing page (`/routing`, `src/dashboard/routing.js`)

The page reads `GET /api/state`, `/api/accounts`, `/api/recommendation`, `/api/metrics?window=48h` and
`/api/sessions?window=3h|24h`. The retired `POST /api/switch`, `/api/non-fable-spill`,
`/api/reset-pressed` and `/api/resets` routes return HTTP 410 with
`{"error":"Routing is automatic; this control was removed"}` after login and CSRF checks.
The CLI owns the emergency stop and confirmed count seeding.

The read responses include the following fields.

- `/api/accounts[].label`: the short account name (domain, or the local part for webmail) also used on Usage limits.
- `/api/accounts[].weekly|fable.held` (and the same accounts behind `/api/recommendation`): a reading older than 5 min
  is `held` (`stale: false`) when no relevant request went through the hub to that account since it (any Claude request
  for the weekly reading, a Fable request for the Fable one) and its reset is still ahead, the same rule as #245's
  `meter(…, proof)`. The hub refreshes a reading only when its account serves a request, so an idle Fable account's
  reading is held, not stale, and the page does not suggest turning the split off for it. One bounded count
  (`meterRequestsSQL`) is asked only for old readings; a failed count leaves them stale.
- `/api/recommendation.arrangement.why`: `"stale"` (no current reading), `"inactive"` (not active on the hub), `"room"`
  (not enough weekly and Fable room on both), or null. For `"stale"` the page states the reading's age, with no
  instruction.
- `/api/state.events[].actor`: who acted, in words: "you, from this page" for a dashboard login, "the controller" for
  an event with no `who` (the fable controller's schedule or the `fable` command), "a proof run" for `proof`, else
  the value as written.
- `/api/sessions.rows[]`: `accountLabels` beside `accounts`, and `name` (`title`, `where`, `t3`, `threadId`, `copy`).
  A session's title is its T3 thread title when this Mac's T3 state knows it: `~/.t3/userdata/statev2.sqlite`,
  opened read-only (normal, then `?immutable=1` when the WAL sidecars are unavailable, as `openWorkspaceDb`),
  `orchestration_v2_projection_provider_threads` (driver `claudeAgent`, `payload_json → $.nativeThreadRef.nativeId`
  is the Claude session id) joined to `orchestration_v2_projection_threads` (`title`, `deleted_at`); only ids, titles
  and the deleted flag are read. Membership is the binding, not the title: a T3 thread with a blank title, or one
  deleted in T3 while the session still sends requests, keeps its thread id as `copy` and shows a session label
  ("M1 · <project>"); "not a T3 thread" is said only when this Mac's readable T3 state has no binding for the session.
  The read is cached for 60 s; a missing or unreadable file means no titles and no claim either way, never an error.
  On the M1 the dashboard also reads `~/.config/tokenlayer/threads-m4.json`, a separate mode-600 snapshot from the M4
  usage writer. It contains `observed_at` and a session-id map of `{threadId, title, deleted?}` for up to 2,000 Claude
  bindings updated in the last seven days. Titles are capped at 200 UTF-16 code units and stripped of control characters.
  The dashboard validates and caches the file for 60 seconds and uses titles for M4 sessions only. If a snapshot is
  missing or unusable, the M4 project label says titles are unavailable. After 24 hours it shows the last observation
  time. An unmatched session in a fresh, bounded snapshot keeps its project label. `copy` uses the T3 thread id for a
  known binding and the session id otherwise. Titles stay in the private M1 snapshot and the authenticated, no-store
  dashboard response. They never enter ClickHouse, logs, or public artifacts.

The chart folds `/api/metrics` rows into Fable (`claude-fable*`) and other models per Claude account and hour.
Its "split off" band comes from the event log: a confirmed `off` readback starts it, a confirmed `restrict` readback
ends it; with no change in the log the current applied state holds for the whole window, and nothing is claimed before
the first change the log shows. The event log groups events by `op` (one line per operation): every intent with a matching readback is "Confirmed", none yet within two minutes is "Waiting for the
hub", older is "Not confirmed". "Confirmed by the hub at" beside the On/Off chip is the time of the operation's last
matching readback, and only for the newest confirmed change that matches the hub's state. When the hub's state and
the log's newest confirmed change disagree (the log on disk can miss a change made elsewhere), one line under the chip
says so: "Turned on outside this page; the log's last change (<day time>) turned it off."

## Automatic routing and reset inventory

The controller prefers heyman.net for Fable and etanface for other models.
An exhausted or unavailable preferred lane spills to the other account. When
both routes are capped, hub cooldown and retry decide whether a request can
run. Unknown or stale readings leave the configured preference in place.

`GET /api/state` exposes `state.resets[account]` with `left` (number or null),
`kind` (`fable`, `weekly`, or `unknown`), `confirmedByEtan` and optional
`confirmedZero`, `expiresAt`, `checkedAt`, `lastUsedAt` and `source`
(`etan` or `detected`). The timestamp fields are ISO. Legacy entries without
a kind read as `unknown`. At expiry the response reports zero without
changing the stored balance. Null means the count is unknown.

About every five minutes a successful usage evaluation stamps `checkedAt`.
A large same-window meter drop to near zero can identify use of a Fable or
weekly reset. The controller uses the prior Fable share of weekly usage
reported by the provider and the ledger's known kind to resolve ambiguous
collapses. Detection of a grant that changes `resets_at` remains unverified
until a real reset is observed. The event log records detection as
`reset-used` with its kind and `source: "detected"`. A matching known balance
decreases and `lastUsedAt` records the observation time. The same `resets-set`
event stage covers CLI seeds and historical dashboard writes. The controller
doc lists the exact meter thresholds and recovery checks.

## Verification

`bun test tests/dashboard/overview.test.ts tests/dashboard/overview-api.test.ts
 tests/integration/dashboard-overview.it.test.ts` exercises the pure derivations, authorization,
response contracts, request-time attribution and a real throwaway ClickHouse when available.
CI supplies ClickHouse and runs the integration suite. The integration test prints QueryFinish
`read_rows` and latency for every query plus complete endpoint latency, and enforces under one second
against 100k requests, three million session events across about 30 days and 300k heartbeats.
Only 200 of 6000 synthetic sessions have requests. The cost guard compares bounded and unbounded
versions on this same dataset and requires at least a 50% read reduction for spend and heartbeat.
This synthetic scale is not installed/live proof.

Round 2 local arm64 throwaway ClickHouse verification (26.12 development build): seven integration
tests passed; complete endpoint 59.6 ms. Same-dataset QueryFinish receipts:

| Query | read_rows | duration_ms |
| --- | ---: | ---: |
| agents hourly | 1037593 | 19 |
| agents now/hour/day | 222369 | 7 |
| clock | 1 | 0 |
| heartbeat, bounded | 27203 | 3 |
| heartbeat, unbounded | 288001 | 6 |
| quota history | 100014 | 17 |
| quota pace (3h) | 100014 | 21 |
| request-time spend, bounded | 1435980 | 44 |
| request-time spend, unbounded | 6300076 | 107 |

Spend's earliest-folder fallback reads bounded moves again; this is included in its read_rows.
The X → Y → X test originally failed with last-folder attribution. Round 2 additionally fails
on the old raw-cwd implementation, then passes with normalized projects (X=109, Y=200 after the
return). Out-of-order inserts are tested separately. The aged-reading unit case is RED at 70%
in the old outlook and GREEN at 80% in both reset fields. Drain/off roles and isolated dependency
failures also fail first on the old implementation. CI reruns with its pinned ClickHouse version.
M1 hardware latency and installed-dashboard acceptance remain NOT_RUN.

## Dashboard response caching

The login allowlist still runs before all reads, including conditional asset requests. HTML and JSON
responses keep `Cache-Control: no-store`. Eligible text responses of at least 1 KiB can use gzip
and vary by `Accept-Encoding`. The page URLs point to CSS and JavaScript by content hash. Matching
versioned assets can stay in the browser's private cache for a year. Unversioned or mismatched
URLs revalidate with an ETag.

The dashboard process keeps a short per-login cache, keyed by endpoint and validated window.
Routing metrics and sessions use 15 seconds (Routing reads every 30 seconds), overview uses 20
seconds (Usage, Agents and Spend poll every minute), and vendors and the tools fallback use 25 seconds
(the vendor collector and M4 reader run at minute-scale). This shares work across nearby navigations
and overlapping requests. Each key has one refresh in flight. Between one and two TTLs, the server
can serve the prior response with `X-Tokenlayer-Data-Stale: refreshing`. At two TTLs, or when the
page's refresh button sends `X-Tokenlayer-Refresh: 1`, the request waits for that refresh. Returned
section errors are cached alongside the current readings. If a whole read throws, the last returned
response retains its original source timestamps and is marked `X-Tokenlayer-Data-Stale: refresh-failed`.
The server waits five seconds before retrying a failed refresh when it has a fallback. Dashboard
routing writes clear the overview cache for every login and window when they persist state.
Routing state, account readback, recommendation and writes stay uncached.
