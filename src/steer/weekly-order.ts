import { recoveryMeter } from "../usage/claude-meter";
import { quotaFacts } from "./quota";
import type { Credential } from "./types";

const WEEK = 7 * 86400000;
const prefix = "anthropic-ratelimit-unified-";
type Account = Credential & {
  quota_blocked?: boolean;
  last_weekly?: { u: number; reset: number; status: string; observed_at: string };
};

/** A past reset projects the next window, but its usage and rejection expire. */
export function weeklyRank(c: Account, meter: unknown, now: number, limit = 0.95, retainRejection = true) {
  const fields = Object.fromEntries(Object.entries(c.quota?.signals ?? {})
    .map(([k, v]) => [k.toLowerCase(), v.trim().toLowerCase()]));
  const week = prefix + "7d-";
  const hubReset = Number(fields[week + "reset"]) * 1000;
  const history = Object.keys(fields).some(k => k.startsWith(week)) ? undefined : c.last_weekly;
  const at = Date.parse(history?.observed_at ?? c.quota?.observed_at ?? "");
  const fresh = at >= now - 300000 && at <= now + 60000;
  const recovery = recoveryMeter(meter, now);
  const useMeter = recovery && (!Number.isFinite(at) || recovery.observedAt > at ||
    (!fields[week + "utilization"] && !history));
  const headerReset = Number.isFinite(hubReset) && hubReset > 0 ? hubReset : history?.reset;
  const reset = useMeter ? recovery.reset : headerReset ?? recovery?.reset;
  const projected = reset && Number.isFinite(reset) && reset > 0
    ? reset + Math.max(0, Math.floor((now - reset) / WEEK) + 1) * WEEK : Infinity;
  const used = useMeter ? recovery.utilization : history?.u ?? Number(fields[week + "utilization"]);
  const status = history?.status ?? fields[week + "status"];
  const current = reset ? reset > now : fresh || !Number.isFinite(at);
  const rejected = !(headerReset && headerReset <= now) && status &&
    !["allowed", "allowed_warning", "unknown"].includes(status) &&
    (fresh || !Number.isFinite(at) || (retainRejection && !useMeter && headerReset && status === "rejected"));
  // A Fable-only cooldown must not sideline Opus or Sonnet.
  const credential = { ...c, cooldowns: c.cooldowns?.filter(cd => cd.scope !== "model") };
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
