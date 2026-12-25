// "Spend by folder" as it was before schema/016: every session's folders come from session_events itself. Kept as the
// reference the faster read must equal row for row. Do not speed it up.
import { modelTokenSums } from "../../src/dashboard/model-tokens";

const WEEK = "toDateTime64(toStartOfWeek(now64(3), 1, 'Asia/Jerusalem'), 3, 'Asia/Jerusalem')";
const LAST_WEEK = "toDateTime64(toStartOfWeek(now64(3), 1, 'Asia/Jerusalem') - 7, 3, 'Asia/Jerusalem')";
const WINDOWS = {
  week: { requests: `ts >= ${WEEK} AND ts <= now64(3)`, events: `ts >= ${WEEK} - INTERVAL 2 DAY AND ts <= now64(3)` },
  lastweek: { requests: `ts >= ${LAST_WEEK} AND ts < ${WEEK}`, events: `ts >= ${LAST_WEEK} - INTERVAL 2 DAY AND ts < ${WEEK}` },
  "30d": { requests: "ts >= now64(3) - INTERVAL 30 DAY AND ts <= now64(3)", events: "ts >= now64(3) - INTERVAL 32 DAY AND ts <= now64(3)" },
} as const;

export function spendFullReadSQL(span: keyof typeof WINDOWS): string {
  const w = WINDOWS[span];
  return `WITH req AS (
 SELECT session_id, ts, total_tokens, model FROM tokenlayer.proxy_usage FINAL
 WHERE ${w.requests} AND provider = 'claude'
 ), events AS (
 SELECT session_id, ts, if(project != '', project, '(other)') AS folder, ingested_at, byte_offset, content_hash
 FROM tokenlayer.session_events
 WHERE ${w.events} AND session_id != '' AND (cwd != '' OR project != '')
 AND session_id IN (SELECT session_id FROM req WHERE session_id != '')
 ), sessions AS (
 SELECT session_id, uniqExact(folder) AS folders, any(folder) AS only FROM events GROUP BY session_id
 ), moves AS (
 SELECT session_id, ts AS at, argMax(folder, tuple(ingested_at, byte_offset, content_hash)) AS folder
 FROM events WHERE session_id IN (SELECT session_id FROM sessions WHERE folders > 1)
 GROUP BY session_id, ts ORDER BY session_id, at
 ), earliest AS (
 SELECT session_id, argMin(folder, at) AS folder FROM moves GROUP BY session_id
 ) SELECT multiIf(r.session_id = '', '(no session id)', s.folders = 1, s.only, m.folder != '', m.folder,
 e.folder != '', e.folder, '(no folder recorded)') AS project,
 count() AS requests, sum(r.total_tokens) AS tokens,
 sumIf(r.total_tokens, startsWith(r.model, 'claude-fable-')) AS fable_tokens,
 ${modelTokenSums("r.model", "r.total_tokens")},
 toUnixTimestamp64Milli(max(r.ts)) AS newest
 FROM req r
 LEFT JOIN sessions s ON r.session_id = s.session_id
 ASOF LEFT JOIN (SELECT * FROM moves ORDER BY session_id, at) m ON r.session_id = m.session_id AND r.ts >= m.at
 LEFT JOIN earliest e ON r.session_id = e.session_id
 GROUP BY project ORDER BY tokens DESC
 SETTINGS max_execution_time=5`;
}
