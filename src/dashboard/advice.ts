import { modelTokenSums } from "./model-tokens";
import { israelClock } from "./israel-time";
import { momentSQL } from "./overview";
import type { Credential } from "../steer/types";
type Meter = { utilization: number | null; stale: boolean; reset: unknown; status?: string };
type Account = Pick<Credential, "status" | "priority" | "cooldowns" | "next_retry_after"> & {
  email?: string; weekly: Meter; fable: Meter; quota_blocked?: boolean;
  resets?: { left: number | null } };
function resetAt(reset: unknown) {
  const text = String(reset ?? "");
  return /^\d+(\.\d+)?$/.test(text) ? Number(text) * 1000 : reset == null ? NaN : Date.parse(text);
}
export function meterCapped(m: Meter) {
  return String(m.status).toLowerCase() === "rejected" ||
    (m.utilization !== null && m.utilization >= 1);
}
/** A capped weekly reading stays true until its reset, even after it goes stale (a capped account
 * serves no traffic, so nothing refreshes it). Returns the reset time, or null. */
export function cappedUntil(weekly: Meter, now = Date.now()) {
  const at = resetAt(weekly.reset);
  return meterCapped(weekly) && at > now ? at : null;
}
export function arrangement(accounts: Account[], now = Date.now()) {
  const cooling = accounts.find(c => c.quota_blocked || resetAt(c.next_retry_after) > now ||
    c.cooldowns?.some(cd => (cd.scope === "credential" || cd.model_key?.startsWith("claude-fable-")) &&
      (resetAt(cd.retry_at) > now || (cd.remaining_seconds ?? 0) > 0)));
  if (cooling) return { keepOff: true, account: cooling.email ?? null, why: "inactive" as const,
    reason: `Wait for the provider cooldown on ${cooling.email ?? "this account"} before splitting.` };
  const usable = accounts.filter(c => c.status === "active" && !c.weekly.stale && !c.fable.stale &&
    c.weekly.utilization !== null && c.fable.utilization !== null &&
    !meterCapped(c.weekly) && !meterCapped(c.fable));
  const score = (c: Account) =>
    (1 - c.fable.utilization!) * (1 - c.weekly.utilization!) + (c.resets?.left ?? 0) * .1 +
    Math.max(0, Date.parse(String(c.weekly.reset)) - now) / 3600000 / 10000;
  const ranked = [...usable].sort((a,b) => (b.priority ?? 0) - (a.priority ?? 0) || score(b) - score(a));
  const keepOff = usable.length < 2;
  const next = accounts.find(c => !usable.includes(c));
  const account = keepOff ? next?.email ?? ranked[0]?.email ?? null : ranked[0]?.email ?? null;
  const reset = next?.weekly.reset;
  const when = reset ? new Date(/^\d+$/.test(String(reset)) ? Number(reset) * 1000 : String(reset)) : null;
  const time = when && Number.isFinite(when.getTime()) ? israelClock(when) : "its weekly reset";
  // A capped account's stale reading still proves when it comes back: wait for that reset.
  const stale = next && cappedUntil(next.weekly, now) === null &&
    (next.status !== "active" || next.weekly.stale || next.fable.stale ||
    next.weekly.utilization === null || next.fable.utilization === null);
  // `why` is what the page words from: "stale" (no current reading), "inactive" (not active on the hub), "room".
  if (stale) return { keepOff: true, account, why: next.status !== "active" ? "inactive" as const : "stale" as const,
    reason: `Keep OFF: ${account} data stale; recheck Usage.` };
  return { keepOff, account, why: keepOff ? "room" as const : null, reason: keepOff
    ? `Keep OFF until ${account ?? "the other account"} resets ${time}, ` +
      `then Fable → ${account ?? "recheck Usage"}. ` +
      "Both accounts need usable weekly and Fable room before splitting."
    : (ranked[0]?.priority ?? 0) > (ranked[1]?.priority ?? 0)
      ? `Fable → ${account}. The hub still gives this account first priority.`
      : `Fable → ${account}. Best combined Fable and weekly room, considering resets left and weekly reset time.` };
}
export function outsideDelta(before: number | null, after: number | null, requests: number) {
  return requests === 0 && before !== null && after !== null && after > before ? (after - before) * 100 : null;
}
export function sessionsSQL(hours: number, at?: number) {
  const now = momentSQL(at); // the asker's clock, or the store's own
  if (hours !== 3 && hours !== 24) throw Error("Invalid window");
  return `WITH u AS (
 SELECT session_id, count() AS requests, sum(total_tokens) AS tokens,
 sum(output_tokens) AS output_tokens,
 sumIf(total_tokens, model LIKE 'claude-fable%') AS fable_tokens,
 ${modelTokenSums("model", "total_tokens")},
 groupUniqArray(credential) AS credentials, min(ts) AS first_at, max(ts) AS last_at
 FROM tokenlayer.proxy_usage FINAL
 WHERE ts > ${now} - INTERVAL ${hours} HOUR AND ts <= ${now} AND provider = 'claude'
 GROUP BY session_id ORDER BY tokens DESC LIMIT 10
 ), s AS (
 WITH (ts, e.machine, e.harness, e.project, e.cwd) AS event_order
 SELECT session_id, argMax(e.machine, event_order) AS machine, argMax(e.harness, event_order) AS harness,
 argMaxIf(e.project, event_order, e.project != '') AS project, argMaxIf(e.cwd, event_order, e.cwd != '') AS cwd
 FROM tokenlayer.session_events AS e
 WHERE ts > ${now} - INTERVAL 1 DAY AND ts <= ${now} AND session_id IN (SELECT session_id FROM u)
 GROUP BY session_id
 ) SELECT u.*, s.machine, s.harness, s.project, s.cwd,
 if(tokens = 0, 0, round(100 * fable_tokens / tokens, 1)) AS fable_pct
 FROM u LEFT JOIN s USING (session_id) ORDER BY tokens DESC
 SETTINGS max_execution_time=10, max_result_rows=10`;
}
