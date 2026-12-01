import { modelTokenSums } from "./model-tokens";
import { israelClock } from "./israel-time";
type Meter = { utilization: number | null; stale: boolean; reset: unknown; status?: string };
type Account = { email?: string; status?: string; weekly: Meter; fable: Meter;
  resets?: { left: number | null } };
function resetAt(reset: unknown) {
  const text = String(reset ?? "");
  return /^\d+(\.\d+)?$/.test(text) ? Number(text) * 1000 : reset == null ? NaN : Date.parse(text);
}
export function weeklyCapped(weekly: Meter, exhaustedAt = .95) {
  return String(weekly.status).toLowerCase() === "rejected" ||
    (weekly.utilization !== null && weekly.utilization >= exhaustedAt);
}
/** A capped weekly reading stays true until its reset, even after it goes stale (a capped account
 * serves no traffic, so nothing refreshes it). Returns the reset time, or null. */
export function cappedUntil(weekly: Meter, exhaustedAt = .95, now = Date.now()) {
  const at = resetAt(weekly.reset);
  return weeklyCapped(weekly, exhaustedAt) && at > now ? at : null;
}
export function arrangement(accounts: Account[], now = Date.now()) {
  const usable = accounts.filter(c => c.status === "active" && !c.weekly.stale && !c.fable.stale &&
    c.weekly.utilization !== null && c.fable.utilization !== null &&
    c.weekly.utilization < .95 && c.fable.utilization < .99);
  const score = (c: Account) =>
    (1 - c.fable.utilization!) * (1 - c.weekly.utilization!) + (c.resets?.left ?? 0) * .1 +
    Math.max(0, Date.parse(String(c.weekly.reset)) - now) / 3600000 / 10000;
  const ranked = [...usable].sort((a,b) => score(b) - score(a));
  const keepOff = usable.length < 2;
  const next = accounts.find(c => !usable.includes(c));
  const account = keepOff ? next?.email ?? ranked[0]?.email ?? null : ranked[0]?.email ?? null;
  const reset = next?.weekly.reset;
  const when = reset ? new Date(/^\d+$/.test(String(reset)) ? Number(reset) * 1000 : String(reset)) : null;
  const time = when && Number.isFinite(when.getTime()) ? israelClock(when) : "its weekly reset";
  // A capped account's stale reading still proves when it comes back: wait for that reset.
  const stale = next && cappedUntil(next.weekly, undefined, now) === null &&
    (next.status !== "active" || next.weekly.stale || next.fable.stale ||
    next.weekly.utilization === null || next.fable.utilization === null);
  // `why` is what the page words from: "stale" (no current reading), "inactive" (not active on the hub), "room".
  if (stale) return { keepOff: true, account, why: next.status !== "active" ? "inactive" as const : "stale" as const,
    reason: `Keep OFF: ${account} data stale; recheck Usage.` };
  return { keepOff, account, why: keepOff ? "room" as const : null, reason: keepOff
    ? `Keep OFF until ${account ?? "the other account"} resets ${time}, ` +
      `then Fable → ${account ?? "recheck Usage"}. ` +
      "Both accounts need usable weekly and Fable room before splitting."
    : `Fable → ${account}. Best combined Fable and weekly room, considering resets left and weekly reset time.` };
}
export function outsideDelta(before: number | null, after: number | null, requests: number) {
  return requests === 0 && before !== null && after !== null && after > before ? (after - before) * 100 : null;
}
export function sessionsSQL(hours: number) {
  if (hours !== 3 && hours !== 24) throw Error("Invalid window");
  return `WITH u AS (
 SELECT session_id, count() AS requests, sum(total_tokens) AS tokens,
 sum(output_tokens) AS output_tokens,
 sumIf(total_tokens, model LIKE 'claude-fable%') AS fable_tokens,
 ${modelTokenSums("model", "total_tokens")},
 groupUniqArray(credential) AS credentials, min(ts) AS first_at, max(ts) AS last_at
 FROM tokenlayer.proxy_usage FINAL
 WHERE ts > now() - INTERVAL ${hours} HOUR AND provider = 'claude'
 GROUP BY session_id ORDER BY tokens DESC LIMIT 10
 ), s AS (
 SELECT session_id, any(machine) AS machine, any(harness) AS harness,
 anyIf(project, project != '') AS project, anyIf(cwd, cwd != '') AS cwd
 FROM tokenlayer.session_events
 WHERE ts > now() - INTERVAL 1 DAY AND session_id IN (SELECT session_id FROM u)
 GROUP BY session_id
 ) SELECT u.*, s.machine, s.harness, s.project, s.cwd,
 if(tokens = 0, 0, round(100 * fable_tokens / tokens, 1)) AS fable_pct
 FROM u LEFT JOIN s USING (session_id) ORDER BY tokens DESC
 SETTINGS max_execution_time=10, max_result_rows=10`;
}
