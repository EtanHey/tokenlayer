import { compareWeekly, weeklyRank } from "../steer/weekly-order";
import { fableStatus } from "../steer/quota";
import { resetLeft, type ResetEntry, type ResetMeters, type ResetUsedEvent } from "./reset-ledger";
import type { Credential } from "../steer/types";
import { createHash } from "node:crypto";
export const quotaKey = (q: Observation["quota"]) =>
  createHash("sha256").update(JSON.stringify([q?.observed_at,
    Object.entries(q?.signals ?? {}).map(([k, v]) => [k.toLowerCase(), v]).sort(),
  ])).digest("hex");
export type RecoveryCheck = {
  index: string;
  checkedAt: number;
  urgent?: boolean; // Legacy diagnostic from the former variable cadence.
  failures?: number; // Usage reads failed in a row. Absent on state saved before it was counted.
  meters?: ResetMeters;
  // Dated pair retained only for reset detection across an idle week. Never a live usage reading.
  beforeIdleWeek?: ResetMeters;
  // The last stored five_hour window. Absent if missing, null or idle (0% with no reset in an idle reading).
  // A present but unreadable window is stored as null.
  // Kept out of `meters`, which detect and record resets.
  five?: { utilization: number; reset: number } | null;
  // The fullest session limit in the list. servedNow checks both this and five.
  // For an idle reading, idle.five already includes the fuller of the two.
  session?: { utilization: number; reset: number };
  // Set only by a usage read with an idle window in it (0% used, no reset time), which the fields above cannot hold: how full
  // each window was. Used by servedNow and cooldown recovery; it also sets answeredAt for the model check. Idle percentages
  // cannot debit a reset.
  idle?: { at: number; five: number; weekly: number; fable: number };
  // When the provider answered the last finished usage read, idle windows included. Absent when that read failed, and on state
  // saved before this was noted. A read still out, or cut off, leaves it as it was. The model check alone reads it.
  answeredAt?: number;
  result: "checked" | "unknown" | "unchanged" | "stale" | "attempted" | "cleared" | "unconfirmed";
  attempted?: { reset: number; utilization: number; outcome: "attempted" | "cleared" | "unconfirmed" };
  // Both response shapes share the cap. Older state counted only direct attempts.
  directAttempts?: { reset: number; count: number };
  superseded?: string[];
};
export type Observation = Credential & {
  quota_blocked?: boolean;
  email?: string;
  status_message?: string;
  /** The provider refused to renew the sign-in. The old token may still work until it ends. */
  requires_sign_in?: boolean;
  catalog?: string[];
  excluded_models?: string[] | null;
  model_quotas?: Record<string, NonNullable<Credential["quota"]>>;
  /** The hub's last served weekly reading (history), attached only when the hub has none now. */
  last_weekly?: LastWeekly;
};
export type LastWeekly = { u: number; reset: number; status: string; observed_at: string };
export type Fields = {
  excluded_models: string[] | null;
  priority: number | null;
};
export type Baseline = Fields & {
  id: string;
  name: string;
  auth_index: string;
  email: string;
  provenance: string;
  schemaVersion: 2;
  models: string[];
};
export type Intent = {
  mode: "off" | "manual" | "auto" | "drain" | "partition";
  nonFableSpill: boolean;
  fableAccount: string;
  fableSplit: "reset-first" | "fable-on-a";
  strictFableAccount: boolean;
  spillover: boolean | "auto";
  fableReserveOnA: boolean;
  reserveFraction: number;
  reserveMargin: number;
  allowNonFableOnFableAccount: boolean;
};
export type Applied =
  "OFF" | "APPLYING" | "ON" | "ON_WAIT_AT_CAP" | "DEGRADED" | "UNKNOWN";
