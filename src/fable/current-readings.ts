import { sha256Hex } from "../lib/hash";
import { fableRefusal, fableStatus, quotaFacts, weekRefused, windowMeasurement } from "../steer/quota";
import { sameWeek } from "../steer/weekly-order";
import { recoveryMeter } from "../usage/claude-meter";
import type { Observation, RecoveryCheck } from "./core";

// The usage writer runs these functions on the hub from their own text (src/usage/recovery-transfer.ts), so they may
// call only each other, sha256Hex, the shared meter and header readers.
/** A reset-only header can name any deadline from the measured week through the next reset.
 * Keep the measurement's clock, except while the newer header still holds that same week open. */
export function pairedWeeklyReset(saved: number | null, header: number, now: number) {
  if (saved === null) return null;
  if (sameWeek(saved, header)) return saved <= now && header > now ? header : saved;
  const week = 7 * 86400000;
  const steps = Math.round((header - saved) / week);
  const deadline = saved + steps * week;
  return steps > 0 && deadline - week <= now && sameWeek(deadline, header) ? saved : null;
}

/** One reading, exactly: when it was taken and every header in it. */
export function quotaKey(q: Observation["quota"]) {
  return sha256Hex(JSON.stringify([q?.observed_at,
    Object.entries(q?.signals ?? {}).map(([k, v]) => [k.toLowerCase(), v]).sort(),
  ]));
}
/**
 * One account as it stands after the controller's own work. `account`: the hub's entry without the readings a clear
 * superseded, for the planner. `shown`: the same for the page and the usage file, with the newest word on Fable as the Fable
 * reading. `weekly`, `fable`: the controller's last reading of each window.
 * The rule: the page and the file never show more room than the planner would use now (weekly-order.ts, `fableRefusal`).
 * A local cache clear cannot certify allowance, so what it leaves is UNKNOWN. While the hub holds the account for quota,
 * nothing is superseded.
 */
