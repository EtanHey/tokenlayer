import { recoveryMeter, type RecoveryMeter } from "../usage/claude-meter";
import type { RecoveryCheck } from "../fable/core";
import { USAGE_FRESH_MS } from "../fable/usage-check";
import { quotaFacts } from "./quota";
import type { Credential } from "./types";

const WEEK = 7 * 86400000;
const prefix = "anthropic-ratelimit-unified-";
type Account = Credential & {
  quota_blocked?: boolean;
  last_weekly?: { u: number; reset: number; status: string; observed_at: string };
};

const HEADER_FRESH_MS = 300_000;
const WEEKLY_RESET_TOLERANCE_MS = 60_000;

// Only edit the rank's private copy. A general refusal can cover either shared window.
function reconcileRefusals(fields: Record<string, string>, refusedAt: number, now: number,
  reading: RecoveryCheck, recovery: RecoveryMeter | null) {
  const later = (t: number) => t > refusedAt && t >= now - USAGE_FRESH_MS && t <= now;
  const usage = recovery?.source === "usage" ? recovery : undefined;
  const weekOpen = usage && later(usage.observedAt) && (usage.reset === null || usage.reset > now) && usage.utilization < 1;
  const answered = reading.answeredAt ?? usage?.observedAt;
  const fiveOpen = answered && later(answered) && reading.five !== null && (reading.five || reading.session) &&
    [reading.five, reading.session].every(m => !m || (Number.isFinite(m.reset) && m.reset > now &&
      Number.isFinite(m.utilization) && m.utilization >= 0 && m.utilization < 1));
  function clearUndated(key: string) {
    if (!fields[key + "reset"] && fields[key + "status"] === "rejected") {
      delete fields[key + "status"];
      delete fields[key + "utilization"];
    }
  }
  // An idle answer already combines both session shapes. Never mix it with saved meters.
  const idle = reading.idle;
  if (idle) {
    if (later(idle.at) && idle.five >= 0 && idle.five < 1 && idle.weekly >= 0 && idle.weekly < 1) {
      for (const key of [prefix, prefix + "5h-", prefix + "7d-"]) clearUndated(key);
    }
    return;
  }
  if (fiveOpen) clearUndated(prefix + "5h-");
  if (weekOpen && fiveOpen && answered === usage.observedAt) clearUndated(prefix);
  if (weekOpen) clearUndated(prefix + "7d-");
}

/** A past reset projects the next window, but its usage and rejection expire. */
export function weeklyRank(c: Account, reading: RecoveryCheck | undefined, now: number, limit = 0.95, retainRejection = true) {
  const fields = Object.fromEntries(Object.entries(c.quota?.signals ?? {})
    .map(([k, v]) => [k.toLowerCase(), v.trim().toLowerCase()]));
  const week = prefix + "7d-";
  const hubReset = Number(fields[week + "reset"]) * 1000;
  const history = Object.keys(fields).some(k => k.startsWith(week)) ? undefined : c.last_weekly;
  const at = Date.parse(history?.observed_at ?? c.quota?.observed_at ?? "");
  const fresh = at >= now - HEADER_FRESH_MS && at <= now + 60000;
  const recovery = recoveryMeter(reading?.meters?.weekly, now);
  if (reading) reconcileRefusals(fields, Date.parse(c.quota?.observed_at ?? ""), now, reading, recovery);
  const headerReset = Number.isFinite(hubReset) && hubReset > 0 ? hubReset : history?.reset;
  const missing = !fields[week + "utilization"] && !history;
  const useMeter = recovery && (!Number.isFinite(at) || recovery.observedAt > at || (missing && !headerReset));
  const reset = useMeter ? recovery.reset : headerReset ?? recovery?.reset;
  const projected = reset && Number.isFinite(reset) && reset > 0
    ? reset + Math.max(0, Math.floor((now - reset) / WEEK) + 1) * WEEK : Infinity;
  const sameWeek = recovery?.reset != null && headerReset != null &&
    Math.abs(recovery.reset - headerReset) <= WEEKLY_RESET_TOLERANCE_MS;
  const used = recovery && (useMeter || (missing && sameWeek))
    ? recovery.utilization : history?.u ?? Number(fields[week + "utilization"]);
  const status = history?.status ?? fields[week + "status"];
  const current = reset ? reset > now : fresh || !Number.isFinite(at);
  const rejected = !(headerReset && headerReset <= now) && status &&
    !["allowed", "allowed_warning", "unknown"].includes(status) &&
    (fresh || !Number.isFinite(at) || (retainRejection && !useMeter && headerReset && status === "rejected"));
  // A Fable-only cooldown must not sideline Opus or Sonnet.
  const credential = { ...c, quota: { signals: fields }, cooldowns: c.cooldowns?.filter(cd => cd.scope !== "model") };
  const facts = quotaFacts(credential, now, true, false); // Weekly evidence was reconciled above.
  // A past 429 can outlive its retry window. Only live retry evidence blocks.
  const blocked = c.quota_blocked || rejected ||
    (c.status && !["active", "unknown", "pending", "refreshing"].includes(c.status)) ||
    facts.block !== 0 || (current && used >= 1);
  return { rank: blocked ? 2 : current && used > limit ? 1 : 0,
    reset: projected, five: facts.reset5hMs ?? Infinity };
}

type Rank = ReturnType<typeof weeklyRank>;
export const compareWeekly = (x: Rank, y: Rank) =>
  x.rank - y.rank || x.reset - y.reset || x.five - y.five || 0;