export type Exception = "WAIT_AT_CAP" | "NO_UPSTREAM" | "RESERVE_CONFLICT";
export type Plan = {
  desired: Record<string, Fields>;
  applied: Applied;
  reason: string;
  exceptions: Record<string, Exception>;
  reserve?: {
    nonFableEstimate: number;
    confidence: "medium" | "conservative";
    triggered: boolean;
  };
  /** Credentials whose weekly level is estimated from history: no hub reading, or only a stale one. */
  weeklyEstimated?: Record<string, "new-window" | "exhausted">;
};
export type State = Intent & {
  schemaVersion: 2;
  requested: Intent;
  applied: Applied;
  reason: string;
  baseline: Record<string, Baseline>;
  thresholds: { fableCapAt: number; weeklyExhaustedAt: number };
  ops: Record<string, string>;
  recovery?: Record<string, RecoveryCheck>;
  resets?: Record<string, ResetEntry>;
  pendingResetEvent?: ResetUsedEvent;
  /** `heldBack`: the last try was refused because of a hub upgrade, in the guard's own words. */
  reload?: { from: string; to: string; retryAt: number; failures: number; heldBack?: string };
  lastReloadAt?: number;
  lastReloadAttemptAt?: number;
  drainTop?: string;
  /** Set after appending a partition readback, cleared when an OFF restore starts. */
  partitionReadbackLogged?: boolean;
  pendingReadbacks?: {
    op: string; stage: "partition" | "off"; status: "readback"; at: string;
    observed?: boolean; who?: "dashboard";
  }[];
  policy?: Pick<Plan, "desired" | "exceptions" | "reserve">;
  pending?: { op: string; plan: Plan };
};
export function intent(s: Intent): Intent {
  const {
    mode,
    nonFableSpill,
    fableAccount,
    fableSplit = "reset-first",
    strictFableAccount,
    spillover,
    fableReserveOnA,
    reserveFraction,
    reserveMargin,
    allowNonFableOnFableAccount,
  } = s;
  return {
    mode,
    nonFableSpill,
    fableAccount,
    fableSplit,
    strictFableAccount,
    spillover,
    fableReserveOnA,
    reserveFraction,
    reserveMargin,
    allowNonFableOnFableAccount,
  };
}
export const defaults = (): State => {
  const requested: Intent = {
    mode: "partition",
    nonFableSpill: true,
    fableAccount: "",
    fableSplit: "reset-first",
    strictFableAccount: false,
    spillover: "auto",
    fableReserveOnA: true,
    reserveFraction: 0.5,
    reserveMargin: 0.05,
    allowNonFableOnFableAccount: false,
  };
  return {
    ...requested,
    schemaVersion: 2,
    requested,
    applied: "UNKNOWN",
    reason: "not yet observed",
    baseline: {},
    thresholds: { fableCapAt: 0.99, weeklyExhaustedAt: 0.95 },
    ops: {},
  };
};
const defaultFableAccounts = (s: State) => Object.values(s.baseline ?? {}).filter(b =>
  b.email.toLowerCase().endsWith("@heyman.net"));
/** Apply the runtime policy to persisted state. Legacy planner branches remain available to proof callers. */
export function controllerIntent(s: State, account?: string, enable = false) {
  const defaultsForIntent = defaults().requested;
  const preferred = defaultFableAccounts(s);
  Object.assign(s, defaultsForIntent, {
    mode: !enable && (s.requested?.mode === "off" || s.mode === "off") ? "off" : "partition",
    fableAccount: account || s.fableAccount || (preferred.length === 1 ? preferred[0].email : ""),
    fableSplit: s.fableSplit ?? s.requested?.fableSplit ?? defaultsForIntent.fableSplit,
  });
  s.requested = intent(s);
}
export const same = (a: string[], b: string[]) =>
  JSON.stringify([...new Set(a)].sort()) ===
  JSON.stringify([...new Set(b)].sort());
export const isFable = (m: string) => m.startsWith("claude-fable-");
export function matches(rule: string, model: string) {
  return new RegExp(
    "^" +
      rule
        .split("*")
        .map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*") +
      "$",
  ).test(model);
}
export const allowed = (models: string[], fields: Fields) =>
  models.filter(
    (m) => !(fields.excluded_models ?? []).some((r) => matches(r, m)),
  );
