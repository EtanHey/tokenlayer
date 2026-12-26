# Vendor snapshots for the dashboard

After publishing its local usage.json, the M4 usage writer sends a small snapshot
through BatchMode SSH to m1. SSH has a 10 s connection timeout and a 25 s process
limit. A failed transfer logs `Vendor transfer unavailable` and leaves the local
usage publication successful. The next scheduled writer cycle tries again.

Only `observed_at` (transfer creation time) and `vendors` cross the boundary.
Each of codex, cursor and antigravity contains only pct (0–100 or null),
window (a duration or fixed window name), resets_at, observed_at and stale: the
binding meter, kept for older receivers. Codex and Grok Build (key `cursor`) also
send `windows[]`, one entry per limit the provider reports, each
`{id, kind, window, pct, resets_at}`. Ids are allowlisted per provider (Codex
`primary`, `secondary`, `individual`; Grok Build `totalPercentUsed`,
`autoPercentUsed`, `apiPercentUsed`, as T3 Code names them); `kind` is
`session|weekly|monthly|other` or null (an unknown kind keeps the meter, with
a null kind); a duplicate id (the first readable one stays), an unknown id (a
model-scoped limit, say), an unreadable number or a supplied reset that does not
parse is dropped, never guessed. A window the cache gives no reset is still a
reading; a reset at the Unix epoch is a time like any other. Windows go out in
allowlist order. The scalar follows the same rule: a supplied reset that does
not parse leaves it with no percentage, never an undated live reading. The M4
judges its usage.json windows with these same rules, so the file and the
snapshot bind the same window. Codex and Grok Build can also send a scoped
`account_handle` for their selected default instance.
The binding meter is the tightest window still before its own reset, so an
expired 5-hour window never hides a current weekly one. The M4 marks a reading
stale only for its own age or time, or when every window has passed its reset.
Readers re-choose the binding window and judge each window's reset themselves:
they ignore a stale bit whose binding reset has passed (an older sender set it
for that) and still check the reading's age and time, with the same 60 s
future tolerance for the reading and for the file (`/api/tools` too). Each
consumer re-chooses again at its own clock: when the binding window resets
after the feed read it, the page (card and table cells, drawn at one display
time, not Claude's `as_of`) and `/api/usage` (at its `as_of`, which also
re-checks the reading's age) take the tightest window still current.
Equal readings go to the later known reset, and a window without a reset time
comes last: the same order in the feed, on the card and in `/api/usage`.
Antigravity sends its two fixed pools as before. A reported 0% is a reading.
All dates are normalized UTC timestamps. Extra keys, unknown vendor names,
source identifiers, labels, notes, errors and counted-use blocks are discarded.
No raw cache text, credentials, emails or paths are sent. An older snapshot
without `windows`, or with a `kiro` key, still reads: the binding meter stands
alone and the extra key is ignored.

Kiro was retired as a quota provider on 2026-12-04: it never had a reading. Its
cache file is no longer normalized, and it has no snapshot key, card or tab.
Its session history (`src/ship`), its credits in the provider comparison and
Spend's historical Kiro group are unchanged.

The fixed receiver command reads JSON from stdin into a unique temporary file
under ~/.config/tokenlayer. It uses umask 077, explicitly sets mode 600, then
renames the file to vendors-m4.json in the same directory. A trap removes an
unfinished temporary file. The previous complete snapshot survives a failed send.

`GET /api/vendors` is read-only and uses the dashboard's existing login allowlist.
Its JSON contains `observed_at`, `file_age_s`, `limits`, and `vendors` keyed by
provider id (`codex`, `cursor`, `antigravity`). Vendor rows include `name` (the
name a person sees: `cursor` is "Grok Build"), `pct`, `window`, `resets_at`,
`observed_at`, `stale`, `stale_reason` (null when fresh) and, when sent,
`windows[]` and the binding window's `kind`. The binding meter is re-chosen at
read time: the tightest window still before its own reset.
Missing, oversized (>64 KiB), unreadable or invalid files return
`{"error":"Vendor snapshot unavailable"}`. Metadata and bytes are read from the
same open file descriptor so atomic replacement cannot mix generations.

The stated limits are 600 s for reading age and file/transfer age, with 60 s
future clock tolerance. Missing numbers/times, a passed reset, a stale source,
and future timestamps also mark the row stale. Reasons use plain words, such
as `No reading for 3 h (limit 10 min)`. Stale percentages remain last
observations and must be displayed as stale by the UI.

The Usage limits table names each provider's own limits as its columns,
longest period first (Codex "Monthly credit limit", "Weekly limit", "5-hour
limit"; Grok Build "Monthly limit, all models", "Monthly limit, Grok, Composer
& Auto" and "Monthly limit, other models", the pools as T3 Code describes them;
Antigravity's weekly and 5-hour columns from agy's panel, or one weekly column
from the T3 reading). Only Claude has a Fable column. On a phone, limits that
share one period carry only what they cover ("Other models") and the group head
names the period ("46% left this month"). A window past its own reset says
"No reading, none since its reset", even when the reading is also old; a
reading that is not current keeps its other columns with "No reading, not
current".

A limit's period comes from its reported length first: T3 Code labels every
Grok Build billing cycle `monthly`, so a 7-day cycle is "Weekly", a 14-day one
"14-day", and only a 28 to 31 day cycle "Monthly". The kind is used only when no
length was sent.

Grok Build's allowances (T3 Code's optional `totalPercentUsed`,
`autoPercentUsed`, `apiPercentUsed`): when the plan total and Grok, Composer &
Auto carry the same exact reading, cycle length, kind and known reset, and no
third-party allowance is reported, the total is that one allowance's figure,
so the card shows one meter ("Weekly limit, Grok, Composer & Auto") standing
for both ids. Equal rounded percentages are not enough; a differing or missing
reset, a different cycle, or a reported third-party allowance keeps every
meter separate. Under the meters an "Allowances (n of 3 reported)" disclosure
lists each allowance by name with its own figure (two decimals), reset and
cycle, or "Not reported" for one T3 Code did not send (never a zero), or "Not
current" / "No reading since its reset". Its open state survives the minute's
re-render. `/api/vendors` and `/api/usage` keep every window with its own id
and exact value; the forecast binds the same window as before.

