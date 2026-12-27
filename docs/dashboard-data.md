# Dashboard data API

Every endpoint requires the existing Tailscale login allowlist and returns `Cache-Control: no-store`.
The GETs perform reads only.

## Usage limits: `GET /api/limits`

The Usage limits page (`/`: `src/dashboard/limits.js`, `src/limits/`) asks only this endpoint. The first answer holds four
cards (`claude`, `codex`, `antigravity`, `grok`), each with its limits: the level now, the last four days, the forecast
for the next ten, the resets, and when it runs out. The page draws these numbers. From them it reads the level at a time
on the line, and when the forecast is above 0 again ("Back"); it rounds what it says. It works out no use, pace or forecast.

- The server hands out its last answer at once and works out the next one behind it when that is 20 s old, or when the
  request carries `X-Tokenlayer-Refresh: 1`. While it does, or reads the average weeks, the answer has the header
  `X-Tokenlayer-Pending: 1`, and the page comes back for the newer one, up to five times within about 9 s. A forced read
  that finds one being worked out, also the very first, is followed by another that starts after it.
- Closed hours of the past are read once and kept. An hour closes ten minutes after its end, because a reading made just
  before the full hour is stored only after it.
- The page asks once a minute while it is visible, and at once when it is looked at again with an answer older than 15 s.
  Hidden, it asks for nothing. A late answer never replaces a newer one: not when something was asked after it, and not
  when its `at` is before that of the drawn one.
- An answer is checked whole before anything changes. When one of the four cards, one of their limits or one of the fields
  the page draws is missing, of the wrong kind or not a value it can have (an `@` in a name, id, handle or allowance; a
  `kind` or `blocked_by` outside their lists), the last good answer stays and is marked late.
- Between two answers the Now line and the ruler move with the browser's clock; the readings stay at their times.
- In Fable an account counts 0 while its All models week is empty, now (`each[].blocked_by`) and in the forecast: from the
  moment the All models forecast has it run out until its All models reset. What it had left then comes back.
