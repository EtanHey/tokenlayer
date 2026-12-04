import { currentQuota, isFable, quotaKey, type Observation, type State, type RecoveryCheck } from "./core";
import { detectedReset, resetLeft, validResetDate, type ResetEntry, type ResetMeter, type ResetMeters } from "./reset-ledger";

export const USAGE_CHECK_MS = 5 * 60_000;

interface RecoveryHub {
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  observations(): Promise<Observation[]>;
}
type Window = { utilization: number; reset: number };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
function window(v: unknown): Window | null {
  if (!object(v) || typeof v.utilization !== "number" || !Number.isFinite(v.utilization) ||
      v.utilization < 0 || v.utilization > 100 || typeof v.resets_at !== "string" ||
      !validResetDate(v.resets_at)) return null;
  return { utilization: v.utilization / 100, reset: Math.floor(Date.parse(v.resets_at) / 1000) * 1000 };
}
function hubMeter(q: Observation["quota"], key: "7d" | "7d_oi", now: number): ResetMeter | null {
  const at = Date.parse(q?.observed_at ?? "");
  const sig = Object.fromEntries(Object.entries(q?.signals ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const p = `anthropic-ratelimit-unified-${key}-`, raw = sig[p + "utilization"], reset = sig[p + "reset"];
  const numeric = (v: string | undefined) => typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v) ? Number(v) : NaN;
  const u = numeric(raw), r = Math.floor(numeric(reset)) * 1000;
  if (!Number.isFinite(at) || at > now || !Number.isFinite(u) || u < 0 || u > 1 ||
      !Number.isFinite(r) || r <= at || !["allowed", "allowed_warning", "rejected"].includes(sig[p + "status"])) return null;
  return { utilization: u, reset: r, observedAt: at, source: "hub" };
}
type Meter = Window & { kind: string; fable: boolean };
function limits(v: unknown, now: number): Meter[] | null {
  if (!Array.isArray(v)) return null;
  const meters: Meter[] = [];
  for (const entry of v) {
    if (!object(entry) || typeof entry.kind !== "string") return null;
    const parsed = window({ utilization: entry.percent, resets_at: entry.resets_at });
    if (!parsed || parsed.reset <= now) return null;
    const model = object(entry.scope) && entry.scope.model;
    meters.push({ ...parsed, kind: entry.kind, fable: entry.kind === "weekly_scoped" &&
      object(model) && typeof model.display_name === "string" &&
      model.display_name.trim().toLowerCase() === "fable" });
  }
  return meters;
}
function fableShare(shares: unknown, index: number, utilization: number) {
  if (!Array.isArray(shares)) return;
  const matches = (shares as unknown[]).filter(entry => object(entry) && entry.limit_index === index);
  const match = matches[0];
  if (matches.length !== 1 || !object(match)) return;
  const fraction = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v / 100 : undefined;
  const used = fraction(match.used_percent_of_weekly);
  const allowance = fraction(match.allowance_percent_of_weekly);
  return used ?? (allowance === undefined ? undefined : utilization * allowance);
}
function recovered(c: Observation, meters: Meter[], superseded: string[]) {
  if (meters.some(m => m.utilization >= 0.95)) return false;
  return c.cooldowns!.every(cooldown => {
    const q = cooldown.scope === "model" ? c.model_quotas?.[cooldown.model_key!] : c.quota;
    if (!q || superseded.includes(quotaKey(q))) return false;
    const sig = Object.fromEntries(Object.entries(q.signals ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const exhausted = ["7d", "7d_oi"].filter(m => {
      const p = `anthropic-ratelimit-unified-${m}-`, u = sig[p + "utilization"];
      return sig[p + "status"] === "rejected" || typeof u === "string" &&
        /^\d+(?:\.\d+)?$/.test(u) && Number.isFinite(Number(u)) && Number(u) >= 0.99;
    });
    return exhausted.length > 0 && exhausted.every(m => {
      const current = meters.filter(x => x.kind === (m === "7d" ? "weekly_all" : "weekly_scoped"));
      return current.length > 0 && current.every(x => x.utilization <= 0.5);
    });
  });
}
export function quotaError(c: Observation) {
  const message = c.status_message ?? "";
  if (message === "quota exhausted" || message.startsWith("rate_limit_error:")) return true;
  try { return JSON.parse(message)?.error?.type === "rate_limit_error"; } catch { return false; }
}
function adopted(s: State, c: Observation) {
  const b = s.baseline?.[c.id];
  return (c.provider ?? c.type) === "claude" && c.account_type === "oauth" &&
    !!c.auth_index && !!b && b.id === c.id && b.auth_index === c.auth_index &&
    b.name === c.name && b.email === c.email && !!c.email &&
    (c.status === "active" || c.status === "error" && quotaError(c)) && !c.disabled;
}
function candidate(s: State, c: Observation, now: number) {
  return adopted(s, c) && Array.isArray(c.cooldowns) && c.cooldowns.length > 0 && c.cooldowns.every(x =>
    x.reason === "quota" && (x.scope === "credential" || x.scope === "model" && !!x.model_key) &&
    Date.parse(x.retry_at ?? "") - now >= 3600000);
}
const snapshot = (c: Observation) => JSON.stringify([
  c.id, c.name, c.email, c.auth_index, c.status, c.status_message, c.disabled, c.unavailable,
  c.cooldowns?.map(({ remaining_seconds, ...stable }) => stable), c.quota, c.model_quotas,
]);
const identity = (a: Observation, b: Observation) =>
  a.id === b.id && a.auth_index === b.auth_index && a.name === b.name && a.email === b.email;

function usageMeters(body: Record<string, unknown>, now: number) {
  const meters = limits(body.limits, now);
  if (body.limits != null && !meters) throw Error("invalid usage limits");
  const shared = meters?.filter(m => m.kind === "weekly_all") ?? [];
  const scoped = meters?.filter(m => m.fable) ?? [];
  const week = shared.length === 1 ? shared[0] : shared.length === 0 ? window(body.seven_day) : null;
  const fable = scoped.length === 1 ? scoped[0] : null;
  return {
    meters,
    week: week && week.reset > now ? week : null,
    fable: fable && {
      ...fable,
      weeklyShareUsed: fableShare(body.weekly_scoped_shares, meters!.indexOf(fable), fable.utilization),
    },
    hasScoped: scoped.length > 0,
    five: window(body.five_hour),
  };
}
function resetMeters(c: Observation, usage: ReturnType<typeof usageMeters>, now: number): ResetMeters {
  const fresh = (m: ResetMeter | null): m is ResetMeter =>
    !!m && m.reset > now && now - m.observedAt <= USAGE_CHECK_MS;
  const weeklySignal = hubMeter(c.quota, "7d", now);
  const fableSignal = [c.quota, ...Object.entries(c.model_quotas ?? {}).filter(([model]) => isFable(model)).map(([, q]) => q)]
    .map(q => hubMeter(q, "7d_oi", now)).filter(fresh)
    .sort((a, b) => b.observedAt - a.observedAt)[0];
  const sample = ({ utilization, reset }: Window): ResetMeter =>
    ({ utilization, reset, observedAt: now, source: "usage" });
  return {
    weekly: usage.week ? sample(usage.week) : fresh(weeklySignal) ? weeklySignal : undefined,
    fable: usage.fable ? { ...sample(usage.fable), weeklyShareUsed: usage.fable.weeklyShareUsed } :
      !usage.hasScoped ? fableSignal : undefined,
  };
}
function flushResetEvent(s: State, persist: () => void, emit: (event: unknown) => void) {
  if (!s.pendingResetEvent) return;
  emit(s.pendingResetEvent);
  delete s.pendingResetEvent;
  persist();
}

/** The caller holds the shared controller lock. Requests run sequentially through the bounded Hub client. */
export async function reconcile(
  s: State, hub: RecoveryHub, persist: () => void, clock = Date.now, emit: (event: unknown) => void = () => {},
) {
  flushResetEvent(s, persist, emit);
  const observations = await hub.observations();
  for (const c of observations) {
    const now = clock();
    if (!adopted(s, c) || observations.filter(x => x.auth_index === c.auth_index || x.email === c.email).length !== 1)
      continue;
    const account = c.email!;
    s.recovery ??= {};
    const old = s.recovery[c.id];
    if (old?.index === c.auth_index && now - old.checkedAt < USAGE_CHECK_MS) continue;
    const r: RecoveryCheck = { ...(old?.index === c.auth_index ? old : {}), index: c.auth_index!, checkedAt: now, result: "checked" };
    delete r.urgent;
    s.recovery[c.id] = r;
    persist();
    let body: Record<string, unknown>, usage: ReturnType<typeof usageMeters>, checkedAt: number;
    try {
      const response = await hub.request("POST", "/requests/api-call", {
        auth_index: c.auth_index, method: "GET", url: "https://api.anthropic.com/api/oauth/usage",
        header: { Authorization: "Bearer $TOKEN$", "anthropic-beta": "oauth-2025-04-20" },
      });
      if (!object(response) || response.status_code !== 200 || typeof response.body !== "string") throw Error();
      const decoded: unknown = JSON.parse(response.body);
      checkedAt = clock();
      if (!object(decoded) || checkedAt - now > 60000) throw Error();
      body = decoded;
      usage = usageMeters(body, checkedAt);
      if (!usage.week && !usage.fable) throw Error();
    } catch {
      r.result = "unknown";
      persist();
      continue;
    }

    const current = resetMeters(currentQuota(s, c, checkedAt), usage, checkedAt);
    const entry: ResetEntry = { left: null, confirmedByEtan: false, ...s.resets?.[account] };
    entry.kind ??= "unknown";
    const kind = detectedReset(r.meters ?? {}, current, entry.kind);
    if (kind) {
      // Bind a debit to the same adopted identity after the network await.
      const refreshed = await hub.observations().catch(() => []);
      const unique = refreshed.filter(x => x.auth_index === c.auth_index || x.email === account);
      if (unique.length !== 1 || !identity(c, unique[0]) || !adopted(s, unique[0])) {
        r.result = "stale";
        persist();
        continue;
      }
      entry.lastUsedAt = new Date(checkedAt).toISOString();
      entry.source = "detected";
      const effective = resetLeft(entry, checkedAt);
      if (entry.kind === kind && effective !== null && effective > 0)
        entry.left = Math.max(0, effective - 1);
      s.pendingResetEvent = {
        op: crypto.randomUUID(), at: entry.lastUsedAt, account, stage: "reset-used", kind,
        left: resetLeft(entry, checkedAt), source: "detected",
      };
    }
    entry.checkedAt = new Date(checkedAt).toISOString();
    (s.resets ??= {})[account] = entry;
    r.meters = current;
    r.result = "unchanged";
    persist();
    flushResetEvent(s, persist, emit);
    if (!candidate(s, c, now)) continue;

    try {
      const { week, five, meters } = usage;
      const before = hubMeter(c.quota, "7d", now);
      if (!week || week.reset <= clock() ||
          body.five_hour != null && (!five || five.reset <= clock() || five.utilization >= 1)) throw Error();
      const directCount = r.directAttempts?.reset === week.reset ? r.directAttempts.count : 0;
      let eligible: boolean;
      if (meters) eligible = directCount < 3 && recovered(c, meters, r.superseded ?? []);
      else {
        if (!before) throw Error();
        const dropped = week.reset === before.reset && before.utilization >= 0.9 && before.utilization - week.utilization >= 0.5;
        const advanced = week.reset > before.reset && before.reset <= clock();
        const repeat = r.attempted && (week.reset < r.attempted.reset ||
          week.reset === r.attempted.reset && r.attempted.utilization - week.utilization < 0.5);
        eligible = week.utilization <= 0.5 && !!(dropped || advanced) && !repeat;
      }
      if (!eligible) continue;
      const refreshed = await hub.observations();
      const latest = refreshed.find(x => x.id === c.id);
      // This check is after the LAST await before the reset. No intervening network/persist await.
      if (!latest || refreshed.filter(x => x.auth_index === c.auth_index).length !== 1 ||
          snapshot(latest) !== snapshot(c) || !candidate(s, latest, clock())) {
        r.result = "stale"; persist(); continue;
      }
      r.attempted = { utilization: week.utilization, reset: week.reset, outcome: "attempted" };
      if (meters) r.directAttempts = { reset: week.reset, count: directCount + 1 };
      r.superseded = [...new Set([...(r.superseded ?? []), ...[c.quota, ...Object.values(c.model_quotas ?? {})].filter(Boolean).map(quotaKey)])].slice(-100);
      r.result = "attempted";
      persist();
      try { await hub.request("POST", "/routing/cooldown/reset", { auth_index: c.auth_index }); } catch { /* Readback resolves response loss. */ }
      r.result = "unconfirmed";
      try {
        const after = (await hub.observations()).find(x => x.id === c.id);
        if (after && identity(c, after) && after.status === "active" && !after.disabled && !after.unavailable &&
            Array.isArray(after.cooldowns) && after.cooldowns.length === 0) r.result = "cleared";
      } catch { /* No inference success is claimed. */ }
      r.attempted.outcome = r.result;
    } catch { r.result = "unknown"; }
    persist();
  }
}
