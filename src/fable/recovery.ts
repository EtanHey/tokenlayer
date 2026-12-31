import { allowed, currentQuota, isFable, quotaKey, type Observation, type State, type RecoveryCheck } from "./core";
import { detectedReset, resetLeft, validResetDate, type ResetEntry, type ResetMeter, type ResetMeters } from "./reset-ledger";

import { USAGE_CHECK_MS, USAGE_FRESH_MS } from "./usage-check";
export { USAGE_CHECK_MS } from "./usage-check";
/**
 * While no account can serve a cooled model. The daemon passes every 30 s or a little more, so a limit just under
 * a minute reads on every second pass; at a full minute, a pass a few milliseconds early would wait for a third.
 */
const STRANDED_CHECK_MS = 55_000;
/** Clears tried per account in one weekly window. */
const MAX_ATTEMPTS = 3;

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
  return { utilization: u, reset: r, observedAt: at, source: "hub", from: quotaKey(q) };
}
/** Note on each saved copy of a hub header that a clear superseded it. The hub's own copy goes with the next request. */
function markSuperseded(r: RecoveryCheck, at: number) {
  for (const m of [r.meters?.weekly, r.meters?.fable])
    if (m?.from && r.superseded?.includes(m.from)) m.supersededAt ??= at;
}
/** `model`: the lowercase display name of the only model a limit applies to, when it names one. */
type Meter = Window & { kind: string; fable: boolean; model?: string };
// Zero is an undated attempt key only. Never publish it as a reset meter.
const UNDATED = 0;
const idleWindow = (percent: unknown, reset: unknown) => percent === 0 && reset == null;
function limits(v: unknown, now: number, allowIdle: boolean): Meter[] | null {
  if (!Array.isArray(v)) return null;
  const meters: Meter[] = [];
  for (const entry of v) {
    if (!object(entry) || typeof entry.kind !== "string") return null;
    const idle = allowIdle && idleWindow(entry.percent, entry.resets_at);
    const parsed = idle ? { utilization: 0, reset: UNDATED } : window({ utilization: entry.percent, resets_at: entry.resets_at });
    if (!parsed || !idle && parsed.reset <= now) return null;
    const scoped = object(entry.scope) && entry.scope.model;
    const model = object(scoped) && typeof scoped.display_name === "string"
      ? scoped.display_name.trim().toLowerCase() : undefined;
    meters.push({ ...parsed, kind: entry.kind, fable: entry.kind === "weekly_scoped" && model === "fable", model });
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
/** The provider's answer behind a cooldown. */
const refusal = (c: Observation, x: NonNullable<Observation["cooldowns"]>[number]) =>
  x.scope === "model" ? c.model_quotas?.[x.model_key!] : c.quota;
function recovered(c: Observation, meters: Meter[], superseded: string[]) {
  if (meters.some(m => m.utilization >= 0.95)) return false;
  return c.cooldowns!.every(cooldown => {
    const q = refusal(c, cooldown);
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
function known(s: State, c: Observation) {
  const b = s.baseline?.[c.id];
  return (c.provider ?? c.type) === "claude" && c.account_type === "oauth" &&
    !!c.auth_index && !!b && b.id === c.id && b.auth_index === c.auth_index &&
    b.name === c.name && b.email === c.email && !!c.email;
}
function adopted(s: State, c: Observation) {
  return known(s, c) && (c.status === "active" || c.status === "error" && quotaError(c)) && !c.disabled;
}
function candidate(s: State, c: Observation, now: number) {
  return adopted(s, c) && Array.isArray(c.cooldowns) && c.cooldowns.length > 0 && c.cooldowns.every(x =>
    x.reason === "quota" && (x.scope === "credential" || x.scope === "model" && !!x.model_key) &&
    Date.parse(x.retry_at ?? "") - now >= 3600000);
}
/** Nothing at the hub itself keeps the account from serving the model. Anything missing or malformed is a no. */
function open(s: State, c: Observation, model: string, now: number) {
  if (!adopted(s, c) || c.status !== "active" || c.disabled !== false || c.unavailable !== false ||
      c.next_retry_after && !(Date.parse(c.next_retry_after) <= now) || !Array.isArray(c.cooldowns)) return false;
  // The credential list carries no catalog: use the adopted one, less what the routing policy excludes.
  const fields = s.policy?.desired?.[c.id] ?? { excluded_models: null, priority: null };
  if (!allowed(s.baseline[c.id].models, fields).includes(model)) return false;
  return !c.cooldowns.some(x => {
    const until = Date.parse(x?.retry_at ?? "");
    if (!Number.isFinite(until) || x.scope !== "credential" && !(x.scope === "model" && x.model_key)) return true;
    return (x.scope === "credential" || x.model_key === model) && (until > now || (x.remaining_seconds ?? 0) > 0);
  });
}
/** Known to be able to serve the model now. Anything missing or malformed is a no. */
function serves(s: State, c: Observation, model: string, now: number) {
  if (!open(s, c, model, now)) return false;
  // Full by its own last usage read, even if the hub has not met the refusal yet.
  const r = s.recovery?.[c.id], weekly = r?.index === c.auth_index ? r?.meters?.weekly : undefined;
  if (!weekly || now - weekly.observedAt > USAGE_FRESH_MS) return false;
  const full = (m: Window | undefined) => !!m && m.reset > now && m.utilization >= 1;
  return r!.five !== null && !full(r!.five) && !full(r!.session) &&
    !full(weekly) && !(isFable(model) && full(r!.meters!.fable));
}
/**
 * A window that reset and that nobody has used since: 0% and no reset time yet. After an outage every thread stands still,
 * so nobody starts it either. Undefined when the answer has none, or when anything else in it cannot be read.
 */
export function idleReading(body: Record<string, unknown>, now: number): RecoveryCheck["idle"] {
  let idle = false;
  const used = (percent: unknown, resets: unknown): number => {
    if (idleWindow(percent, resets)) { idle = true; return 0; }
    const m = window({ utilization: percent, resets_at: resets });
    return m && m.reset > now ? m.utilization : NaN;
  };
  const of = (v: unknown) => object(v) ? used(v.utilization, v.resets_at) : NaN;
  const all: { kind: unknown; fable: boolean; used: number }[] = [];
  if (body.limits != null) {
    if (!Array.isArray(body.limits)) return undefined;
    for (const entry of body.limits as unknown[]) {
      if (!object(entry)) return undefined;
      const model = object(entry.scope) && object(entry.scope.model) ? entry.scope.model.display_name : undefined;
      all.push({ kind: entry.kind, fable: entry.kind === "weekly_scoped" && typeof model === "string" && model.trim().toLowerCase() === "fable",
        used: used(entry.percent, entry.resets_at) });
    }
  }
  // The session is the five-hour window by its other name; an answer may have it in either place.
  const five = Math.max(body.five_hour == null ? 0 : of(body.five_hour), ...all.filter(m => m.kind === "session").map(m => m.used));
  const weeks = all.filter(m => m.kind === "weekly_all"), weekly = weeks.length ? Math.max(...weeks.map(m => m.used)) : of(body.seven_day);
  const fable = Math.max(0, ...all.filter(m => m.fable).map(m => m.used));
  return idle && [five, weekly, ...all.map(m => m.used)].every(Number.isFinite) ? { at: now, five, weekly, fable } : undefined;
}
/** When the provider last refused this account, for the model or altogether, as far as the hub still knows. */
const refusedAt = (c: Observation, model: string) => Math.max(0, ...[c.quota, c.model_quotas?.[model]].map(q =>
  Object.entries(q?.signals ?? {}).some(([k, v]) => /-status$/i.test(k) && v === "rejected") ? Date.parse(q!.observed_at ?? "") || 0 : 0));
/**
 * Does any account serve the model by a real sign? Stricter than `serves`: a window whose last read was full counts as
 * full until a new read shows room, because a reset time that passed is only a clock. `out`: the model was not served when
 * last looked at, and this is when that was first seen. Then a cooldown that ends is only a clock too: the reading itself
 * must be from after that, and from after the account's last refusal.
 */
export function servedNow(s: State, observations: Observation[], model: string, now: number, out?: number) {
  const spent = (m: Window | null | undefined) => !!m && m.utilization >= 1;
  return observations.some(c => {
    const r = s.recovery?.[c.id], idle = r?.index === c.auth_index ? r?.idle : undefined;
    const since = (read: number | undefined) => out === undefined || read !== undefined && read > Math.max(out, refusedAt(c, model));
    if (idle && now - idle.at <= USAGE_FRESH_MS)
      return open(s, c, model, now) && since(idle.at) && idle.five < 1 && idle.weekly < 1 && !(isFable(model) && idle.fable >= 1);
    return serves(s, c, model, now) && since(r?.meters?.weekly?.observedAt) && !spent(r?.five) && !spent(r?.session) &&
      !spent(r?.meters?.weekly) && !(isFable(model) && spent(r?.meters?.fable));
  });
}
/** A cooldown this controller may clear holds a model that no other account can serve. */
function stranded(s: State, c: Observation, observations: Observation[], now: number) {
  if (!candidate(s, c, now)) return false;
  const r = s.recovery?.[c.id];
  if (r && r.index === c.auth_index) {
    // No clear can come yet: this week's attempts are spent, or one already used this very refusal.
    const tried = r.directAttempts;
    if (tried && tried.count >= MAX_ATTEMPTS && (tried.reset === UNDATED || tried.reset > now) &&
        (tried.reset === r.meters?.weekly?.reset || !r.meters?.weekly && r.idle)) return false;
    if (c.cooldowns!.some(x => r.superseded?.includes(quotaKey(refusal(c, x))))) return false;
  }
  const models = c.cooldowns!.some(x => x.scope === "credential")
    ? s.baseline[c.id].models : c.cooldowns!.map(x => x.model_key!);
  return models.some(model => !observations.some(x => x.id !== c.id && serves(s, x, model, now)));
}
/** Time between usage reads of one account. Reads that fail in a row double a short wait, up to the ordinary one. */
function checkEvery(prior: RecoveryCheck, isStranded: boolean) {
  // Ordinary after an attempt too, whatever came of it: a provider that shows room before it accepts requests
  // must not use up the week's attempts in two minutes.
  if (!isStranded || ["attempted", "cleared", "unconfirmed"].includes(prior.result)) return USAGE_CHECK_MS;
  // State saved before failures were counted says only that the last check went wrong.
  const failures = prior.failures ?? (prior.result === "unknown" ? Infinity : 0);
  return Math.min(STRANDED_CHECK_MS * 2 ** failures, USAGE_CHECK_MS);
}
const snapshot = (c: Observation) => JSON.stringify([
  c.id, c.name, c.email, c.auth_index, c.status, c.status_message, c.disabled, c.unavailable,
  c.cooldowns?.map(({ remaining_seconds, ...stable }) => stable), c.quota, c.model_quotas,
]);
const identity = (a: Observation, b: Observation) =>
  a.id === b.id && a.auth_index === b.auth_index && a.name === b.name && a.email === b.email;

/** One provider usage read through the hub, which holds the token. Throws on anything but a 200 JSON object. */
export async function requestUsage(hub: Pick<RecoveryHub, "request">, authIndex: string) {
  const response = await hub.request("POST", "/requests/api-call", {
    auth_index: authIndex, method: "GET", url: "https://api.anthropic.com/api/oauth/usage",
    header: { Authorization: "Bearer $TOKEN$", "anthropic-beta": "oauth-2025-04-20" },
  });
  if (!object(response) || response.status_code !== 200 || typeof response.body !== "string") throw Error("usage read refused");
  const body: unknown = JSON.parse(response.body);
  if (!object(body)) throw Error("usage body unreadable");
  return body;
}
export function usageMeters(body: Record<string, unknown>, now: number, allowIdle = false) {
  const meters = limits(body.limits, now, allowIdle);
  if (body.limits != null && !meters) throw Error("invalid usage limits");
  const shared = meters?.filter(m => m.kind === "weekly_all") ?? [];
  const scoped = meters?.filter(m => m.fable) ?? [];
  const idleWeek = allowIdle && object(body.seven_day) && idleWindow(body.seven_day.utilization, body.seven_day.resets_at);
  const legacy = window(body.seven_day);
  const fallback = idleWeek ? { utilization: 0, reset: UNDATED } : legacy && legacy.reset > now ? legacy : null;
  const week = shared.length === 1 ? shared[0] : shared.length === 0 ? fallback : null;
  const fable = scoped.length === 1 ? scoped[0] : null;
  return {
    meters,
    week,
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
    weekly: usage.week?.reset === UNDATED ? undefined : usage.week ? sample(usage.week) : fresh(weeklySignal) ? weeklySignal : undefined,
    fable: usage.fable?.reset === UNDATED ? undefined : usage.fable ? { ...sample(usage.fable), weeklyShareUsed: usage.fable.weeklyShareUsed } :
      !usage.hasScoped ? fableSignal : undefined,
  };
}
function flushResetEvent(s: State, persist: () => void, emit: (event: unknown) => void) {
  if (!s.pendingResetEvent) return;
  emit(s.pendingResetEvent);
  delete s.pendingResetEvent;
  persist();
}

type RefusalState = State & {
  forbidden?: Record<string, { index: string; at: number; count: number; refused: number }>;
};
type Account = Observation & { last_inference_verified_at?: string };

// A model error can leave the provider's raw message, a restored reason, or no message after a sibling succeeds.
function permissionMessage(message: string | undefined) {
  if (message == null || message === "" || message === "payment_required") return true;
  if (typeof message !== "string" || /credit|invalid.grant|tos.violation|terms.of.service|quota|cloudflare|unauthorized|rate.limit/i.test(message))
    return false;
  if (message === "oauth_not_allowed_for_organization" || message.startsWith("permission_error:")) return true;
  try { return JSON.parse(message)?.error?.type === "permission_error"; } catch { return false; }
}

function held403(s: State, c: Account, all: Observation[], now: number) {
  if (!Array.isArray(c.cooldowns) || !c.cooldowns.some(x => x?.http_status === 403) || !known(s, c) || c.disabled !== false ||
      c.requires_sign_in || c.quota_blocked || !["active", "error"].includes(c.status ?? "") ||
      !permissionMessage(c.status_message) || typeof c.unavailable !== "boolean" ||
      c.next_retry_after != null && !validResetDate(c.next_retry_after) ||
      all.filter(x => x.id === c.id || x.auth_index === c.auth_index || x.email === c.email).length !== 1) return;
  const models = new Set<string>();
  let refused = 0;
  for (const x of c.cooldowns) {
    if (typeof x?.retry_at !== "string" || !validResetDate(x.retry_at)) return;
    const until = Date.parse(x.retry_at);
    if (x.remaining_seconds !== undefined && (!Number.isFinite(x.remaining_seconds) || x.remaining_seconds < 0)) return;
    if (until <= now && !(x.remaining_seconds ?? 0)) continue;
    if (until <= now || x.reason !== "payment_required" || x.http_status !== 403) return;
    if (x.scope === "credential") s.baseline[c.id].models.forEach(m => models.add(m));
    else if (x.scope === "model" && x.model_key && s.baseline[c.id].models.includes(x.model_key)) models.add(x.model_key);
    else return;
    // The hub sets this deadline exactly thirty minutes after the refusal.
    refused = Math.max(refused, until - 30 * 60_000);
  }
  if (models.size) return { refused, models };
}

function due403(s: RefusalState, c: Account, all: Observation[], now: number) {
  const hold = held403(s, c, all, now);
  if (!hold || now - hold.refused < 45_000 ||
      ![...hold.models].some(m => !all.some(x => x.id !== c.id && serves(s, x, m, now)))) return;
  const last = s.forbidden?.[c.id], verified = c.last_inference_verified_at;
  const success = verified && validResetDate(verified) ? Date.parse(verified) : 0;
  let count = 0;
  if (last && last.index === c.auth_index && now - last.at < 6 * 3600_000 &&
      !(success <= now && success > Math.max(last.at, last.refused, hold.refused))) {
    if (last.count >= 3 || now - last.at < (last.count === 1 ? 5 : 15) * 60_000) return;
    count = last.count;
  }
  return { index: c.auth_index!, count: count + 1, at: now, refused: hold.refused };
}

/** The caller holds the shared controller lock. Requests run sequentially through the bounded Hub client. */
export async function reconcile(
  s: RefusalState, hub: RecoveryHub, persist: () => void, clock = Date.now, emit: (event: unknown) => void = () => {},
) {
  flushResetEvent(s, persist, emit);
  const observations = await hub.observations();
  for (const c of observations) {
    const now = clock();
    if (held403(s, c, observations, now) || !adopted(s, c) || observations.filter(x => x.auth_index === c.auth_index || x.email === c.email).length !== 1)
      continue;
    const account = c.email!;
    s.recovery ??= {};
    const old = s.recovery[c.id];
    const prior = old?.index === c.auth_index ? old : undefined;
    if (prior && now - prior.checkedAt < checkEvery(prior, stranded(s, c, observations, now))) continue;
    // Counted as a failure until the read succeeds, so a crash in between backs off too.
    const r: RecoveryCheck = { ...prior, index: c.auth_index!, checkedAt: now, result: "checked", failures: (prior?.failures ?? 0) + 1 };
    delete r.urgent;
    s.recovery[c.id] = r;
    persist();
    // Only after that save: until this read has an outcome, the file keeps the one of the read before it.
    delete r.answeredAt;
    let body: Record<string, unknown>, usage: ReturnType<typeof usageMeters>, checkedAt: number;
    try {
      body = await requestUsage(hub, c.auth_index!);
      checkedAt = clock();
      if (checkedAt - now > 60000) throw Error();
      r.idle = idleReading(body, checkedAt);
      if (r.idle) r.answeredAt = checkedAt;
      usage = usageMeters(body, checkedAt, !!r.idle);
      if (!usage.week && !usage.fable) throw Error();
      if (r.idle) r.idle.unused = (["weekly", "fable"] as const).filter(w => usage[w === "weekly" ? "week" : w]?.reset === UNDATED);
      r.failures = 0;
      r.answeredAt = checkedAt;
    } catch {
      r.result = "unknown";
      persist();
      continue;
    }

    const current = resetMeters(currentQuota(s, c, checkedAt), usage, checkedAt);
    const entry: ResetEntry = { left: null, confirmedByEtan: false, ...s.resets?.[account] };
    entry.kind ??= "unknown";
    // Keep the week's original scoped contribution with it. Mixing samples could misclassify a drop.
    const baseline = r.beforeIdleWeek ?? r.meters;
    const kind = detectedReset(r.meters ?? {}, current, entry.kind) ??
      (r.beforeIdleWeek && current.weekly?.reset === r.beforeIdleWeek.weekly?.reset &&
       detectedReset(r.beforeIdleWeek, current, entry.kind) === "weekly" ? "weekly" : undefined);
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
    r.beforeIdleWeek = !kind && usage.week?.reset === UNDATED && baseline?.weekly && baseline.weekly.reset > checkedAt
      ? baseline : undefined;
    r.meters = current;
    markSuperseded(r, checkedAt);
    const idleFive = !!r.idle && object(body.five_hour) && idleWindow(body.five_hour.utilization, body.five_hour.resets_at);
    r.five = body.five_hour == null || idleFive ? undefined : usage.five;
    r.session = usage.meters?.filter(m => m.kind === "session" && m.reset !== UNDATED).sort((a, b) => b.utilization - a.utilization)
      .map(({ utilization, reset }) => ({ utilization, reset }))[0];
    // Bind undated attempts on the first dated read, even if the cap prevents another POST.
    if (r.directAttempts && r.directAttempts.reset !== UNDATED && r.directAttempts.reset <= checkedAt)
      delete r.directAttempts;
    if (usage.week && usage.week.reset !== UNDATED) {
      if (r.directAttempts?.reset === UNDATED) r.directAttempts.reset = usage.week.reset;
      if (r.attempted?.reset === UNDATED) r.attempted.reset = usage.week.reset;
    }
    r.result = "unchanged";
    persist();
    flushResetEvent(s, persist, emit);
    if (!candidate(s, c, now)) continue;

    try {
      const { week, five, meters } = usage;
      const before = hubMeter(c.quota, "7d", now);
      if (!week || week.reset !== UNDATED && week.reset <= clock() ||
          body.five_hour != null && !idleFive && (!five || five.reset <= clock() || five.utilization >= 1)) throw Error();
      const directCount = r.directAttempts && (week.reset === UNDATED || r.directAttempts.reset === week.reset)
        ? r.directAttempts.count : 0;
      if (directCount >= MAX_ATTEMPTS) continue;
      let eligible: boolean;
      if (meters) eligible = recovered(c, meters, r.superseded ?? []);
      else {
        if (week.reset === UNDATED) continue; // No dates to compare on the legacy path.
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
      r.directAttempts = { reset: week.reset, count: directCount + 1 };
      r.superseded = [...new Set([...(r.superseded ?? []), ...[c.quota, ...Object.values(c.model_quotas ?? {})].filter(Boolean).map(quotaKey)])].slice(-100);
      markSuperseded(r, checkedAt);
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
  // Read peers' ordinary usage first, regardless of credential order. Never probe Claude for a 403.
  for (const c of observations as Account[]) {
    if (!Array.isArray(c.cooldowns) || !c.cooldowns.some(x => x?.http_status === 403) ||
        !due403(s, c, observations, clock())) continue;
    const fresh: Account[] = await hub.observations().catch(() => []);
    const latest = fresh.find(x => x.id === c.id);
    if (!latest || latest.next_retry_after !== c.next_retry_after ||
        latest.last_inference_verified_at !== c.last_inference_verified_at) continue;
    const attempt = due403(s, latest, fresh, clock());
    if (!attempt || snapshot(latest) !== snapshot(c)) continue;
    (s.forbidden ??= {})[c.id] = attempt;
    persist();
    emit({ op: crypto.randomUUID(), stage: "403-cooldown-reset", at: new Date(attempt.at).toISOString(), attempt: attempt.count });
    try { await hub.request("POST", "/routing/cooldown/reset", { auth_index: attempt.index }); }
    catch { /* A lost response still counts. Only a verified completion proves recovery. */ }
  }
}
