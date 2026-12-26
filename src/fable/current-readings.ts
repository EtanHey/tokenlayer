import { sha256Hex } from "../lib/hash";
import { fableStatus, quotaFacts } from "../steer/quota";
import type { Observation, RecoveryCheck } from "./core";

// The usage writer runs these two functions on the hub from their own text (src/usage/recovery-transfer.ts), so they may
// call only each other, sha256Hex and the planner's two readers of a header.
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
 * The rule: the page and the file never show more room than the planner would use now (weekly-order.ts, `fableRefused`).
 * A local cache clear cannot certify allowance, so what it leaves is UNKNOWN. While the hub holds the account for quota,
 * nothing is superseded.
 */
export function currentReadings(r: RecoveryCheck | undefined, c: Observation, now: number) {
  const FABLE = "claude-fable-5-2", isFable = (m = "") => m.startsWith("claude-fable-");
  const own = r?.index === c.auth_index ? r : undefined;
  const waits = (c.cooldowns ?? []).filter(x => Date.parse(x.retry_at ?? "") > now || (x.remaining_seconds ?? 0) > 0);
  // The flag alone is a hold too: the hub need not date it.
  const held = c.quota_blocked || waits.some(x => x.reason === "quota");
  const old = held ? undefined : own?.superseded;
  const models = Object.entries(c.model_quotas ?? {});
  const gone = [c.quota, ...models.map(([, q]) => q)].filter(q => q && old?.includes(quotaKey(q)));
  const account: Observation = old ? { ...c, quota: gone.includes(c.quota) ? undefined : c.quota, last_weekly: undefined,
    model_quotas: Object.fromEntries(models.filter(([, q]) => !gone.includes(q))) } : c;
  const time = (q: Observation["quota"]) => Date.parse(q?.observed_at ?? "") || 0;
  // Fable's limit is in a Fable answer, and sometimes in the account's own header. The newest that has it counts; of two
  // from the same moment the account's own, as in `fableRefused`.
  const fable = [c.quota, ...models.filter(([m]) => isFable(m)).map(([, q]) => q)].filter(q => !gone.includes(q) &&
    (fableStatus(q, now) === "rejected" || Object.keys(q?.signals ?? {}).some(k => /7d_oi-utilization$/i.test(k))))
    .sort((a, b) => time(b) - time(a))[0];
  const shown = fable ? { ...account, model_quotas: { ...account.model_quotas, [FABLE]: fable } } : account;
  // Without a usable reading, these windows must not fall back to stored history.
  const withheld: string[] = [];
  const meter = (window: "weekly" | "fable") => {
    const scoped = window === "fable", m = own?.meters?.[window];
    // Only what holds this window: a hold on Fable alone says nothing of the week.
    const waiting = waits.filter(x => x.scope !== "model" || scoped && isFable(x.model_key));
    const blocked = c.quota_blocked || waiting.some(x => x.reason === "quota");
    // 0% used and no reset time: the window begins with the next request, so there is no date to give. Free only if that
    // request can go through now: neither the hub nor the same usage read says the week or the five hours are used up.
    const idle = own?.idle;
    if (idle?.unused?.includes(window) && idle.five < 1 && idle.weekly < 1 && !blocked &&
        /^(active|unknown|pending|refreshing)?$/.test(c.status ?? "") && !quotaFacts({ ...account, cooldowns: waiting }, now).block)
      return { utilization: 0, reset: null, observedAt: idle.at, source: "usage" as const };
    const fableRefused = scoped && fableStatus(fable, now) === "rejected";
    if (own?.superseded?.length || blocked || idle?.unused?.includes(window) || fableRefused || m?.supersededAt)
      withheld.push(window);
    // The controller's copy of a superseded header is that header, not a newer reading. Older state has no mark on the
    // copy, so there it goes only while the hub still lists its header.
    if (!m || m.source === "hub" && !held && (m.supersededAt || gone.some(q => time(q) === m.observedAt))) return;
    // Room in a usage read does not end a hold, nor a refusal the planner still goes by.
    const q = scoped ? fable : account.quota;
    const refused = (blocked || now - time(q) <= 300_000) &&
      (scoped ? fableRefused : quotaFacts({ id: c.id, quota: q }, now).block === 5); // 5: the week is used up.
    const unexplained = blocked && (!c.quota || waiting.some(x => x.scope === "model"));
    return m.utilization < 1 && (refused || unexplained) ? undefined : m;
  };
  return { account, shown, weekly: meter("weekly"), fable: meter("fable"), withheld };
}