Proof: fail-first module test failed before implementation. The targeted usage
and dashboard suites pass with stubbed SSH and isolated temporary files; no
live M1, dashboard, launchd, hub or ClickHouse operations were performed.
Installed/remote delivery proof belongs to the lead after merge.

## Recorded vendor history

Deploy schemas 013 and 014 through the normal schema workflow before starting
the candidate dashboard. At startup and every 60 seconds it reads both the M4
transfer and the M1's own `~/.t3/caches` through the shared vendor reader. The
timer runs without an open browser. The source jobs keep the provider's original
observation timestamp. An unchanged cache yields no new reading.

Both Macs' readings can extend the same recorded window. For Codex and Grok
Build, when both snapshots have a scoped account handle, the dashboard verifies
that the selected caches describe the same sign-in and workspace. It compares
one-time keyed proofs over BatchMode SSH and remembers just the two installation
handles and the result in a private local file. An M4 outage or a dashboard
restart can reuse a confirmed pair. When comparable identity is absent, the
same reported window and reset establish the match. A mismatch, failed
verification with both handles present, or missing reset evidence gives the
local observations their own `-m1` series. The existing M4 series retain their
names. When the M4 snapshot is stale, a current local reading can use its own
history even when the streams cannot be joined. The weekly check scores an `-m1`
series on its own readings, under its own key.

The card then says which Mac took the reading, under its title: "Read on the M1
while the M4 is not reporting." for a matched account, or "Read on the M1. Its
account is not matched to the M4's, so the chart shows the M1's own readings."
for an `-m1` series. A collapsed card adds "read on the M1" to its summary. A
same-account M1 reading beside a fresh M4 one is the same meter and gets no
label, so the card does not switch wording each minute.

The M4 keeps undelivered sanitized snapshots for up to 30 days. Each successful
transfer delivers the newest snapshot and up to 120 queued samples into the M1's
private inbox. The dashboard removes delivered batches after ClickHouse
confirms the writes or has the corresponding keys already. This preserves M4
observations taken during an M1 outage for replay after the M1 returns. Both
directions depend on the awake Mac's T3 cache continuing to refresh.

