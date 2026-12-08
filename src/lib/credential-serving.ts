import type { Observation } from "../fable/core";
import { quotaError } from "../fable/recovery";

/** Public credential observations omit LastError; classify only their safe status/cooldown fields. */
export function authBlocked(c: Observation, now = Date.now()) {
  const message = (c.status_message ?? '').toLowerCase();
  // Terminal auth failures remain blocked even if an unrelated cooldown is present.
  if (/\b401\b|\bunauthorized\b|\binvalid_grant\b/.test(message)) return true;
  if (c.status === 'pending' || c.status === 'refreshing' || quotaError(c)) return false;
  const recovering = (c.cooldowns ?? []).some(x =>
    (Date.parse(x.retry_at ?? '') || 0) > now || (x.remaining_seconds ?? 0) > 0);
  return !!c.unavailable && !recovering;
}