- `left: null` means the level is not known, and the page says "No reading". An unknown is never sent or drawn as 0.
- `stale_since` marks a card whose source failed: it keeps its last numbers, and the page shows when they were read.
- `cards[].who` maps each `each[].account` to what the page calls it: `name` (the short account name every view shows; the
  hub's accounts only) and `handle` (the opaque value a "Show email" press sends to `POST /api/identity`). No address is in
  the answer, and no name holds an `@`. They come from the reading the card is made of: a kept card keeps its own.
  `vendor_usage` names no account, so a vendor's handle and `extra` go with a card only when a snapshot showed the very
  reading it stands on (the same `observed_at`). Otherwise, for example just after a change of account, they are left out.
- The browser keeps the last answer (`localStorage`, `tokenlayer.limits.1`), only the fields the page draws, and draws it
  before it asks. One older than four days is thrown away. A revealed address is never kept: it goes when its panel closes
  or the page is hidden.
- The page's one Refresh also posts `/api/refresh` for Antigravity. After agy's read the server waits up to 8 s for a
  collection into `vendor_usage` that started after it. `stored: true` says that collection stored agy's reading or found
  it there, so the read that follows has it; `stored: false` that it comes with the next minute's collection. In the
  browser, an answer older than the kept one (another tab asked since) does not replace it.

### An average week: `average` of each limit

The dashed line goes on as the last 24 hours went. The dotted one goes on as his weeks usually do. Both start at the
level now and end by the same rules; only the pace differs. One definition holds for every limit (`src/limits/average.ts`):

- **A week's pace** is the points used in it, divided by its hours in which somebody could serve. Claude's accounts count
  together: their use is added up, and an hour in which two could serve is one hour. Hours in which the limit was empty,
  its five-hour window was empty, or (for Fable) All models was empty do not count.
- **The average pace** (`per_h`) is the middle one of the last four full weeks, counted back from the last closed UTC day. Of
  three weeks it is the middle one, of two the point halfway, of four the point halfway between the middle two. So one
  week with five times the use does not move it.
- **A full week** counts when the account was read before the week began, half of the week is known, and somebody could
  serve for at least a day of it. Its start may lie in a gap. With fewer than two there is no average: `average` is null, and the page draws no line and
  says no word of it. Fable has its own, from its own readings, and none when All models has none.
- **Over the hours of the week**: an hour that is busy in his weeks takes more of the pace, a night less, by Israel's
  clock, also across a change of the clocks. Each hour is mixed with its neighbours and with the same hour of the other
  days, takes at most three times the average pace, and counts by its own week's pace, so a wild week does not shape it
  either. A whole average week takes exactly the average pace: with use in few hours, what three times leaves over goes to
  the other hours.
- **A gap in the readings**: what was used across it is spread over it. Across a reset nobody knows what a vendor's meter
  used, so that time is left out, use and hours both. An account of the hub that is not asked is not used.

`average` is `{weeks, per_h, empty_at, future}`. `future` starts at the forecast's first point and ends where the line runs
out (`empty_at`), else at the reset that ends the running week, with two accounts the later one, at the level before it. A reset further away than the ten drawn days (a monthly meter)
is not reached: then it ends with them.
Like the forecast it knows resets, both accounts, the order they serve in, cooldowns and the five-hour limit; for Fable it
stops where All models runs out at its own average. It is null too when the level is not known, nobody can serve now or the
vendor names no reset. The rest of the answer does not depend on it. Earlier weeks have no forecast, so no `average`.

The first answer never waits for it: it goes out with `average: null` and `X-Tokenlayer-Pending: 1`, the server reads the
weeks behind it, and the next answer has them. Those are the closed days of the last five weeks (four, and one before them
for the level they start at), a week per question, kept with the days of "Earlier weeks" below. A day that was read once it
was three days old is not read for the average again; so after the first time only the last days are asked for, once a UTC
day, or when a card stands on other accounts (for that at most every five minutes, so until then such a card can be
without its average). A failed read keeps the average there was and is tried again after five
minutes. What it costs: `docs/proof/limits-average/cost.ts`.

### Earlier weeks: `GET /api/limits?before=<ms>`

The arrows of the page go back one week at a time: limits reset weekly, so every weekday, hour and weekly reset keeps its
place on the ruler. Only then does the page ask for this second, smaller answer (`src/limits/earlier.ts`); the answer
above is unchanged.

- `before` is the start of a UTC day, as one plain number. Anything else, also a second `before`, is a 400
  (`{"error":"Invalid before"}`). The day after it must be closed too, ten minutes past its end, because a line is read
  across the edge; so the newest `before` is yesterday's start.
- The answer is `{before, from, oldest, cards:[{provider, limits:[{id, past, past_resets}]}]}`: the nine days up to
  `before`, as the first answer says them (`history` works out both), with every reset and no forecast. Nine, so that one
  request holds each step: a week, and the part of two days that the first one reaches into the days already shown.
- A reset exactly at `before` belongs to the later stretch. Of it the earlier one has only the level before the step.
- `oldest` is the first reading any card's source has, or null. The arrow stops when the shown days hold it. Claude's
  readings (`proxy_usage`) are kept; `vendor_usage` and `session_events` go after 30 days. A provider without readings in
  a stretch has an empty line there, and the page says "No reading". A `before` at or under `oldest` reads no day.
- The accounts and meters are those the cards count now. A Claude account counts from its first reading ever: before it the
  line is that of the others. One that was known but not read leaves the line unknown.
- A vendor's line ends where nothing was read after a reset that has passed: what was used since is not known. A Claude
  account that was empty is full again at its reset, as in the first answer.
- If the hub has not answered since the server's start, it is not known which accounts to count: Claude's limits then come
  with `past: null`, and its card says "Could not be read". The other three do not need the hub. The page asks for such
  a stretch again with the next minute's answer, once a minute.
- Closed days are kept (up to 120), so the same days cost the store nothing for a while, and a week further back costs only
  its own days. A row can come late, for example from a Mac that slept: a day that ended less than three days ago is read
  again after ten minutes, an older one after a day. With the header `X-Tokenlayer-Refresh: 1` all days asked for are read
  again. A read that fails keeps nothing. What it costs: `docs/proof/limits-earlier/cost.ts`.
- The page keeps the stretches until it is closed, not in the browser's store. They are good for as long as the server's
  days, and Refresh reads the shown ones again; what is drawn stays until the new answer is there. When the accounts of
  a card change (another one signed in, one more or less), the kept stretches, `oldest` and an answer on its way all go.
- While a stretch is on its way every card has a band over the missing days; if it fails they say "Could not be read", and
  the next minute, step or Refresh asks again. Steps made before `oldest` is known end on the oldest week with a reading.
- The minute's answer renews the numbers and leaves the shown week as it is. The big number is always today's ("left now",
  "left of 200% now"), and at Now the hand says the same. Going back, the first day shown and every 1st say their month.

## Agents per Mac

`GET /api/agents-page` (`src/agents/answer.ts`) is all the Agents page (`agents.js`) reads. It answers how many
conversations work now, on which Mac, and whether that is a lot. An agent is one conversation: one distinct `session_id`
in `session_events`. `/api/agents` and `/api/overview` are unchanged.

- `m1`, `m4` and `both` each hold `now` (wrote something in the last 5 minutes), `hour` (in the last 60 minutes) and
  `usual`. A conversation that ran on both Macs counts once in `both`, so `both` can be less than the two together.
- **Usually** is the median of the same 60 minutes on each of the last 14 days: the hour that ends at this Israel time of
  day, to within 5 minutes. So it is set beside "in the last hour", never beside "working now". At least 7 of those 14
  hours must be known, or it is `null` and the page says nothing. A known hour without an agent counts as 0. It is also
  `null` for a late Mac, and for both Macs together while one is late or was never seen.
- `heard` is the Mac's last good status word (`ship_heartbeat`). Older than 3 minutes makes it `late`: `now` is then the
  count at that word, the page shows it grey with its time, and the hours since are not known. `both` then counts the
  other Mac alone, and the page says "M1 not counted".
- `hours` is one count an hour from `from`; `six` is 120 six-hour bars that start at 00, 06, 12 and 18 Israel time, with
  each start in `t`, because a clock change makes one of them five or seven hours long. The last of each is still filling.
  The oldest hour is the first that began after now minus 30 days: the store drops rows at that age, so an hour from before
  it would count only what is left of it.
- **Unknown is `null`, never 0**: before a Mac's first word, after a late Mac's last one, and all of it for a Mac that
  never sent anything. In `both` an hour is `null` only when neither Mac is known; where one of them is missing, the page
  lays the same faint band behind the other's bars.
- **Closed days** are kept in memory and read again now and then, because rows can come long after their day: from a file
  that could not be read, or that was found late. The last three closed days are read every 10 minutes at most, the older
  ones once a day, and any day every 10 minutes at most when a Mac is heard again that had given no good word 45 minutes
  after that day's end. All of it only while somebody asks, and behind the answer: only a Refresh reads yesterday
  together with today, when it is due.
- An open page asks the store 186 questions an hour: three a minute (the time and the Macs' words, the counts of now, the
  open day) and six for the last three closed days. Once a day four or five more read the older days.
- **After a start** the first answer holds today and yesterday. The days before them follow, eight at a time, newest first,
  so the page's week is there after the first stretch. The browser draws days that are not there yet from the answer it had.
- `unread` lists the closed days that have no count: from when to when, and whether reading them failed. Their counts are
  `null`. The page draws a moving band and says "Reading…" for days on their way, a still one with "Could not be read" for
  a failure, and says "No reading" only where nobody knows. `usual` waits for days on their way, and leaves failed ones out.
  A day that cannot be read now but that this browser has read before keeps its numbers: what was read stays, as on Usage limits.
- **A stretch that fails** takes nothing from today's numbers. It is tried again at half its size, down to one day, and at
  the full eight after a success. A day that fails alone is a hole of its own: the days before it are read all the same, and
  it is tried again, alone, after 5 minutes, then 10, and so on up to an hour. Two days failing in a row mean the store is
  at fault: nothing but today is read for 5 minutes.
- **At most two questions at a time** go to the store. The login may have eight, so the dashboard shares six places
  across all pages in arrival order and leaves two for other programs. The
  older days wait until today's answer is out, and then use one of the two places, also for the counts of late Macs they find.
- Each question asks for the two threads the `tokenlayer` login may have ([memory cap](telemetry.md)); ClickHouse refuses
  one that asks for more.
- The last answer is handed out at once, however old. One older than 20 seconds starts the next read behind it, and
  `X-Tokenlayer-Pending: 1` tells the page to come back for it. The server reads once at its start, so the first visit finds one.
- When the newest count failed, the last answer still comes with 200, and `X-Tokenlayer-Old: 1` says that it is the old
  one: the page marks its "Updated" time at once. A count takes the last one's place only when all of it was read; one that
  failed leaves every number and bar as it was.
- The browser keeps the last answer (`localStorage`, `tokenlayer.agents.1`) and draws it before it asks. One older than
  four days is thrown away. A number older than 5 minutes is shown with its time, never as "working now".
- Cost on 11.2 M invented rows (`docs/proof/agents-page/cost.ts`): under that login's limits, the first answer
  after a start takes 30 to 34 ms and all 31 days 344 to 378 ms. No question reads more than 3.4 M rows or uses more than
  74 MB. Each later read takes 22 to 35 ms. Not measured on the live store.

## Claude routing

`GET /api/routing-page` (`src/routing/answer.ts`) is all the Claude routing page (`route.js`) reads: which account serves
now, why, and what comes next. The switch is as it was: `POST /api/fable-split`, after a question. `/api/state`,
`/api/accounts`, `/api/metrics` and `/api/sessions` answer as before; the page of before that read them is described
under [Routing page](#routing-page-routing-srcdashboardroutingjs).

- **Who serves** (`accounts[].serves`) is read off the hub itself: for each model, the first account in the hub's own order
  that has it and is not out. So it is known also when the hub does not do what the controller wants. The page then says
  "Next" without a time, because the plan and the hub disagree. `out` says why an account takes nothing (`empty`, `five`,
  `paused`, or `out` when nobody says why), and until when.
- **What the card says** joins that with the requests that went through in the last 15 minutes, counted back from
  `served_at` (`accounts[].last` is the last one): new work and a request, "Serving now"; new work and none, "First in
  line" with "nothing served yet" (others have some) or "nothing served in 15 min" (nobody has); no new work but a request,
  "Still used, by threads from before". When the requests are missing, failed or old it says "First in line" and claims
  nothing. An account that is empty, paused or signed out keeps that word. Refused requests are not counted, so the page says
  "served" and not "asked".
- **The plan** (`line`, `plan`) is the forecast of Usage limits (`project()` in `src/limits/project.ts`), kept per account.
  At every moment the two lines add up to its total, and it runs out and comes back at the same times. `/api/limits` does
  not hold it and is unchanged. There is no plan under the fixed split, while the order is not confirmed (always so with one
  account or three, where the controller answers `UNKNOWN`), and while an account has no reading; the chart says which. An
  order that is not confirmed gives no reason either.
- **The past** (`past`, `served`) is what was read, and who served as the hub's requests say: five-minute slots with a
  request that did not fail. A pause ends a stretch only when it is long or another account served in it. A falling number
  proves nothing: where no request went through, the line is grey and the hand says "no request went through". Requests that
  name no account of the hub (none, or one that is gone) are a list of their own (`loose`, `loose_last`): there, and before
  the first record, the hand says "not known who served".
- **Times** are said to ten minutes within three hours and to the hour after that, but a time the hub itself named ("Paused
  until 20:37") is said exactly, on the card, on the chart and beside the hand.
- `order` has the rule that runs (`reset`, `split`, `no-clock`, `off`; `null` when not confirmed) and the one that would run
  when it is on (`when`): the card wears that one's name. `off` are the stretches without the order, `log` the changes.
  Everything the answer says about the log has gone through `withoutAddress`; an address comes only from
  `POST /api/identity`, after Show email, and goes when the panel closes.
- `bars` (48h, 7d, 30d), `threads` (3h, 24h) and `projects` (this week, last week, 30d) ask the same questions as the older
  reads. Only what goes through the hub is in them.
- **Each part is read by itself**, two questions at a time beside the forecast's own (five together at most, measured), at
  its own pace while somebody asks: who serves every 10 seconds;
  the numbers, the 48 hours and who served every 20; the threads of 3 hours every 30; the week every minute; 24 hours every
  2; 30 days every 5; last week once an hour. The last answer is handed out at once and
  `X-Tokenlayer-Pending: 1` tells the page to come back. `failed` names the parts that could not be read: they keep what they
  had and stay named until a read works, and the page marks its "Updated" time. When the bars or the past it shows could not be
  read again, that time is theirs. Unknown is `null`, never 0.
- **The projects of 30 days are read only on demand**, with `?projects=30d`, which the page adds while 30d is pressed. They
  are then kept for ten minutes, also at Refresh, and the list says "Reading" until the first ones are there. No other query is
  taken (400, before the store is asked).
- Days and weeks end when they end: "This week" and "Last week" are read again once Monday has begun, the 30 days with each new
  day (Israel). Every question holds the server's time (`momentSQL`), never the store's clock, so a store whose clock is
  behind cannot put last week under "This week", and the bars and their numbers are of one moment. The page does not draw a week's list after its Monday, also not from an answer it already had.
- `?uses=` in the page's address (`24h`, `week`, `lastweek`, `30d`; without it 3h) opens that list.
- The page asks every 30 seconds in view, never while hidden. It checks an answer before anything changes (`usable`): one
  that is broken, or older than the one drawn, changes nothing. The last one is kept in the browser (`localStorage`,
  `tokenlayer.route.1`) without threads and projects, and drawn before anything is asked. After 5 minutes without a new
  reading nothing "serves now": the card says "Served at 17:37".
- After a change the order card says "Changing" until the page has asked once more. Then it says what the hub was read to
  have, and only a read of the hub that began after the change counts (`order.at` against the header `X-Tokenlayer-At` of the
  `POST`). Until there is one it says what the `POST` confirmed, or "Not confirmed" without a button when it confirmed
  nothing; nobody "serves" and there is no plan meanwhile. The server holds the same line for a page opened anew
  ("Changing"). When the `POST` brings no time, the page turns its own clock's into the server's with the next `GET`, whose
  `X-Tokenlayer-At` says when it arrived there. The time of the last change is kept beside the kept answer
  (`tokenlayer.route.changed`): one whose `order.at` is older is neither kept nor drawn, whichever tab it is from.
- Cost on 11.3 M session rows and 1.0 M requests, invented (`docs/proof/routing-page/cost.ts`), under the login's limits:
  the first answer after a start takes 332 to 349 ms and reads 1.9 M rows; Refresh reads 1.4 M in about 50 ms. No question
  uses more than 189 MB (the history of Usage limits' forecast, once per start). The projects of 30 days are 12.2 M rows in
  184 to 229 ms, only while 30d is pressed. Not measured on the live store.

## Spend by project

`GET /api/spend-page` (`src/spend/answer.ts`) is all the Spend page (`spend.js`) reads. It answers where the tokens went:
the total, its price, one bar per day, week or month, and the projects.

- `?span=` is `week` (from Monday, one bar a day; the default), `30d` (a bar a day), `90d` (a bar a week) or `all` (a bar a
  month). Thirty days are thirty calendar days in Israel, today included, and ninety are ninety. `?week=` with the date of a Monday
  is that week, once it is over. Anything else is a 400, before the store is asked.
- Counting, splits and prices are `spendAll`'s (`src/dashboard/spend.ts`), so this answer and `/api/spend` below give the
  same totals, projects and prices. A test holds both to that for every range.
- `late` names the Macs whose numbers may be missing in these days: those with no good status word for 20 minutes, or, for a week
  that is over, none since it ended. `unchanged` says since when nothing has moved, once that is 6 hours.
- Bars say what they are: `in_progress` is the one of today, `future` is still to come, `before_records` lies before the
  first recorded day, and `uncovered` names agents whose own records start later. None of these is a zero.
- A range is good for 20 seconds, and never past midnight in Israel, when its last day is not today any more. A week that is over is kept and read again by the rule of Usage limits' closed days (`due` in
  `src/limits/earlier.ts`): after 10 minutes in the three days after its end, when a Mac that slept may still send its
  sessions, and once a day later on. `X-Tokenlayer-Refresh: 1` always reads again.
- The questions for one range go one after the other, so an older answer never replaces a newer one. An answer is whole or
  it is none. When a new read fails, the last good answer comes with `X-Tokenlayer-Old: 1` and the page marks its
  "Updated" time; with no answer yet it is a 503. The failure is remembered for that range: every later question reads again,
  and the mark stays until a read works.
- The page takes an answer or a kept copy only when it is whole: each bar's and each project's agents, places and models must add up
  to its tokens. A copy that cannot be drawn is dropped, and the page asks all the same.
- Tokens without a project of their own ("Other folders", "No folder recorded", "No session id") stand below the projects and
  are never behind "Show … smaller projects".
- The browser keeps the four ranges (`localStorage`, `tokenlayer.spend.1.` and a name for the login, which the page
  carries in a `copies` tag) and draws them before it asks. Copies of another login are removed. One older than four days, or a
  week that is not this one any more, is not drawn. One from the day before is drawn with the mark until the new answer is there.
- Cost on 85,000 invented rows (`docs/proof/spend-page/cost.ts`): under that login's limits a cold answer takes 16 to 72 ms with
  three questions, and no question uses more than 13 MB. A kept week asks nothing. Not measured on the live store.
- `/spend?source=hub`, the live hub half of the page before this one, now leads (302) to "Who uses it" on Claude routing,
  with the projects of the same time.

## The older Spend reads

`GET /api/overview?agents=7d&section=agents` and `GET /api/overview?spend=week&section=spend` return only
`as_of` and the requested part of the overview. They skip the hub, routing state and forecasts.
`GET /api/spend?span=week&section=spend` keeps the daily history and its agent, location and model splits,
omitting unused fields such as app and family totals. Each section uses its own span parameter and cache entry.
An unknown section or a conflicting span parameter returns 400. Without `section`, the full answers are unchanged.

`GET /api/overview` and `overview.js` served the older Spend and Agents pages; no page loads them any more. Its account, meter and forecast fields, and
`/api/vendors` with `/api/tools`, served the Usage limits page before `/api/limits`. No page reads those two any more;
they still answer. BrainBar reads `/api/usage`, which is worked out from the same readings and is unchanged.

`GET /api/overview?window=3h` accepts `1h`, `3h`, `6h`, `24h` and `7d` (default `3h`); other windows return 400.
`pace_span` in the response echoes the window it answered. Each window reads that much hub history. `7d` sends each
run of identical consecutive readings (same level, same reset) as its first and last reading, the last carrying `n`, how
many readings it stands for. The pace restarts only where a reading differs from the one before it, so this gives the
same rate, restart, span and reading count as every reading, including a drop or a reset inside one minute. A `7d`
read waits for the hub's live readings and also splits runs at each live reading's own timestamp, so a reading stored
at that moment is always its own row: the live reading is added to the count only when nothing was stored at its
timestamp, never judged from a run's ends. The read is bounded to 200,000 rows (`PACE_ROW_BOUND`) and 10 s; a week over either bound fails ("Burn source unavailable")
instead of returning a shorter week.
Two optional spans serve Spend and the Agents page of before: `agents=7d|30d` (default `7d`) and `spend=week|lastweek|30d`
(default `week`). An unknown span is a 400 (`{"error":"Invalid span"}`); the pages read `?span=` from their own address
and fall back to the default before asking. Each window × agents × spend combination is its own cache entry, and every
combination runs the same queries as the default overview (the span only moves their window and bars).
Its response contains:

- `as_of`, `window`, `limits`: reference clock, linear burn window and freshness thresholds.
- `accounts[]`: short label, hashed credential, status, routing role, effective model catalog,
  `read_at`, `stale`, and `weekly`/`fable` meters (`pct`, `reset_at`, `observed_at`, `state`, `words`).
  The page's Both accounts view adds the Fable meters in the browser, with no API change. Each account counts as
  its own percentage left of its own Fable allowance (the hub's per-account `7d_oi` utilization). The total is in those
  per-account points, out of 100% per current account; the hub sends no allowance sizes, so it is not a weighted
  amount, and the tile says so. Only current readings count: `fresh`, `held` (no Fable request since the reading)
  or `inferred-full` ([full since its reset](usage-json.md#claude-capacity-after-a-reset)).
  A `stale` reading is shown as dated last-known usage with its age, out of the total. An account whose `status` is
  `disabled` is shown as disabled with its last reading, out of the total. The hub sends no Fable entitlement signal,
  so `state: "none"` (no Fable reading) is unknown: out of the total,
  named, never counted as 0% or as full, and never shown as "not on this account" on the account's own view either.
  A genuine 100% used is 0% left and counts. Each account's row keeps its own reset beside its held or stale
  evidence; the tile names a reset "first" only when every account's next reset is known, else the "earliest known".
  A header that a controller clear superseded is not a reading here ([the shared rule](usage-json.md#claude-capacity-after-a-reset)).
  `/api/accounts` picks between the hub's and the controller's reading by the same `claudeReading`, so both routes agree.
  On `/api/accounts`, `idle: true` marks an unused window. `/api/limits` counts 100 left with no reset time. It keeps the old measurement in history and leaves the pool unknown if a cleared account has no current reading.
- `routing`: saved mode, spill setting and applied state. Effective catalogs in each account are the
  models actually available; a saved role alone does not establish successful routing. Roles are
  `fable`/`other` only in partition mode; drain/off report `all models (by priority)`. A role only names the Fable
  account of the fixed split. It does not say what an account serves: under the normal reset-first rule both accounts
  serve every model. An account's card therefore says what it serves now from `models` and `priority` ("Serves every
  Claude model first", "Next in line after …", "Serves Opus and Sonnet only"), never from its role.
- `burn[]`: each account's weekly/Fable `per_hour` in percentage points, `empty_at`, `outlook`,
  `run_out` (timestamp, `"not before reset"`, or null), and `next_reset` (`at`, `pct`, `projected`).
  Reset gain is percentage points restored when the meter resets to zero. With no measured pace,
  gain uses the recorded utilization and `projected: false`; unknown utilization gives null.
  Both reset gain and `outlook.at_reset_pct` use the reading time as their linear projection anchor.
  Each pace also says what it stood on: `lookback_hours` (the window asked for), `span_min` (minutes between its first
  and last reading), `since` (its first reading), `cut` (`"reset"` or `"drop"` when the line restarted inside the
  window, else null) and `data_from` (the earliest reading in the window, of any cycle). A 7 d pace after a reset 60 h
  ago therefore reports about 60 h, never 7 d.
  Each window also carries `pace_24h` (`window`, `per_hour`, `empty_at`, `run_out`, `next_reset`, `words`): the same
  method over the last 24 hours, for the page's chart tooltip. A failed 24 h read leaves it null; the chosen window stays.
- `history[]`: hour-end weekly readings over eight days, grouped by quota reset so changes within
  an hour survive. Rows carry credential, label, hour, read time, percentage, `fable_pct` (the Fable meter
  in that hour, null when the hour has none), reset time and `reset_point`. Gaps remain gaps; no readings are invented.
  Each Claude account's `weekly_gaps` lists intervals without a reading in the current week, with
  `from` and `to` in epoch milliseconds. The hourly aggregate counts requests even without quota
  headers. “No traffic through the hub” requires zero requests for that account and stops at the
  latest stored Claude request across all accounts. This assumes requests arrive roughly in time
  order. The drain replays the oldest batch first, but a late request’s hour can stay marked idle
  until the first refresh after ClickHouse stores the request. Repeated insert failures can keep
  the batch in the drain’s spool indefinitely. Later gaps, empty history and requests without
  readings show “No readings”. Stale meters and failed history reads supply no idle bands.
  Adjacent hours of the same kind share a band. Idle stretches under two hours keep their details
  in the tooltip and the “Gaps” list. “No combined readings” runs from the earliest current
  account week to the first pool total, clipped to the visible range.
- `agents`: per-Mac current, hourly and daily distinct session counts, one bar per bucket, heartbeat age and freshness.
  A session is running if it emitted an event in the last five minutes. `span` (`7d`, `30d`) and `kept_days` (30, the
  session_events TTL) sit beside `macs`. Each Mac's `hours[]` holds one count per bar of `bucket_hours`, from
  `hours_start`: 168 hourly bars on 7 d, 120 six-hour bars on 30 d, on the Israel clock (00/06/12/18). `both` is the
  same view for the two Macs as one (`mac: "both"`, `name: "Both Macs"`): its counts come from a `GROUPING SETS` total
  row, so a conversation seen on both Macs counts once. It is `stale` with the Macs' words whenever either Mac's
  counts may be low. A span past 30 days would read lane C1's durable daily history through its own `AGENT_SPANS`
  entry; none exists yet.
- `spend`: `span` and its window: the current ISO week, Monday midnight in Asia/Jerusalem through now (DST aware,
  the default); `lastweek`, the Monday before through this Monday (calendar days, so a clock change cannot move it;
  never `stale`, it is closed); or `30d`, the last 30 days. Only `provider = 'claude'` rows count (the page says
  "Claude through the hub"). Token totals and project rows. Spend rows use the same model-family token fields as `/api/sessions`. A project is the shipper's normalized `project`, so repo roots and
  worktrees roll up together; raw cwd paths never become project labels. An empty project on a
  folder event is `(other)`. ASOF uses session ID and exact event time, with its right side ordered
  by session and event time. Context is bounded to the window's start minus two days through the window's end (now, or this Monday for
  `lastweek`, so a closed week never takes a folder first seen later). session_events keeps
  30 days, so on the 30-day span the oldest requests can find no folder and count as `(no folder recorded)`; the page
  says so. A session with one folder in its context takes that folder directly; only sessions that moved (36 of 10,220
  over 30 days on 2 Dec) go through the per-event ASOF match. That gives the same rows as matching every session
  (checked on live data for each span) for a fraction of the join.
  A request before the first folder event falls back to that session's earliest folder in this
  bounded context. No folder in that window is `(no folder recorded)`; this does not establish
  that the session never shipped before the lookback. No session ID remains `(no session id)`.
  Later folder changes never move earlier requests. Simultaneous context events use ingestion
  time, byte offset and content hash as a deterministic tie break.

`GET /api/spend?span=week` is Spend by project across every app (the Spend page read it until `/api/spend-page`). It reads
`tokenlayer.usage_daily` (durable daily totals, `docs/telemetry.md` § Durable daily usage) **with `FINAL`**: a
`backfill-daily --replace` hides old rows behind newer all-zero rows, which a plain `sum()` would still count until
ClickHouse merges (`tests/integration/dashboard-spend.it.test.ts` fails without it). `span` is `week` (Monday of the Israel
week through today, the default), `lastweek`, `30d` and `90d` (that many Israel days including today) or `all` (from the
first recorded day). An unknown span is a 400 (`{"error":"Invalid span"}`); a failed read is a 200 with
`{"source":"apps","span":…,"error":"Spend source unavailable"}`, never an empty success. Each span is its own 20-second
cache entry. Its response:

- `source: "apps"`, `span`, `from` / `to` (Israel days, inclusive), `first_day` (the oldest recorded day, null when the
  table is empty), `bucket` (`day` for the weeks, `week` for 30 and 90 days, `month` for All), `as_of` (ClickHouse's clock).
- `updated_at`: the newest change to the table (`max(updated_at)`). The M1 job recomputes the last seven days every
  15 minutes but writes only rows that changed, so a quiet night changes nothing: `stale` turns true only when nothing has
  changed for six hours (`words` then says the rollup may have stopped); otherwise `words` is "Updated every 15 min".
- `total`: `tokens`, `cost`, `unpriced_tokens`, `messages`, `reasoning`. Tokens are input + output + cache read + cache
  write. Reasoning tokens are already part of output for both vendors (Codex: `total_tokens = input + output`, with
  `reasoning_output_tokens` inside output; Claude bills thinking as output), so `reasoning` is reported but never added.
- `agents[]` lists Claude, Codex, Antigravity and Other in bar order, including zero-token agents. Native Claude and Codex
  clients count under their agent. Antigravity CLI counts under Antigravity. Kiro and unknown clients count under Other.
  For `t3-code`, the recorded Claude, Codex or Antigravity harness identifies the agent. A generic `t3` harness uses the
  recorded Claude or GPT model family if recognized. T3 tokens without agent attribution count under Other and are
  reported in `unattributed_t3_tokens`. This uses existing daily rows and needs no backfill or schema change.
- `locations[]` lists Terminal, In T3, T3 or Agent SDK, Desktop app, Headless, Cloud and Unknown when present, by recorded
  client. Each carries two separate facts, null when not recorded: `launched_by`, the app that started the run when its own
  stamp survives in the daily row (T3 Code, Codex Desktop, Claude cloud), and `ran_as` (`interactive` or `headless`), the
  mode the agent's own entrypoint/originator marker reports, with `ran_as_source: "agent marker"`. T3 or Agent SDK holds
  legacy Claude or generic `t3-code` rows that could also come from a plain Agent SDK run. A GPT model ID on a generic
  row identifies the model family and leaves the launcher unknown.
  Headless includes `claude -p`, the Claude Agent SDK, `codex exec` and the Codex SDK. Each row contributes its tokens to one location.
- `families[]` lists GPT, Opus, Sonnet, Haiku, Unknown models and Fable when present. For compatibility, the API also
  continues to return the legacy `apps[]` totals by `usage_daily.client`. Each total has `key`, `name`, `tokens`,
  `cost` and `unpriced_tokens`.
- `periods[]`: one bar per `bucket` from `from` (this week's run to Sunday, the coming days empty): `start`, `end` (its
  last day), `from` (the first day it counts), `in_progress` (it holds today, so its numbers are "so far"), `clipped` (the
  span starts inside it: the 90-day edge, or the first recorded day), `tokens`, and the token splits `agents`, `locations`,
  `families` and legacy `apps`.
- `rows[]`: one per project (the shipper's normalized project; `(other)` and an empty project as on the hub view; a
  worktree folder named after its repo, `X.wt`, `X-wt` or `X-slotN`, counts as `X`, which also folds rows written before
  the rollup did this, by `foldWorktree` in `src/usage-daily/project.ts`), biggest
  first: `project`, `tokens`, `cost`, `unpriced_tokens`, `messages` (model replies with usage), and the same splits as
  `periods`. Each split adds up to the row's `tokens`, and the rows to `total.tokens`.
- `unpriced[]`: each model with no list price and its tokens (`(no model recorded)` for rows with no model id).
- `prices[]`: the vendor price pages and the date they were checked.

Cost is what the tokens would cost at each vendor's public API list price (`src/dashboard/prices.ts`: one entry per
model id with its source URL and date checked). The figures match the first-party entries of LiteLLM's price file, which
T3 Code's usage page prices from, and were checked against platform.claude.com and developers.openai.com. Standard tier,
short context (no long-context surcharge: daily totals keep no per-request prompt size) and the shortest-lived cache
write, so the figure is a floor. A model with no list price keeps its tokens, adds nothing to cost, and a project, app or
family whose tokens are all unpriced has `cost: null` (the page shows "—" and a footnote with the unpriced share). No
Gemini model appears in the history (agy records no model id), so no Google prices are listed.

The page draws the time strip by span. On 90 days and All every column with tokens is full height, split as shares of
its tokens, with its total on top (the volume grows ~40x over the history, so heights would draw the early months as
nothing). On the shorter spans height is tokens against the peak column, a column with any tokens is at least a 3 px
stub, and only the peak carries its total. A part period (`in_progress` or `clipped`) is drawn at half opacity, as
Routing draws its bar in progress, and the caption under the strip names it ("Dec so far"). Projects with 1% of the
span or more show (at least 8, at most 25), Other folders and No folder recorded come last, and the rest fold into one
row that opens them. A row is starred when 1% or more of its tokens have no list price.

The page of before kept the hub view one switch away (`?source=hub`, "Live hub"): the overview's `spend` section below, with
request counts and exact to the minute, for the spans it reaches (this week, last week, 30 days; the page greys out 90 days
and All there, and a hub address asking for them shows 30 days). The live hub shows Claude traffic split by model family.
Daily history defaults to By agent (`?by=agent`, also the destination for old `?by=app` links). By where it ran
(`?by=location`) and By model (`?by=model`) use the same response, so switching the split makes no read.

Quota readings older than ten minutes can be `held`: their value is unchanged by hub-visible traffic.
One bounded `proxy_usage` aggregate groups by credential and counts requests strictly after each
meter's `observed_at`, through the overview clock. Fable counts only `startsWith(model, 'claude-fable-')`;
the weekly meter counts all Claude requests. Zero relevant requests plus a future reset gives `held`,
with the last percentage and an Israel-time "Unchanged since …" line, without a warning icon.
This proves absence of recorded hub traffic only, not usage outside the hub or requests not drained yet.
The scan is bounded to eight days with `max_execution_time=5`; older observations, failed queries,
unknown resets or positive counts stay `stale`. A fresh reading stays `fresh`.
Other quota readings become stale after ten minutes; heartbeat data after three minutes; spend after
fifteen minutes without a request. Each threshold is returned in `limits`. A passed reset without
a newer reading gives 0% used and the state `inferred-full`. Burn restarts on
reset changes or a drop of two points or more below the line's high (overlapping requests interleave
readings either side of a 1% tick, so a one-point dip is noise), requires a 15-minute span, and uses the first-to-last
linear method from `src/usage/projection.ts`. These are estimates of hub-visible traffic.
A failed dependency replaces its affected overview section with `{error: "... source unavailable"}`;
other sections still return normally with HTTP 200. Account failures also make burn unavailable.
Raw dependency errors are suppressed to keep private paths and query details out of responses.
`/api/agents` returns 503 if any of its own queries fail; hub or overview-only failures do not affect it.
Heartbeat reads look back one day; older/missing heartbeats have null age and stale status.
Both query lookbacks are stated in `limits`.

The overview also returns `forecast` (cut D; omitted in lean reads), the usual-week line per Claude account:
`{method:"hour-of-week", accounts:[{credential, weekly, fable}]}`. Each meter is either
`{method, origin, points:[{t,v}], stop:{at, why:"reset"|"support"|"horizon"}, weeks:{min,max}, history_days, measured}`
or `{method, points:null, reason, history_days, measured}`. `origin` is the serving time; the line starts there at the
latest recorded reading. A meter abstains with a reason when it has no readings, when its latest reading is over 10
minutes old (30 for Antigravity), when its reset is not reported or has passed, or when an hour lacks two earlier weeks
of readings; there is never a flat fill-in. `measured` is that meter's own row from the weekly check (docs/forecast.md):
`{scored_at, failed_at?, qualified, horizons:{"6h"|"24h"|"reset": {eligible, targets, predicted, n, mae, target_coverage,
prediction_coverage, paired, paired_mae, pace1_mae, pace3_mae, pace6_mae, pace_mae, completed_cycles, thin}}}`, or
`{scored_at:null, reason}` when it was not scored. The pooled total is never scored. A failed history read gives
`forecast: {error: "Forecast history unavailable"}`. `/api/vendors` adds `forecasts` per vendor entry, one line per window
the feed reports (keyed by window, so the page draws the window it binds at its own clock), and
`agy_quota.forecast[pool][weekly|five_hour]`. When the vendor history read fails, those are absent and
`forecasts_error` / `agy_quota.forecast_error` say so: `{error: "Forecast history unavailable", failed_at}`; the current
meter values are still served. Absent with no error is an older server. Every earlier field is unchanged, so older
clients read the same response.

U2 adds, to every abstaining meter: `cause` (`no-readings`, `stale`, `unknown-reset`, `past-reset`, `short-history`,
`sparse-hour`), `last_at` (the newest reading known at the origin, or null), `hour_weeks` (earlier weeks with a usable
pair at the origin's hour) and `next` (the evidence that would bring the line back, in words). Every meter, line or
not, also carries `rough` (`src/forecast/rough.ts`): `{method:"recent-pace", origin, points:[{t,v}], stop:{at,
why:"full"|"reset"|"horizon"}, rate_per_hour, lookback_hours, span_hours, readings, anchor:"fresh"|"held"}`, or
`{method:"recent-pace", points:null, cause, reason}`. It is a straight line at the meter's average pace over the last
24 h of its current reset cycle, never across a reset or drop, from a fresh reading or (Claude only) a held one the hub
proved unchanged since. The held proof counts only when the hub's reading matches the history's last one in time, value
and reset (within a minute); an unknown or different reset abstains as `stale`. Every rough line is also checked
against the reset the card's current reading shows for the same account, pool and window (the hub's reading for Claude
weekly and Fable, the snapshot's `resets_at` per window for Codex and Grok Build, each pool meter's `refreshes_at` for
Antigravity): a current reset more than a minute from the recorded one abstains as `reset-mismatch`, none as
`unknown-reset`, one already passed as `past-reset`; within the minute, the line stops by the earlier of the two.
History stores only the binding allowance's readings, by length, so a vendor window's current reset is the binding
allowance's own (`resets_at` on the vendor entry, after the reader re-chooses the binding at its clock), never the first
listed window of that length. Each vendor line carries `current_reset`, the reset it was made for. A non-binding length
shared by allowances that reset more than a minute apart has no line at all (`cause: "ambiguous-allowance"`,
`current_reset: null`): the readings cannot say whose they were. The page draws a line only when `current_reset` is
exactly the reset of the meter it shows, after its own rebind (no minute's grace: two allowances of one length can
reset seconds apart, and one's line is never relabelled as the other's); otherwise it says the line was made for
another allowance, or, when the meter shows no reset, that it cannot tell whose the line is. With no
known current level, no known reset ahead, or under an hour of readings it abstains.
It is not scored and the page draws it only when the usual week has no line, dotted and named "Rough estimate".

The line is computed from the readings the weekly check replays (`src/forecast/history.ts`, `forecastBasis` in
`src/forecast/seasonal.ts`): the same columns, the same 30-day window, every intrahour drop and reset, and only readings
already ingested. Claude's history is read in full every 15 minutes and topped up with newly ingested rows on each
overview; a late reading dated inside the cached history forces a full read. The dashboard's query drops only repeated
readings that are not their hour's last (`liveOnly`), which leaves the line at the present unchanged; on synthetic
data at one reading per 10 s for two accounts, it returned 3,940 rows in about 300 ms against 1.04 million raw rows.
Vendor readings (about 26 ms) are read on every refresh. The chart's recorded lines keep their hourly display queries.

`GET /api/agents` (read by BrainBar) returns
`{as_of, macs:[{mac, running_now, last_hour, heartbeat_age_s, heartbeat_result, stale}]}` for m1 and m4.
`heartbeat_result` is the last beat's `"ok"` or `"error"`. `stale` is true when the last beat reported an error, is over
three minutes old or is missing, so the counts may be low; a small `heartbeat_age_s` alone does not mean healthy. Both
have the same values as in `/api/overview` and were added later: a reader that does not know them can ignore them.
Missing heartbeats have null age and result. This poll omits the seven-day hourly query and hub reads.

## Usage summary for menu-bar apps (`GET /api/usage`, `src/dashboard/usage-api.ts`)

One small read for BrainBar (and anything else on the tailnet), behind the same login as every route; read-only,
`Cache-Control: no-store`, cached about 20 s on the server (`X-Tokenlayer-Refresh: 1` forces a read). It summarises the
readings the pages already use (the account meters with the 24 h pace, the M4 vendor snapshot, the reset ledger, the
hand reading): one hub credential read and at most three ClickHouse queries (24 h pace, clock, the held-meter proof); no
catalogs, history, agents or spend. A failed read is a 503 `{"error":"Usage source unavailable"}`: an old body is never
replayed as current. A forced refresh that fails does not clear the last good read: an ordinary poll inside its 20 s
can still get it.

```
{ schema: 1, as_of,
  claude: [ { account, role: "fable-first"|"other-first"|null,
      weekly: { used_pct, resets_at, read_at, stale }, fable: { used_pct, resets_at, read_at, stale },
      run_out_at,                       // weekly, at the 24 h pace; null when not projected
      resets: { left, kind: "fable"|"weekly"|"unknown", expires_at, checked_at } | null } ] | null,
  routing: { mode, applied } | null,
  labs: [ { id: "codex"|"cursor"|"antigravity"|"kiro", name, used_pct, resets_at, read_at, stale,
      source: "live"|"hand"|null, retired?: true,
      windows?: [ { id, kind, window, used_pct, resets_at } ],     // codex and cursor only
      pools: [ { id: "gemini"|"other", used_pct, resets_at,
        weekly?: { used_pct, resets_at }, five_hour?: { used_pct, resets_at, off?: "weekly"|"unknown" } } ] } ] }
```

- Percentages are USED, 0–100, as in the M4's `usage.json`. A value never read is null, never 0.
- A stale meter keeps its `read_at` but its `used_pct` is null: an old percentage is never offered as current.
- `resets.left` is a fact only when confirmed (the Routing page's rule); otherwise null. After `expires_at` it is 0.
  Resets and run-out join each account by its identity from the same hub read, never by display label.
- Every verdict uses one clock, `as_of`. A live pool past its own `resets_at` has not been read since: its `used_pct`
  is null, and the lab's value is its tightest current pool. When every live pool (or a single meter) is past its
  reset, Antigravity falls back to the hand reading; any other lab is stale with null. Codex and Grok Build re-choose
  their binding window at `as_of`: when it has reset since the snapshot was read, the tightest window still current
  gives the lab's value.
- Every reading from the M4 transfer (Codex, Grok Build and Antigravity alike) counts only while it is at most 10 minutes
  old and at most 60 s ahead of `as_of`, whatever the snapshot's own `stale` flag says: that flag was set when the
  snapshot was taken. Outside those limits, or without a read time, Antigravity takes the hand reading and any other lab
  is stale with null. agy's own file (30 minutes) and the hand reading (its window lengths) keep their own limits.
- Antigravity falls back to the hand reading (`source: "hand"`): used = 100 − left; each window counts for its own
  length (5 h, 7 d) or until its entered reset. A pool whose windows have all run out is null (reset since, not read
  since); the lab's value is its tightest current pool, and it is `stale` with null once no window is current. A live
  reading wins.
- Antigravity from the M4 transfer (`source: "live"`) has one row per fixed pool id, never two. The transfer may carry
  both of a pool's windows; each fills its own slot (`weekly` for 7 d, `five_hour` for 5 h; a slot it lacks is
  `{ used_pct: null, resets_at: null }`). The pool's `used_pct` is its tighter current window. With none current the
  pool is null and keeps its binding window's passed reset, as before.
- Antigravity read from `agy usage --json` on the M1 (docs/agy-quota.md) comes first, window by window, with the
  same choice as the card (overview.js `agyState`). agy's own window counts while its reading is at most 30 minutes
  old and the window has a number (0 included) or a disabled status. A window agy did not report, one past its
  refresh, and every window once agy's reading is older take the M4 transfer's current reading of that pool and
  window when there is one (not marked stale, at most 10 minutes old, reset still ahead). Otherwise the window is
  null: an aged reading is never offered as current. `source: "live"`; the pool's `used_pct` and `resets_at` are its
  tighter current window, and the lab's `read_at` is the read time of the window that binds it (agy's or the
  transfer's). A disabled window has `off: "weekly"` when agy gives weekly exhaustion as the reason, or
  `off: "unknown"` for another reason. A window blocked by the weekly limit drops `off` once the weekly reset passes.
  When no window of either source is current, the transfer rules above and then the hand reading apply, as before.
  The card then shows agy's aged windows with their age and counts none of them, so a hand reading older than that
  aged read gives the summary a value the card does not show. The hand reading's pools carry the same two windows.
- `claude` is null when the hub can't be read; the labs list always has its four fixed ids, in that order.
- `name` is what a person sees: `cursor` is "Grok Build". The id stays `cursor` (cache, history, older clients).
- `kiro` is retired (2026-12-04): it keeps its id so a client indexing four ids keeps working, and is always
  `{ used_pct: null, resets_at: null, read_at: null, stale: true, source: null, pools: [], retired: true }`.
- Codex and Grok Build add `windows`: every limit the provider reports (Codex `primary` 5-hour, `secondary`
  weekly, `individual` monthly credit; Grok Build `totalPercentUsed`, `autoPercentUsed`, `apiPercentUsed`, each with the
  billing cycle's own `window` length, while `kind` is always `monthly`). Every id stays, even where the card folds the
  plan total into its one allowance's meter.
  Each window's `used_pct` is null once past its own `resets_at`, and null for every window when the lab is stale.
  All three new fields are additive; schema stays 1.

## Routing page (`/routing`, `src/dashboard/routing.js`)

The page of before, and what its script `routing.js` reads. The page of today is [Claude routing](#claude-routing); the script stays
until the clean-up PR, and its tests draw it through `tests/dashboard/fixtures/old-routing-page.ts`.

The page is titled "Claude routing" and says under its title that only Claude goes through the hub: Codex, Grok Build and
Antigravity use their own accounts and are not routed here.

The page only reads: `GET /api/state`, `/api/accounts`, `/api/metrics?window=48h|7d|30d` and `/api/sessions?window=3h|24h`.

Tokens per hour has a span picker (48 h, the default; 7 d; 30 d), kept in the address as `?span=` (an unknown value is
the default, and the default drops out of the address). `/api/metrics` buckets by span: hourly over 48 bars, six hours
(Israel 00/06/12/18) over 28, a day (Israel midnight) over 30. `hour` in each row is the bar's start in UTC; `span` is
`{id, bucket_hours, bars}`. The page lays out the bars on its own clock (`spanBars`, the same rule as the server's
`spanBuckets`, held equal by a test across both clock changes) and snaps each row onto the last bar at or before it.
`freshness[0].first_at` (`min(ts)`, read in the same query as `last_at`) is where the hub's records begin: bars that
end before it are drawn as "no records", never as zeros. The 48 h read is cached 15 s, 7 d 60 s and 30 d 120 s.
The hub moves traffic between the two accounts by itself. The rule is the state's `fableSplit`:
- `reset-first`, the normal one: everything, Fable included, goes to the account whose week resets first. When it runs
  out, the other takes over. Equal weeks are decided by the five-hour limit, then by the Fable account. If only one
  model is refused there, only that model moves. While no reset time is known for either account, the controller runs the
  fixed split below, and the page says so.
- `fable-on-a`, set by hand with `tokenlayer fable partition --fable-on-a`: Fable goes to the Fable account first and
  everything else to the other account first, and when one runs out the other takes over.

The controller watches resets by itself. The Fable split card asks for confirmation and sends
`POST /api/fable-split` with `{"mode":"off"}` or `{"mode":"partition"}`. Both modes use
the same controller as the CLI and report success after the hub reads back the change.
The retired POST paths (`/api/switch`, `/api/non-fable-spill`, `/api/reset-pressed`, `/api/resets`)
return 410. Requests that fail the login or CSRF checks return 403. Confirmed count seeding uses the CLI.

The Fable split card has one plain line for the rule and one for what is happening now. The rule line, the lanes, the now
line and the on/off dialog all follow `fableSplit`; a state without it is said as such, never guessed. The card states
only what the hub has confirmed, from reads of the same refresh:
- **Where traffic goes** comes from the hub's read-back routing in `/api/accounts` (each account's `catalog` and
  `priority`), resolved per model: each model goes to the one highest-priority account whose catalog has it (two at the
  same priority: no account is first). The lanes then group those models by account, so a single-model spill (an
  Opus-only cooldown on the other account moves Opus to the Fable account while Sonnet stays) shows exactly that mix.
- **Why, under the reset order**, comes from each account's `order` in `/api/accounts`: `{ out, week, five, fable }`,
  the controller's own ranking of that account (`drainRank`: whether it is out, and its next weekly and five-hour
  reset in epoch ms, null when unknown). The stored weekly history counts only in the modes `manual` and `auto`, as in
  the controller, never in `partition` or `drain`. When `order` is missing, the page says who serves and that it
  cannot say why. A single model's move is explained by its own live cooldown or by `order.fable`; a high weekly or
  Fable meter moves nothing under this rule and is never given as a cause.
- **Whether Fable's own limit counts** is the controller's answer under both rules: `order.fable`, which the server gets
  by asking the real `plan()`. The controller counts a refusal for five minutes, so an idle account's old refusal is not
  given as a reason. The account's other limits are set aside for the question, so it also holds while the account is out.
  It is null when `plan()` gave no answer; without it, only a fresh reading counts.
- **Names.** A family is named as a whole ("Opus") only when all its models are together. When it is divided, each model
  is named by its version ("Opus 5.5"), on the now line, in the lanes and on the account cards.
- **Until when, and why under the fixed split**, comes from current evidence only, with the controller's own limits
  (`thresholds` in the state; by default weekly at 95%, Fable at 99%): the account's status, a live cooldown that
  applies to that model (credential-wide, or on that model), a current weekly reading at its cap, and Fable's own
  limit (above). A stale reading is neutral, as in the planner; a held weekly one (idle account, true until its reset)
  counts. "Both accounts are out" is said only when neither can take any model; otherwise each limit is said as it is
  ("a is out of Fable", "b has used 96% of its week") and where everything goes. This rule moves Fable only as a
  whole, and the line says so when one Fable model waits. The time is when that cause ends (a narrower model cooldown
  never replaces it). When another limit on the whole lane ends later, it is said too ("a is out until 15:00 today and
  out of Fable until Sun 10:05"), under both rules, so no time is named before the lane can return; separate model
  cooldowns give a time only when they agree. With no such time, none is shown. When the hub moved traffic but no
  current reading says why, the line says it moved and does not guess the reason.
- **Old sessions.** When routing is on but the hub has not yet released the sessions bound to the old order (its reason
  says "affinity refresh pending"), a notice says so, with the hub's own words when a hub upgrade holds it back.
- **Off** is said only when the hub confirms it (`applied: "OFF"`). A requested OFF the hub has not confirmed (status
  `UNKNOWN` or `APPLYING` with mode `off`) reads "turning off, but the hub hasn't confirmed it yet", and the lanes show
  the catalogs it still reads back. Any other unconfirmed applied state is "not confirmed".
- **A failed read** (`/api/state` or `/api/accounts` in this refresh) never claims a route: the line names what could
  not be read, and the lanes stay as last read, with their route marks greyed and their label saying when. The read
  clock moves only on a full routing read.
The lanes table has one row per account, showing what each one serves first right now. A group that spilled moves to
the other account's row with a dashed arrow and "spilled from <account>". Under the reset order all models share one
home, the account that goes first when nothing is out, so the usual picture is "Every model" on one row. An account
serving nothing first gets a faint dashed line.

The Resets cell reads `state.resets[account]` under V9's contract (`left`, `kind`, `expiresAt`, `confirmedByEtan`,
`confirmedZero`, `checkedAt`, `lastUsedAt`, `source`):
- A count is shown only when `confirmedByEtan` is true (or `left: null` with `confirmedZero`, which means 0). Anything
  else is "Unknown", never a bare guess.
- After `expiresAt` the count is 0 (computed, not written back).
- The text is "1 Fable reset · until 9 Mar", "2 weekly resets" or "2 resets (kind unknown)" (no kind, as in older
  entries), or "None". The expiry date is in Israel time: the launch offer's 8 Mar 23:59 PT is 9 Mar 09:59 there.
- The quiet line under it is "Watched automatically · checked 2 min ago" from `checkedAt`, or "not checked yet".
- `lastUsedAt` goes in the cell's hover text.

Additive response fields:

- `/api/accounts[].label`: the short account name (domain, or the local part for webmail) also used on Usage limits.
- `/api/accounts[].weekly|fable.held` (and the same accounts behind `/api/recommendation`): a reading older than 5 min
  is `held` (`stale: false`) when no relevant request went through the hub to that account since it (any Claude request
  for the weekly reading, a Fable request for the Fable one) and its reset is still ahead, the same rule as #245's
  `meter(…, proof)`. The hub refreshes a reading only when its account serves a request, so an idle Fable account's
  reading is held, not stale. One bounded count
  (`meterRequestsSQL`) is asked only for old readings; a failed count leaves them stale.
- `/api/recommendation.arrangement.why`: `"stale"` (no current reading), `"inactive"` (not active on the hub), `"room"`
  (not enough weekly and Fable room on both), or null. The Routing page no longer reads it (V10 removed its
  "Suggested" line).
- `/api/state.events[].actor`: who acted, in words: "you, from this page" for a dashboard login, "the controller" for
  an event with no `who` (the fable controller's schedule or the `fable` command), "a proof run" for `proof`, else
  the value as written.
- `/api/sessions.rows[]`: `accountLabels` beside `accounts`, and `name` (`title`, `where`, `t3`, `threadId`, `copy`).
  The stacked bars use `family_fable_tokens`, `opus_tokens`, `sonnet_tokens`, `haiku_tokens` and `other_tokens`.
  The family rules match the hourly chart, including older Claude model IDs. The existing `fable_tokens`
  field retains its original calculation.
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
the first change the log shows. The event log groups events by `op` (one line per operation; `resets-set` has no op and
stands alone): every intent with a matching readback is "Confirmed", none yet within two minutes is "Waiting for the
hub", older is "Not confirmed". The controller's `reset-used` event (V9, `source: "detected"`) appears under Resets as
"A Fable reset was used on <account>; detected from the meters", marked "Detected", with the count it left. "Confirmed
by the hub at" beside the On/Off chip is the time of the operation's last matching readback, and only for the newest
confirmed change that matches the hub's state.

If the hub confirms an explicit `partition` or `off` change but the history append fails, the dashboard and CLI
keep the confirmed state and report the warning in `reason`. The controller's periodic `run` saves the confirmed
state before reporting a failed append as a general controller error. Later passes retry the original readback
after routing, so a broken history file cannot block quota changes. An already confirmed OFF retries its missing
line without failing the pass or changing the hub again.

When present, `skippedEvents` on `/api/state` or `/api/fable-split` counts malformed records skipped among the last
50 nonempty history lines. A value of `null` means the log could not be read, so the number skipped is unknown.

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

About every five minutes a successful usage evaluation stamps `checkedAt`
(about every minute while no account can serve a cooled model).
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

Dashboard v3 span timings (2 Dec, live ClickHouse on the M1, read-only local runner, forced refresh, load average
26–46 from other lanes): `/api/metrics` 48 h / 7 d / 30 d 11–33 ms; `/api/overview` default 0.21–0.24 s, `agents=30d`
0.25–0.31 s, `spend=lastweek` 0.28–0.33 s, `spend=30d` 0.85–0.98 s (2.05–2.10 s before the one-folder shortcut). The
synthetic suite's bounded spend now reads 3.1 M rows (events scanned for folder counts and for the moved sessions),
68% fewer than unbounded.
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
Routing metrics and sessions use 15 seconds (Routing reads them every 30 and 60 seconds), overview uses 20
seconds (Usage, Agents and Spend poll every minute), and vendors and the tools fallback use 25 seconds
(the vendor collector and M4 reader run at minute-scale). This shares work across nearby navigations
and overlapping requests. Each key has one refresh in flight. Between one and two TTLs, the server
can serve the prior response with `X-Tokenlayer-Data-Stale: refreshing`. At two TTLs, or when the
page's refresh button sends `X-Tokenlayer-Refresh: 1`, the request waits for that refresh. Returned
section errors are cached alongside the current readings. If a whole read throws, the last returned
response retains its original source timestamps and is marked `X-Tokenlayer-Data-Stale: refresh-failed`.
Every answer from this cache says how old its copy is, in milliseconds, in `X-Tokenlayer-Data-Age`. The age counts from
the end of the read. It is an age and not a clock time, so a browser whose clock is off still gets it right.
The server waits five seconds before retrying a failed refresh when it has a fallback. Dashboard
routing writes clear the overview cache for every login and window when they persist state.
Routing state, account readback, recommendation and writes stay uncached. A finished Refresh usage
(`POST /api/refresh`, below) drops every login's vendors copy and the `/api/usage` copy.

### When the Routing page reads and draws

- **In view:** state, accounts and metrics every 30 seconds; sessions once a minute, on every second beat. A minute is
  the slowest beat that keeps "the last 3 hours" true, because that card and the page's clock both speak in minutes. It
  is also more than two of the server's 15-second lives for sessions, so each read is a new one. That is 7 requests a
  minute.
- **Hidden tab:** no request and no drawing. An answer still on its way is kept and drawn on coming back. Coming back
  also reads all four once, and the beat starts again from there. A page opened in a background tab still loads once and
  draws when it is first looked at.
- **A part tells its own age** once its last good read is two minutes old (three on the 7-day chart and four on the 30-day
  one, whose copies the server shares for one and two minutes): "Last read at 15:58." under Tokens per hour,
  "in the 3 hours to 15:58, when they were last read" under Top threads, with the day when that is not today. The
  time comes from `X-Tokenlayer-Data-Age`, never from the mark: with one poll every 30 seconds the 48-hour answer is nearly
  always marked `refreshing`, because each poll gets the copy the one before it asked for. Without that header (an older
  server) an unmarked answer counts from its arrival and a marked one does not count as a new read. The header's clock
  still tells only the routing read.
  A failed read, or one that never ends, does not hold these words back.
- **The traffic chart** is drawn when its traffic read lands, and by the routing read only when that changed an account's
  name or a stretch with the split off. A slow or failed read therefore never holds back the other one. The chart ends at
  the time its traffic was read, so hours nobody read are not drawn as hours without use. Keyboard focus and an open
  readout stay on their account and hour; when the account's row goes, the readout closes. The thread and log lists are
  drawn only when their content changed.
- **The chart's right end** says "Now" with the clock only while the traffic read is not late (above). After that it
  shows the read's own time, and the legend ("Last bar: up to 23:59"), the last bar's readout and the chart's label for
  screen readers say up to when too. When the first answer is an older copy without its age, only the server knows when it was
  read: the chart then ends no later than the answer came, names no time, and calls its last bar "not complete".
- **Copy** says "Copied" only when the browser confirmed it. Otherwise the id appears beside the button, selected, until
  the next copy.

## Refresh usage (`POST /api/refresh`)

The Antigravity card's **Refresh usage** button asks agy for its quota now. It is the scheduled
collector's own run (docs/agy-quota.md): `agy usage --json` under the same lock, 30-second deadline,
receipt and atomic file write. It sends no prompt and changes no sign-in. The POST goes through the
same login, `Origin` and CSRF checks as every dashboard write, and its body must be exactly
`{"provider":"antigravity"}`; any other body is a 400. The server lifts Bun's 10-second idle limit to
60 seconds for this request only.

The answer: `provider`, `outcome` (`read`, `failed` or `busy`), `joined`, `requested_at`,
`attempted_at`, `read_at` (the newest good reading), `error` (the collector's fixed code) and, after a
good read, `stored` (whether the reading is in the history already, or comes with the next round).
Overlapping clicks from any tab share one run; the later ones answer with `joined: "click"`. When the
scheduled job holds the lock, the request waits up to 35 seconds for that run and reports its result
as `joined: "scheduled"` without starting agy again; if it is still running then, the outcome is
`busy`. A failure keeps the last good reading, which the card names with its time.

A read of `/api/vendors` or `/api/usage` that started before a refresh finished still answers its own
caller, but it never refills either server copy and no request that arrives after the refresh joins it.

The card then reloads the vendors read, past the browser's HTTP cache. Page reads and that reload
share one order, by when each started: the card's agy reading comes from the newest response that
carried one, whichever answers first, and an absent file in a later response clears it. So a page
read that started before the reload cannot put an older file back or clear the new one, and a reload
that answers after a later page read cannot bring back a file that read found gone.

It says "Refreshed" only when the card took a usable reading (pools and a read time) from this
reload, as recent as the read agy reported; an equal or earlier read time is fine when the card holds
that very file. Otherwise it says why and what the card shows: the reload failed, the dashboard has
no agy reading now, the dashboard answered with an earlier reading, or a later page read had already
updated the card. With no reading on the card it says "No earlier reading is displayed." If the
POST's answer never arrives, the card says it is not known whether agy read; it never sends a second
request on its own. The card keeps focus on the button, the chosen pace, collapsed cards and account
masks across the refresh.

Claude, Codex and Grok Build have no Refresh usage button yet; see the PR for what each source can do.

## Antigravity hand readings

On the M1, open **Models & Usage** in Antigravity settings and record the weekly and five-hour
percentages **left** for both model pools. Set `--at` to the time you read the page, including an offset
or `Z`. Pass a reset flag for any known reset (`--gemini-weekly-resets`, `--gemini-5h-resets`,
`--other-weekly-resets`, or `--other-5h-resets`).

```sh
bin/tokenlayer hand-reading antigravity --at '<reading time with offset>' \
  --gemini-weekly 100 --gemini-5h 100 --other-weekly 50 --other-5h 100
bin/tokenlayer hand-reading antigravity --show
```

A write replaces `~/.config/tokenlayer/hand-readings.json` atomically with a mode-600 file and prints
the stored values. `--show` prints the current file's validated values and exits nonzero when no valid
reading exists. The authenticated `GET /api/vendors` response includes the validated Antigravity
entry as `hand_reading`, even when the M4 snapshot is missing. A current live reading takes precedence.
The card shows the lower remaining percentage among the windows that still apply in each pool, with
the observation time in Israel time. Each window expires at its entered reset time or after its full
length (five hours or seven days), whichever comes first. The card adds the elapsed age after seven days.
Hand readings do not enter quota history or pace calculations. When the JSON usage command has succeeded in
the last 30 minutes (docs/agy-quota.md), the card shows that reading instead and says "read automatically". After that, a hand
reading takes over only if it is newer than every automatic reading and T3 Code has sent no current one; the card then
names why the automatic one is not shown. Otherwise the automatic card stays, with the age of its old readings.