`vendor_usage` keeps 30 days with daily partitions and a
`(vendor, observed_at)` replacement key. New observations use `source = 'm1'`
or `'m4'`, including `'m1'` for the existing agy CLI readings. Existing
`snapshot` and backfill provenance remain readable. Invalid observations,
ones over a minute in the future, and ones outside retention are excluded.
Each tick looks up the existing keys and inserts only the missing ones. A retry
after an unclear failure does the same, and `FINAL` hides the extra copy that
overlapping processes can store. Failures log only `Vendor history collection
unavailable` and collection retries on the next minute.

`GET /api/vendors` remains read-only. Each vendor's `history` contains
`{hour, read_at, pct, reset_at, window}` in hour order, using the last
observation per hour. A history read failure produces
`history: {error: "Vendor history unavailable"}` alongside the latest reading.

The page uses the recorded line for that vendor's current window type and
expands the existing compact card at two distinct hourly buckets. For a fresh
reading it averages positive observed deltas over the selected pace window
(and separately 24 hours), with at least 15 minutes of usable coverage. Gaps over
two hours and intervals straddling a reset are excluded. A drop greater than
0.5 percentage points marks an observed reset/drop; smaller drops and rebounds
to the prior high count as zero burn. Without a reset timestamp, the exact time
of an observed reset is unknown.
The existing projection and run-out display use that pace. Stale or failed history
keeps pace/projection unknown. Pace and forecasts use the series that supplied
the displayed reading.

The recent-pace line goes on past a reset only for a window named in days (`7d`,
`30d`), which starts again at once. A five-hour window starts at its first use, so
nobody knows when the next one begins: its line ends at the reset, and no run-out
after that is claimed ("None before reset"). The same holds for a window named in
minutes or only by kind. A window of hours or minutes sent without a reset time is
drawn no further than its own length after the reading. The run-out is looked for
over the next 14 days, or up to the reset when that is later, so a 30-day window
that runs out on day 16 says so. A line that is full exactly at the reset is "None
before reset", and it names a run-out after the reset only when a later cycle runs
out. The chart still ends at its own last date.

### M4-only reads

The current default Codex, Grok Build and Antigravity quota caches are present
on both Macs. A custom T3 instance or a specific account signed in only on the
M4 is readable there only, because each machine publishes its own cache
generations. The existing reveal operation for the M4 Codex and Grok Build
sign-ins still reads the M4, where its private alias key and current
authentication live. Claude response-header history and the M1 agy CLI are
independent of the M4.

## Audited triage backfill (lead runs apply)

Apply schema 014 before backfilling. Its idempotent `ADD COLUMN` gives older
rows `source = 'snapshot'`; imported rows use
`triage-v1:<date>-TRIAGE-LOG.md:<line>`. There is no private free text in storage.

```sh
PATH="$PWD/.local/bin:$PATH" bun scripts/backfill-vendor-history.ts --local \
  --input /path/to/private/triage-logs --manifest /private/path/manifest.json
```

Dry-run is the default. `--local` owns a throwaway ClickHouse and stops it in a
finally block. It creates only the vendor table and provenance migration there.
To use an existing endpoint the lead must specify `--url` explicitly; the script
never loads config files or an ambient endpoint. The lead may add `--apply` after
review/merge, with CLICKHOUSE_USER/PASSWORD supplied per command outside the repo.
The worker must use only `--local` dry-run, never the live endpoint.

Each manifest includes every accepted candidate, planned insert, source reference,
and skipped candidate/reason. It contains no original log bodies. Counts use UTC
days; timestamps combine the file date and strict leading Israel wall clock.
Malformed, absent, ambiguous DST and nonexistent clocks are rejected. A malformed
clock is never repaired or inherited from another line. Stale mentions, conflicting
same-run readings, non-percent counters and out-of-range values are skipped.

Direction rules: explicit used/left/remaining wins. Bare Codex/Cursor/Antigravity
numbers follow the cache's `usedPercent` contract. Gemini is the Antigravity lab;
bare Gemini with agy context follows agy remaining-percent convention, while an
unqualified Gemini number is ambiguous and skipped. Codex/Cursor triage readings
without a window use the logs' documented 7d convention; explicit windows override.
Unknown Antigravity windows stay null and are not drawn on a named-window card:
the importer cannot prove that they belong to its current window. Different
simultaneous window values are skipped rather than collapsed into one vendor/time key.

