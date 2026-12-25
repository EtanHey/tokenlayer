-- Which folders each session worked in, per UTC day, for the dashboard's "spend by folder" (src/dashboard/overview.ts).
-- Most sessions stay in one folder, and finding that out from session_events reads millions of rows on every page load.
-- The view sees every insert and never a replacement, so a session can have more folders here than in session_events,
-- never fewer. One folder here is that session's only folder. A session with more is still read from session_events.
-- first_ts and last_ts are a minimum and a maximum, so replays, retries and a second fill change nothing.
--
-- An error in this view would stop both shippers, so it only copies, compares and takes a minimum and a maximum, there
-- is no partition key that a batch could spread over too widely, and the part limits are far above session_events' own.
--
-- Expiry: the longest read looks back 32 days (30 plus spendContextLookbackDays), which can start inside a UTC day and
-- ends in the server's time zone, so a day is needed for up to 34 days. It must not expire with session_events (30 days):
-- a folder missing here could make a session that moved look as if it never did. The row with an empty session_id
-- says which view the fill of src/lib/session-folders.ts completed for, so it never expires.
--
-- Rows from before the view: `bun run schema:folders` (also part of schema:apply). Until that is done the page reads
-- session_events in full, as before. To switch this off, drop the view: the page returns to the full read by itself.
CREATE TABLE IF NOT EXISTS tokenlayer.session_folder_days
(
    day        Date                                             CODEC(Delta, ZSTD(3)),
    session_id String                                           CODEC(ZSTD(3)),
    folder     LowCardinality(String),
    first_ts   SimpleAggregateFunction(min, DateTime64(3, 'UTC')) CODEC(Delta, ZSTD(3)),
    last_ts    SimpleAggregateFunction(max, DateTime64(3, 'UTC')) CODEC(Delta, ZSTD(3))
)
ENGINE = AggregatingMergeTree
ORDER BY (day, session_id, folder)
TTL day + INTERVAL 35 DAY DELETE WHERE session_id != ''
SETTINGS parts_to_delay_insert = 100000, parts_to_throw_insert = 100000;

CREATE MATERIALIZED VIEW IF NOT EXISTS tokenlayer.mv_session_folder_days
TO tokenlayer.session_folder_days AS
SELECT toDate(ts) AS day, session_id, if(project != '', project, '(other)') AS folder, min(ts) AS first_ts, max(ts) AS last_ts
FROM tokenlayer.session_events
WHERE session_id != '' AND (cwd != '' OR project != '')
GROUP BY day, session_id, folder;