export function inventory(s: State, obs: Observation[]) {
  return (
    obs.length === 2 &&
    Object.keys(s.baseline).length === 2 &&
    same(
      Object.keys(s.baseline),
      obs.map((c) => c.id),
    ) &&
    obs.every((c) => {
      const b = s.baseline[c.id];
      return (
        b?.schemaVersion === 2 &&
        b.id === c.id &&
        b.name === c.name &&
        b.auth_index === c.auth_index &&
        b.email === c.email &&
        b.excluded_models === null &&
        b.priority === null &&
        b.models.length > 0
      );
    })
  );
}
export function quotaWindow(
  q: Observation["quota"],
  key: string,
  now: number,
  fresh = true,
) {
  const age = now - Date.parse(q?.observed_at ?? "");
  const sig = Object.fromEntries(
    Object.entries(q?.signals ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const p = "anthropic-ratelimit-unified-" + key + "-";
  const u =
    sig[p + "utilization"] === undefined ? NaN : Number(sig[p + "utilization"]);
  const status = sig[p + "status"];
  if (
    !Number.isFinite(age) ||
    age < -60000 ||
    (fresh && age > 300000) ||
    !Number.isFinite(u) ||
    u < 0 ||
    !status
  )
    return null;
  const reset = /^\d+(?:\.\d+)?$/.test(sig[p + "reset"] ?? "")
    ? Math.floor(Number(sig[p + "reset"])) * 1000
    : NaN;
  return { u, rejected: status === "rejected", reset };
}
export const hasWeekly = (q: Observation["quota"]) =>
  Object.keys(q?.signals ?? {}).some((k) =>
    k.toLowerCase().startsWith("anthropic-ratelimit-unified-7d-"));
/**
 * The hub learns weekly use only from responses it serves, so an idle credential (and every
 * credential after a hub restart) can have no fresh weekly reading. Its last served reading, a
 * stale hub reading or else `last_weekly` when the hub has none, is then history. Reset passed: a new window the hub has served nothing in, estimated at zero use. Reset
 * ahead: that reading is a lower bound on this window's use, so rejected or at the exhausted
 * threshold means exhausted; below it the level is unknown. A present hub reading always wins over
 * `last_weekly`.
 */
function weeklyWindow(s: State, c: Observation, now: number) {
  const w = quotaWindow(c.quota, "7d", now);
  // A stale hub reading is history too: an idle exhausted account stays exhausted until its reset.
  const old = w ? null : quotaWindow(c.quota, "7d", now, false);
  const h = old && Number.isFinite(old.reset)
    ? { u: old.u, status: old.rejected ? "rejected" : "allowed", reset: old.reset, observed_at: c.quota!.observed_at! }
    : hasWeekly(c.quota) ? undefined : c.last_weekly;
  if (w || !h || !Number.isFinite(h.u) || h.u < 0 ||
      !h.status || !Number.isFinite(h.reset) || h.reset <= 0 ||
      !Number.isFinite(Date.parse(h.observed_at)) || Date.parse(h.observed_at) > now ||
      Date.parse(h.observed_at) >= h.reset)
    return w;
  if (h.reset <= now)
    return { u: 0, rejected: false, reset: NaN, estimated: "new-window" as const };
  if (h.status === "rejected" || h.u >= s.thresholds.weeklyExhaustedAt)
    return { u: h.u, rejected: h.status === "rejected", reset: h.reset, estimated: "exhausted" as const };
  return null;
}
function fableQuota(c: Observation) {
  return Object.entries(c.model_quotas ?? {})
    .filter(([m]) => isFable(m))
    .map(([, q]) => q)
    .sort(
      (a, b) =>
        Date.parse(b.observed_at ?? "") - Date.parse(a.observed_at ?? ""),
    )[0];
}
// The hub replaces the account snapshot on ordinary traffic but keeps each model's last response.
function fableRefused(c: Observation, now: number) {
  const snapshots = [c.quota, fableQuota(c)]
    .map(q => ({ at: Date.parse(q?.observed_at ?? ""), status: fableStatus(q, now) }))
    .filter(q => q.status && q.at >= now - 300000 && q.at <= now + 60000)
    .sort((a, b) => b.at - a.at);
  return snapshots[0]?.status === "rejected";
}
/**
 * The Fable reading is only refreshed by a Fable request, so after a weekly reset an idle
 * account keeps the old window's reading. A reading whose reset has passed is expired (zero
 * use, not rejected) once a fresh weekly signal shows a later window; otherwise staleness refuses.
 */
function fableWindow(c: Observation, now: number) {
  const q = fableQuota(c);
  const old = quotaWindow(q, "7d_oi", now, false);
  const week = quotaWindow(c.quota, "7d", now);
  if (old && old.reset <= now &&
      Date.parse(q?.observed_at ?? "") < old.reset &&
      week && Date.parse(c.quota?.observed_at ?? "") > old.reset &&
      week.reset > now)
    return { u: 0, rejected: false, reset: week.reset, expired: true };
  return quotaWindow(q, "7d_oi", now);
}
function cooldown(c: Observation, model: string, now: number) {
  return (c.cooldowns ?? []).some(
    (x) =>
      (x.scope === "credential" ||
        (x.scope === "model" && x.model_key === model)) &&
      (Date.parse(x.retry_at ?? "") > now || (x.remaining_seconds ?? 0) > 0),
  );
}
/** Catalog membership is checked at each admission; baseline catalogs describe potential expanded routes only. */
export function usable(
  s: State,
  c: Observation,
  model: string,
  now = Date.now(),
) {
  c = currentQuota(s, c, now);
  const week = weeklyWindow(s, c, now);
  const fable = fableWindow(c, now);
  return (
    !!c.catalog?.includes(model) &&
    c.status === "active" &&
    !c.disabled &&
    !c.unavailable &&
    !cooldown(c, model, now) &&
    !!week &&
    !week.rejected &&
    week.u < s.thresholds.weeklyExhaustedAt &&
    (!isFable(model) ||
      (!!fable && !fable.rejected && fable.u < s.thresholds.fableCapAt))
  );
}
export function spillEnabled(s: State, account: string) {
  if (s.spillover !== "auto") return s.spillover;
  const reset = s.resets?.[account];
  if (!reset) return false;
  const left = resetLeft(reset, Date.now());
  return left === 0 && (reset.confirmedByEtan || left !== reset.left) ||
    left === null && reset.confirmedZero === true;
}
export function plan(s: State, obs: Observation[], now = Date.now()): Plan {
  obs = obs.map((c) => currentQuota(s, c, now));
  if (s.mode === "auto") throw Error("auto not enabled yet");
  const desired = Object.fromEntries(
    Object.keys(s.baseline).map((id) => [
      id,
      { excluded_models: null, priority: null } as Fields,
    ]),
  );
  const p: Plan = { desired, applied: "OFF", reason: "off", exceptions: {} };
  if (!inventory(s, obs))
    return { ...p, applied: "UNKNOWN", reason: "credential inventory changed" };
  if (s.mode === "off") return p;
  if (s.mode === "partition" && !s.fableAccount)
    return { ...p, applied: "UNKNOWN", reason: `Fable account unset: expected one @heyman.net baseline credential, found ${defaultFableAccounts(s).length}` };
  const a = obs.find(
    (c) => c.email === s.fableAccount || c.id === s.fableAccount,
  );
  const b = obs.find((c) => c !== a);
  if (!a || !b)
    return { ...p, applied: "UNKNOWN", reason: "account not found" };
  if (s.mode === "drain" || s.mode === "partition") {
    const x = drainRank(s, a, now), y = drainRank(s, b, now);
    const timed = usesResetOrder(s, [x, y]);
    const modelCapped = (c: Observation, model: string) => {
      if (cooldown(c, model, now)) return true;
      if (!isFable(model)) return false;
      if (timed) return fableRefused(c, now);
      const fable = fableWindow(c, now);
      return !!fable && (fable.rejected || fable.u >= s.thresholds.fableCapAt);
    };
    if (s.mode === "partition" && !timed) {
      // The original split treats non-active accounts and the weekly threshold
      // as capped. The reset ranking has different rules for both.
      const capped = (c: Observation, model: string) => {
        const week = weeklyWindow(s, c, now);
        return c.disabled || c.unavailable || c.status !== "active" ||
          Date.parse(c.next_retry_after ?? "") > now || modelCapped(c, model) ||
          !!week && (week.rejected || week.u >= s.thresholds.weeklyExhaustedAt);
      };
      const models = s.baseline[a.id].models;
      let exclusions = models.filter(m => !isFable(m) && s.baseline[b.id].models.includes(m) &&
        !(s.nonFableSpill && capped(b, m)));
      const fables = models.filter(isFable);
      const full = exclusions.length === models.length;
      const aCapped = full ? models.every(m => !capped(b, m)) : fables.length > 0 && fables.every(m => capped(a, m));
      if (full) exclusions = aCapped ? [] : models.filter(m => !capped(b, m));
      desired[a.id] = { priority: aCapped ? 50 : 100, excluded_models: exclusions.length ? exclusions : null };
      desired[b.id].priority = aCapped ? 100 : 50;
      return { ...p, applied: "ON", reason: "partition: Fable prefers A; non-Fable prefers B; unknown quota neutral" };
    }
    const aFirst = compareWeekly(x, y) <= 0;
    desired[a.id].priority = aFirst ? 100 : 50;
    desired[b.id].priority = aFirst ? 50 : 100;
    if (s.mode === "partition") {
      const top = aFirst ? a : b, other = aFirst ? b : a;
      const otherRank = aFirst ? y : x;
      const exclusions = s.baseline[top.id].models.filter(model =>
        modelCapped(top, model) && s.baseline[other.id].models.includes(model) &&
        // A clockless alternate can still serve at low balance (rank 1). Only rank 2 is blocked.
        otherRank.rank < 2 && !modelCapped(other, model));
      if (exclusions.length === s.baseline[top.id].models.length) {
        desired[top.id].priority = 50;
        desired[other.id].priority = 100;
        return { ...p, applied: "ON", reason: "partition: alternate covers every capped model" };
      }
      if (exclusions.length) desired[top.id].excluded_models = exclusions;
    }
    return { ...p, applied: "ON", reason: timed ? "earliest weekly reset, then 5h reset" : "no known reset; default account preference" };
  }
  const week = weeklyWindow(s, a, now),
    fable = fableWindow(a, now);
  const n = week ? Math.max(0, week.u - 0.5 * (fable?.u ?? 0)) : 0;
  const reserve =
    s.fableReserveOnA &&
    !s.allowNonFableOnFableAccount &&
    n >= s.reserveFraction - s.reserveMargin;
  p.reserve = {
    nonFableEstimate: n,
    confidence: fable ? "medium" : "conservative",
    triggered: reserve,
  };
  // Missing Fable quota gives conservative reserve arithmetic and no assumed Fable capacity.
  // Missing weekly observations cannot justify any policy restriction.
  if (
    obs.some((c) => {
      const w = weeklyWindow(s, c, now);
      const blocked =
        c.status !== "active" ||
        c.disabled ||
        c.unavailable ||
        (c.cooldowns ?? []).some(
          (x) =>
            x.scope === "credential" &&
            (Date.parse(x.retry_at ?? "") > now ||
              (x.remaining_seconds ?? 0) > 0),
        );
      // A stale-but-present observation is a transient loss of A, so B remains eligible (R1).
      const staleA = c === a && quotaWindow(c.quota, "7d", now, false);
      return !blocked && !w && !staleA;
    })
  )
    return {
      ...p,
      applied: "UNKNOWN",
      reason:
        "unreadable or stale signals; routing restored to normal (both accounts serve everything)",
    };
  // History is explicitly estimated; it never outranks usable fresh capacity by default.
  for (const c of obs) {
    const e = weeklyWindow(s, c, now);
    if (e && "estimated" in e) (p.weeklyEstimated ??= {})[c.id] = e.estimated;
  }
  desired[a.id].priority = 50;
  desired[b.id].priority = 100;
  p.applied = "ON";
  p.reason = "partition; non-Fable prefers B and spills to A";
  const potential = obs.map((c) => ({
    ...c,
    catalog: s.baseline[c.id].models,
  }));
  const can = (c: Observation, m: string) =>
    usable(
      s,
      potential.find((x) => x.id === c.id)!,
      m,
      now,
    );
  if (p.weeklyEstimated?.[b.id] && !p.weeklyEstimated?.[a.id] && !reserve &&
      (!s.strictFableAccount || p.weeklyEstimated[b.id] === "exhausted") &&
      s.baseline[a.id].models.some((m) => !isFable(m) && can(a, m))) {
    desired[a.id].priority = 100;
    desired[b.id].priority = 50;
  }
  // The hub does not enforce usable(): encode historical exhaustion in its actual catalog.
  for (const c of obs) {
    if (p.weeklyEstimated?.[c.id] === "exhausted")
      desired[c.id].excluded_models = s.baseline[c.id].models.filter((m) => !isFable(m));
  }
  let transient = false;
  for (const model of [...new Set(potential.flatMap((c) => c.catalog))].filter(
    (m) => m.startsWith("claude-"),
  )) {
    const au = can(a, model),
      bu = can(b, model);
    if (isFable(model)) {
      const signals = Object.fromEntries(
        Object.entries(fableQuota(a)?.signals ?? {}).map(([key, value]) => [
          key.toLowerCase(),
          value,
        ]),
      );
      const prefix = "anthropic-ratelimit-unified-7d_oi-";
      const cap =
        !(fable && "expired" in fable) &&
        (signals[prefix + "status"] === "rejected" ||
          Number(signals[prefix + "utilization"]) >= s.thresholds.fableCapAt);
      if (!au && !bu) {
        p.exceptions[model] = "NO_UPSTREAM";
        continue;
      }
      if (au || (cap && !spillEnabled(s, a.email ?? a.id))) {
        (desired[b.id].excluded_models ??= []).push(model);
        if (!au) p.exceptions[model] = "WAIT_AT_CAP";
      }
      if (!au && !cap) {
        p.applied = "DEGRADED";
        transient = true;
      }
    } else if (!au && !bu) p.exceptions[model] = "NO_UPSTREAM";
    else if (reserve) {
      (desired[a.id].excluded_models ??= []).push(model);
      if (!bu) p.exceptions[model] = "RESERVE_CONFLICT";
    } else if (s.strictFableAccount && bu)
      (desired[a.id].excluded_models ??= []).push(model);
  }
  const fableOnB = s.baseline[b.id].models.filter(isFable);
  if (
    fableOnB.length &&
    fableOnB.every((m) => desired[b.id].excluded_models?.includes(m))
  )
    desired[b.id].excluded_models = [
      ...desired[b.id].excluded_models!.filter((m) => !isFable(m)),
      "claude-fable-*",
    ];
  const exceptions = Object.values(p.exceptions);
  if (exceptions.some((x) => x !== "WAIT_AT_CAP")) p.applied = "DEGRADED";
  else if (exceptions.includes("WAIT_AT_CAP")) p.applied = "ON_WAIT_AT_CAP";
  if (exceptions.includes("RESERVE_CONFLICT"))
    p.reason = "non-Fable paused on Fable account to keep Fable room";
  else if (exceptions.length) p.reason = [...new Set(exceptions)].join(", ");
  else if (reserve) p.reason = "Fable reserve protected on A";
  if (p.weeklyEstimated)
    p.reason += "; weekly estimated from history for " + Object.entries(p.weeklyEstimated)
      .map(([id, e]) => (id === a.id ? "A" : "B") + " (" + e + ")").join(", ");
  if (transient) {
    const cause = a.disabled
      ? "disabled"
      : a.status !== "active"
        ? "credential failure"
        : a.unavailable
          ? "unavailable"
          : !week || !fable
            ? "stale or unreadable signals"
            : week.rejected || week.u >= s.thresholds.weeklyExhaustedAt
              ? "weekly exhausted"
              : "cooldown";
    p.reason = `transient Fable unavailability on A (${cause}); Fable routed via B; ${p.reason}`;
  }
  return p;
}

/** A local cache clear cannot certify allowance. Old passive snapshots become UNKNOWN. */
export function currentQuota(s: State, c: Observation, now: number): Observation {
  const r = s.recovery?.[c.id];
  if (r?.index !== c.auth_index || !r?.superseded) return c;
  if (c.cooldowns?.some(x => x.reason === "quota" &&
      (Date.parse(x.retry_at ?? "") > now || (x.remaining_seconds ?? 0) > 0))) return c;
  const fresh = (q: Observation["quota"]) => r.superseded!.includes(quotaKey(q)) ? undefined : q;
  return { ...c, quota: fresh(c.quota), last_weekly: undefined, model_quotas: Object.fromEntries(
    Object.entries(c.model_quotas ?? {}).filter(([, q]) => fresh(q)),
  ) };
}

export function drainRank(s: State, c: Observation, now = Date.now()) {
  c = currentQuota(s, c, now);
  const r = s.recovery?.[c.id];
  const meter = r && r.index === c.auth_index ? r.meters?.weekly : undefined;
  const result = { ...weeklyRank(c, meter, now, s.thresholds.weeklyExhaustedAt, s.mode !== "drain"),
    fable: c.id === s.fableAccount || c.email === s.fableAccount };
  // Ignore the low-balance tier when ordering by reset. Without a clock, keep the legacy order.
  if ((s.mode === "partition" || s.mode === "drain") && result.rank === 1 && usesResetOrder(s, [result]))
    result.rank = 0;
  return result;
}
export function usesResetOrder(s: State, ranks: ReturnType<typeof drainRank>[]) {
  return (s.mode !== "partition" || s.fableSplit !== "fable-on-a") &&
    ranks.some(r => Number.isFinite(r.reset) || Number.isFinite(r.five));
}
export function drainOrder(s: State, obs: Observation[], now = Date.now()) {
  return [...obs].sort((a, b) => {
    const x = drainRank(s, a, now), y = drainRank(s, b, now);
    return compareWeekly(x, y) || Number(y.fable) - Number(x.fable) || a.id.localeCompare(b.id);
  });
}
