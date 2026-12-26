import { sha256Hex } from "../lib/hash";
import type { Observation, RecoveryCheck } from "./core";

// The usage writer runs these two functions on the hub from their own text (src/usage/recovery-transfer.ts), so they may
// call only each other and sha256Hex.
/** One reading, exactly: when it was taken and every header in it. */
export function quotaKey(q: Observation["quota"]) {
  return sha256Hex(JSON.stringify([q?.observed_at,
    Object.entries(q?.signals ?? {}).map(([k, v]) => [k.toLowerCase(), v]).sort(),
  ]));
}
/**
 * One account as it stands after the controller's own work: the hub's entry without the readings a clear superseded, and the
 * controller's last reading of each window. A local cache clear cannot certify allowance, so what it leaves is UNKNOWN.
 * Nothing is dropped or called unused for another account index, or while the hub still holds the account for quota.
 */
export function currentReadings(r: RecoveryCheck | undefined, c: Observation, now: number) {
  const own = r?.index === c.auth_index ? r : undefined;
  const held = c.cooldowns?.some(x => x.reason === "quota" &&
    (Date.parse(x.retry_at ?? "") > now || (x.remaining_seconds ?? 0) > 0));
  const old = held ? undefined : own?.superseded;
  const models = Object.entries(c.model_quotas ?? {});
  const gone = [c.quota, ...models.map(([, q]) => q)].filter(q => q && old?.includes(quotaKey(q)));
  const meter = (window: "weekly" | "fable") => {
    // 0% used and no reset time: the week begins with the next request, so there is no date to give.
    if (!held && own?.idle?.unused?.includes(window))
      return { utilization: 0, reset: null, observedAt: own.idle.at, source: "usage" as const };
    // The controller's copy of a dropped header is that header, not a newer reading.
    const m = own?.meters?.[window];
    return m?.source === "hub" && gone.some(q => Date.parse(q!.observed_at ?? "") === m.observedAt) ? undefined : m;
  };
  const account: Observation = old ? { ...c, quota: gone.includes(c.quota) ? undefined : c.quota, last_weekly: undefined,
    model_quotas: Object.fromEntries(models.filter(([, q]) => !gone.includes(q))) } : c;
  return { account, weekly: meter("weekly"), fable: meter("fable") };
}