export function currentReadings(r: RecoveryCheck | undefined, c: Observation, now: number) {
  const FABLE = "claude-fable-5-2", isFable = (m = "") => m.startsWith("claude-fable-");
  const own = r?.index === c.auth_index ? r : undefined;
  const waits = (c.cooldowns ?? []).filter(x => {
    const ms = Date.parse(x.retry_at ?? "");
    return Number.isFinite(ms) ? ms > now : (x.remaining_seconds ?? 0) > 0;
  });
  // The flag alone is a hold too: the hub need not date it.
  const held = c.quota_blocked || waits.some(x => x.reason === "quota");
  const old = held ? undefined : own?.superseded;
  const models = Object.entries(c.model_quotas ?? {});
  const gone = [c.quota, ...models.map(([, q]) => q)].filter(q => q && old?.includes(quotaKey(q)));
  const account: Observation = old ? { ...c, quota: gone.includes(c.quota) ? undefined : c.quota, last_weekly: undefined,
    model_quotas: Object.fromEntries(models.filter(([, q]) => !gone.includes(q))) } : c;
  const time = (q: Observation["quota"]) => Date.parse(q?.observed_at ?? "") || 0;
  const refusal = fableRefusal(account, now);
  const prefix = "anthropic-ratelimit-unified-";
  // Select the amount independently of the status, including an older amount from this same window.
  const candidates = [account.quota, ...Object.entries(account.model_quotas ?? {}).filter(([m]) => isFable(m)).map(([, q]) => q)]
    .sort((a, b) => time(b) - time(a));
  const fable = refusal ? candidates.find(q => windowMeasurement(q, true, now)) ?? refusal.q
    : candidates.find(q => fableStatus(q, now).status === "rejected" ||
      Object.keys(q?.signals ?? {}).some(k => /7d_oi-utilization$/i.test(k)));
  type Window = "weekly" | "fable";
  const measured: Partial<Record<Window, ReturnType<typeof windowMeasurement>>> = {};
  const shown = { ...account, measured, model_quotas: { ...account.model_quotas } };
  if (fable) shown.model_quotas[FABLE] = fable;
  // Without a usable reading, these windows must not fall back to stored history.
  const withheld: Partial<Record<Window, "blocked" | "unknown">> = {};
  const meter = (window: Window) => {
    const scoped = window === "fable", saved = own?.meters?.[window];
    let m = saved?.source === "hub" && !held && (saved.supersededAt || gone.some(q => time(q) === saved.observedAt))
      ? undefined : saved;
    // Only what holds this window: a hold on Fable alone says nothing of the week.
    const waiting = waits.filter(x => x.scope !== "model" || scoped && isFable(x.model_key));
    const blocked = c.quota_blocked || waiting.some(x => x.reason === "quota");
    const q = scoped ? fable : account.quota;
    const rejected = scoped ? refusal : weekRefused(q, now);
    const other = recoveryMeter(m, now);
    const live = rejected && (scoped || blocked || now - time(q) <= 300_000 || !other || other.observedAt <= time(q));
    if (live) {
      withheld[window] = "blocked";
      const key = prefix + (scoped ? "7d_oi-" : "7d-");
      const header = windowMeasurement(q, scoped, now);
      const value = other?.reset && other.reset > now && (!header || other.observedAt > header.observedAt) ? other : header;
      // Keep the actual sample for both histories. Only the displayed window is exhausted.
      const signals = Object.fromEntries(Object.entries(q?.signals ?? {}).map(([k,v]) => [k.toLowerCase(), v]));
      signals[key + "status"] = "rejected";
      delete signals[key + "utilization"];
      delete signals[key + "reset"];
      if (value) {
        measured[window] = { utilization: value.utilization, observedAt: value.observedAt, reset: value.reset };
        signals[key + "utilization"] = "1";
      }
      const end = rejected.resetMs ?? value?.reset;
      if (end) signals[key + "reset"] = String(end / 1000);
      const display = { observed_at: value ? new Date(value.observedAt).toISOString() : q?.observed_at, signals };
      if (scoped) shown.model_quotas[FABLE] = display;
      else shown.quota = display;
      return;
    }
    // Aging out of the plan does not make room measured before a refusal usable again.
    // Withhold history even if an idle reading below returns before the saved meter check.
    const olderRefusal = scoped && fableStatus(q, now).status === "rejected";
    if (blocked || rejected || olderRefusal) withheld[window] = "blocked";
    if (!scoped && m && other && other.observedAt <= time(q)) {
      // Read the reported deadline even if it has passed. Only the past keeps the older point.
      const { reset7dMs, util7d } = quotaFacts(account, 0, false);
      if (util7d === null && reset7dMs) {
        const reset = pairedWeeklyReset(other.reset, reset7dMs, now);
        if (reset === null || reset !== other.reset) {
          measured.weekly = { utilization: other.utilization, observedAt: other.observedAt, reset: other.reset };
          if (reset === null) return;
          m = { ...m, reset };
        }
      }
    }
    // An unused window is free only when a request could start it now.
    const idle = own?.idle;
    if (idle?.unused?.includes(window) && idle.five < 1 && idle.weekly < 1 && !blocked &&
        /^(active|unknown|pending|refreshing)?$/.test(c.status ?? "") && !quotaFacts({ ...account, cooldowns: waiting }, now).block)
      return { utilization: 0, reset: null, observedAt: idle.at, source: "usage" as const };
    if (!withheld[window] && (own?.superseded?.length || idle?.unused?.includes(window))) withheld[window] = "unknown";
    const unexplained = blocked && (!c.quota || waiting.some(x => x.scope === "model") || olderRefusal);
    return m && m.utilization < 1 && (unexplained || olderRefusal && m.observedAt <= time(q)) ? undefined : m;
  };
  return { account, shown, weekly: meter("weekly"), fable: meter("fable"), withheld };
}