The plan checks existing rows in the complete source time range with FINAL;
existing vendor/five-minute buckets win, and the first source reading in each
remaining bucket wins, until the collector stores a real reading of exactly the
same time, which replaces the backfilled one. Apply sends one batch per UTC day.
After a lost acknowledgement, run it again: the bucket check skips what is stored
and stores what is missing. ClickHouse ignores the batch tokens for this table.
Apply is a single lead operation, not concurrent with another backfill. The table's replacement key still handles exact-key retries;
it does not provide a lock against concurrent sampler/backfill bucket races.
The CLI excludes future readings and readings outside the existing 30-day TTL.
Keep the manifest private and review its skips before applying. Hashes/tokens are
dedupe evidence, not authentication or installed-dashboard proof.

## agy's panel (dashboard v3 A)

The same collector also reads the M1's own `~/.config/tokenlayer/agy-quota.json` (docs/agy-quota.md) and inserts its
four meters as `antigravity-gemini-weekly`, `antigravity-gemini-5h`, `antigravity-other-weekly` and
`antigravity-other-5h`. Values are USED percentages (100 − left), with window `7d` or `5h`. They are dated at the
panel's read time, so the minute-by-minute sampling records each 10-minute read once. `GET /api/vendors` returns
these lines as `agy_quota.history.<pool>.<weekly|five_hour>` beside the file's values, even when the M4 snapshot is
missing.

Backfilled rows expire on the normal 30-day TTL (about 21–30 Dec for this import); by then the live sampler supplies its own history.

## Runtime sign-in reveal

Each verified sign-in shows a six-character account alias and a fixed masked
address. Reveal sends the provider and full opaque handle to `POST /api/identity`.
The dashboard checks the login allowlist, exact Origin and login-bound CSRF token.
The response has `Cache-Control: no-store`.

Each Mac creates a private 32-byte key at `~/.config/tokenlayer/account-mask.key`
with mode 0600. Handles are the first 128 bits of an HMAC-SHA256 over a scoped
account tuple. The same sign-in keeps its alias across reloads, benign cache
rewrites and service restarts. Rotating the key changes that installation’s handles.
The key stays on its source Mac.

For Claude the dashboard derives the handle from the hub credential index and
email. Reveal reads the current hub inventory and requires exactly one active,
available match. The last quota reading can be old or absent. The pool has no
single sign-in.

For Codex and Grok Build the M4 writer derives the handle from the selected
default T3 provider snapshot, including its driver, profile, workspace, endpoint
and authenticated email. Only the opaque handle joins the transferred meters.
On Reveal the M1 checks the published handle before and after its SSH read.
The source Mac rechecks both the selected publication and the current account.
The provider must be ready, enabled and authenticated with a status check
within ten minutes and at most one minute in the future. Its quota clock and
file generation can advance independently. Switching accounts or workspaces,
signing out or selecting a custom instance invalidates the old selection.
Older snapshots still display usage. Vendor reveal becomes available after
the updated M4 writer publishes and the updated dashboard serves it.

Antigravity’s usage command omits the sign-in email. The card explains this
beside the pools. Hide, Escape, account changes, refresh, filter, collapse and
navigation clear revealed text and cancel pending reads. Reload starts masked.

The legacy Routing APIs (`/api/accounts`, `/api/state`, `/api/metrics`,
`/api/sessions` and `/api/burn`) retain their existing account-key contracts.
This change limits default identity exposure on the Usage page and adds its
explicit reveal; it does not migrate those separate Routing contracts.

## Dashboard windows after reset

Codex and Grok Build allowance tiles show **100% left, inferred** after their reported reset passes, even when the last measurement is stale. Each fixed duration (`5h`, `7d`, `14d`, or a minute duration) rolls forward by whole windows to the first future reset. A monthly/session name alone does not define a duration: the tile still shows inferred full capacity and says that the next reset is unknown. Grok Build's allowance disclosure uses that same inferred value and next reset. Stale measured siblings whose resets have not passed still say Not current.

This inference is a dashboard presentation rule. Collection/binding and the menu-bar vendor API retain their current-reading contract; the latter still returns null for expired windows. Claude's dashboard and writer use the shared weekly inference rule.
