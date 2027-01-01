import { accountEmail } from "../lib/account-email";
import { isOff } from "../lib/account-off";
import { SIGNIN } from "../lib/egress";
import { labelHash } from "../lib/hash";
import { isFable } from "../fable/core";
import { recoveryMeter } from "../usage/claude-meter";
import { USAGE_CHECK_MS } from "../fable/recovery";
import { weekFull } from "../steer/quota";
import { assess } from "../steer/rank";
import type { Credential } from "../steer/types";
import { claude, recoveryEnvelope } from "../usage/recovery-transfer";
import { credentials } from "../usage/snapshot";

export const STALE_MS = 30 * 60_000;
const providers = ["claude", "codex", "antigravity", "copilot", "devin", "gemini", "kimi", "meta", "xai"];
export type Account = {
  id: string; provider: string; auth_index?: string; account_type?: string; disabled?: boolean; priority?: number | null;
  status?: string; status_message?: unknown; requires_sign_in?: boolean; access_token_expires_at?: unknown;
  unavailable?: boolean; next_retry_after?: string | null; cooldowns?: Credential["cooldowns"]; adopted_at?: unknown;
  quota?: Credential["quota"]; email?: unknown; last_inference_verified_at?: unknown;
};
/** `id` decides whether an alarm was already posted, so it never changes with the wording. `email` is the address the text names. */
export type Trouble = { id: string; title: string; details: string[]; email: string | null };

export function valid(f: unknown): f is Account {
  const a = f as Account | null;
  return !!a && typeof a === "object" && typeof a.id === "string" && !!a.id && typeof a.provider === "string"
    && (a.auth_index == null || typeof a.auth_index === "string");
}
const date = (v: unknown) => typeof v === "string" ? Date.parse(v) : NaN;

/** The labels of the accounts whose week is full in the Fable controller's last usage reads (its state file). */
function storedFull(state: unknown, now: number) {
  // The controller may save a new reading after this check started.
  const meters = Object.entries(recoveryEnvelope(state, now + 60_000));
  return new Set(meters.filter(([, { weekly }]) => weekly && weekly.reset !== null && weekFull({ signals: {
    "anthropic-ratelimit-unified-7d-utilization": String(weekly.utilization),
    "anthropic-ratelimit-unified-7d-reset": String(weekly.reset / 1000),
  } }, now)).map(([label]) => label));
}

/**
 * Two of the controller's ordinary waits between reads of one account: a reading is up to about five and a half minutes old
 * before the next one, so one late pass still counts and two missed reads do not.
 */
const ANSWERED_MS = 2 * USAGE_CHECK_MS;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A provider answer and a full week are independent evidence, even within one entry. */
export function storedReadings(state: unknown, now: number, warn: (reason: string) => void) {
  const full = new Set<string>(), answered = new Set<string>();
  if (state === undefined) return { full, answered };
  if (!record(state) || !record(state.baseline) || (state.recovery !== undefined && !record(state.recovery))) {
    warn("unexpected file structure");
    return { full, answered };
  }
  let invalid = false;
  for (const [id, r] of Object.entries(state.recovery ?? {})) {
    // Adoption and migration can replace the baseline without pruning old recovery entries.
    if (!Object.hasOwn(state.baseline, id)) continue;
    const b = state.baseline[id];
    if (!record(b) || typeof b.auth_index !== "string" || !b.auth_index.trim() ||
        !record(r) || typeof r.index !== "string" || !r.index.trim()) {
      invalid = true;
      continue;
    }
    if (r.index !== b.auth_index) continue;
    const at = r.answeredAt;
    if (at !== undefined) {
      if (typeof at !== "number" || !Number.isSafeInteger(at)) invalid = true;
      else if (at <= now + 60_000 && now - at <= ANSWERED_MS) answered.add(labelHash(b.auth_index));
    }
    const meters = r.meters;
    if (meters !== undefined && (!record(meters) ||
        (meters.weekly !== undefined && !recoveryMeter(meters.weekly, now + 60_000)))) {
      invalid = true;
      continue;
    }
    try {
      const one = { baseline: { [id]: b }, recovery: { [id]: r } };
      for (const label of storedFull(one, now)) full.add(label);
    } catch { invalid = true; }
  }
  if (invalid) warn("skipped invalid data in one or more entries");
  return { full, answered };
}

/** The provider wants a new sign-in. Older hubs have no requires_sign_in; they only report the refusal. */
export function needsSignIn(f: Account) {
  const message = typeof f.status_message === "string" ? f.status_message : "";
  return f.requires_sign_in === true || (f.status === "error" && /\b401\b|unauthorized/i.test(message));
}
export { isOff };
export const accountLabel = (f: Account) => labelHash(f.auth_index || f.id);
/** The first four characters of the account's label, or all of it when another account starts the same way. */
export function shortId(f: Account, all: Account[]) {
  const label = accountLabel(f), short = label.slice(0, 4);
  return all.some(o => accountLabel(o) !== label && accountLabel(o).startsWith(short)) ? label : short;
}

/** The hub ties a sign-in to an account by its index only. Without one, the command could only fail. */
export const canSignIn = (f: Account) => !!f.auth_index?.trim();

/** The one command that signs this Claude account in: by its email, or by its short ID when the email names no single account. */
export function signinCommand(f: Account, all: Account[]) {
  const email = accountEmail(f.email);
  const same = all.filter(o => claude(o) && !isOff(o) && accountEmail(o.email)?.toLowerCase() === email?.toLowerCase());
  return SIGNIN + " " + (email && same.length === 1 ? email : shortId(f, all));
}

function displayName(f: Account, all: Account[], provider: string, email: string | null) {
  return email ? email + " (" + provider + " " + shortId(f, all) + ")" : provider + " " + accountLabel(f);
}

/** Every enabled Claude account needs a timer. Quota alone leaves the model listed. */
export function modelHold(all: Account[], model: string, now: number) {
  const local = (ms: number) => new Date(ms).toLocaleTimeString("en-GB", {
    timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit",
  });
  const details: string[] = [], emails: string[] = [];
  let until = Infinity;
  let hasNonQuota = false;
  for (const f of all) {
    if (!claude(f) || isOff(f)) continue;
    if (!Array.isArray(f.cooldowns)) return;
    const email = accountEmail(f.email);
    if (email) emails.push(email);
    let end = 0;
    for (const c of f.cooldowns) {
      if (c?.scope !== "credential" && !(c?.scope === "model" && c.model_key === model)) continue;
      const retry = date(c.retry_at);
      if (!(retry > now)) continue;
      const code = c.http_status;
      const quota = c.reason === "quota" || code === 429;
      if (!quota) hasNonQuota = true;
      const cause = quota ? "used up"
        : typeof code === "number" && Number.isInteger(code) && code >= 400 && code <= 599
          ? "refused with HTTP " + code : "held";
      details.push(displayName(f, all, "claude", email) + " " + cause + " until " + local(retry) + ".");
      // Overlapping model and credential timers must both expire before this account can serve.
      end = Math.max(end, retry);
    }
    if (!end) return;
    until = Math.min(until, end);
  }
  if (!hasNonQuota) return;
  details.push("The hub tries again by itself then.");
  return { id: "held " + model + " " + until, title: model + " until " + local(until), details, emails, until };
}

// CLIProxyAPI v8.1.37 sets a 30-minute timer per refused model. Quota headers can come from
// failed requests too. Only a verified completion after that model's refusal clears the suspicion.
function refusalDetails(f: Account, now: number) {
  if (!claude(f) || !Array.isArray(f.cooldowns)) return;
  const served = date(f.last_inference_verified_at);
  const faults = new Set<string>();
  let latest = 0;
  for (const c of f.cooldowns) {
    if (c?.reason !== "payment_required" || (c.scope !== "model" && c.scope !== "credential")) continue;
    const model = typeof c.model_key === "string" ? c.model_key : "";
    if (c.scope === "model" && (!model || isFable(model))) continue;
    const code = c.http_status, retry = date(c.retry_at);
    if (code !== undefined && code !== 400 && code !== 402 && code !== 403) continue;
    const start = retry - 30 * 60_000;
    // Allow five minutes for a completion. This also excludes future starts when
    // a newer refusal inherited a longer deadline from an earlier error.
    if (!(retry > now) || start > now - 5 * 60_000 || served > start) continue;
    latest = Math.max(latest, retry);
    const plain = model.length <= 48 && /^claude-(opus|sonnet|haiku)(-[0-9]+)+$/.test(model);
    const target = c.scope === "credential" ? "account" : plain ? model : "model";
    faults.add(target + (code ? " (HTTP " + code + ")" : ""));
  }
  if (!faults.size) return;
  const local = (ms: number) => new Date(ms).toLocaleString("en-GB", {
    timeZone: "Asia/Jerusalem", weekday: "long", hour: "2-digit", minute: "2-digit",
  }) + " Israel time";
  return [
    "Claude refused " + [...faults].join(", ") + ". This may affect the whole account.",
    "The hub shows no verified completion since " + local(latest - 30 * 60_000)
      + ". The latest cooldown ends at " + local(latest) + ".",
    "A new sign-in may not fix this. Check account access, organisation status and billing with Claude.",
  ];
}

/** Labels, dates, numbers, plain Claude model IDs and the account's own plain email. The email reaches the inbox, so the owner knows which account
 * to sign in; the log's redactor still removes it there. The hub's own text never reaches either.
 * `full` and `answered` come from `storedReadings`, `models` holds what the hub serves on each account, by its id.
 * Without them more accounts count as stale. */
export function troubles(files: unknown[], now: number, full: Set<string>, answered = new Set<string>(),
  models = new Map<string, string[]>()): { found: Trouble[]; malformed: number } {
  const accounts = files.filter(valid);
  const live = accounts.filter(f => !isOff(f));
  // A request served after this check started can be up to a minute ahead.
  const observed = (f: Account) => {
    const seen = date(f.quota?.observed_at);
    return seen <= now + 60_000 ? seen : NaN;
  };
  // At exactly one minute ahead the reading is still fresh, but cannot prove activity for a peer.
  const reading = (f: Account) => {
    const ago = now - observed(f);
    return ago > -60_000 && ago <= 5 * 60_000;
  };
  const rankOf = (f: Account) => Number.isFinite(f.priority) ? f.priority! : 0;
  // Steering's own rule; only a Claude subscription can pass it. The controller goes on reading an account that is refused for
  // its limit, unavailable or cooling down, so a fresh answer does not show that the hub can use the account. This does.
  // An entry with a part that cannot be read is not healthy, and must not end the check of the others.
  const healthy = (f: Account) => {
    try { credentials({ files: [f] }); return assess(f, now).healthy; } catch { return false; }
  };
  // The hub picks by priority only among the accounts that serve the model, so an account above this one does its work
  // only when it serves every model this one does. Models that are not known decide nothing.
  const serves = (o: Account, f: Account) => {
    const all = models.get(o.id);
    return !!all && !!models.get(f.id)?.every(m => all.includes(m));
  };
  const waitsItsTurn = (f: Account) => answered.has(accountLabel(f)) && healthy(f)
    && live.some(o => reading(o) && healthy(o) && rankOf(o) > rankOf(f) && serves(o, f));
  const found: Trouble[] = [];
  let malformed = files.length - accounts.length;
  for (const f of live) {
    // A signal that cannot be converted to text leaves sign-in and refusal checks usable.
    let usedUp: boolean | undefined;
    try { usedUp = weekFull(f.quota, now); } catch { malformed++; }
    const label = accountLabel(f), email = accountEmail(f.email);
    const provider = providers.includes(f.provider) ? f.provider : "other";
    const name = provider + " " + label;
    const shown = displayName(f, accounts, provider, email);
    const priority = "Hub priority " + rankOf(f) + ".";
    if (needsSignIn(f)) {
      const expiry = date(f.access_token_expires_at);
      // When only the renewal is refused, the hub keeps using the account until its token ends.
      // It routes nothing to an account in error or marked unavailable.
      const works = f.status !== "error" && !f.unavailable && expiry > now;
      const end = (options: Intl.DateTimeFormatOptions) =>
        new Date(expiry).toLocaleString("en-GB", { timeZone: "Asia/Jerusalem", ...options });
      found.push({ id: "sign-in " + name, email, title: "ACCOUNT NEEDS SIGN-IN: " + shown, details: [
        ...(works ? ["The provider refused to renew this account's sign-in. Its sign-in still works until "
          + end({ weekday: "long" }) + " " + end({ hour: "2-digit", minute: "2-digit" }) + " Israel time, then the account stops. " + priority]
        : ["The provider refuses this account, so the hub sends it no requests. " + priority,
          ...(Number.isFinite(expiry) ? ["Its token expires or expired at " + new Date(expiry).toISOString() + "."] : [])]),
        ...(claude(f) && !canSignIn(f)
          ? ["The sign-in command cannot sign this account in: the hub lists it without an index. The tokenlayer lead must look at it."]
          : ["Only the owner can sign it in again, on the hub.",
            ...(claude(f) ? ["Run: " + signinCommand(f, accounts), "`claude auth login`, which T3 suggests, does not fix it."] : [])]),
      ] });
      continue;
    }
    const details = refusalDetails(f, now);
    if (details) {
      found.push({ id: "refused " + name, email, title: "ACCOUNT MAY BE REFUSED: " + shown, details });
      continue;
    }
    if (usedUp === undefined) continue;
    // Check for stale quota only while another Claude account is being read.
    const busy = live.some(o => o !== f && claude(o) && reading(o));
    // Negated, so an account with no usable date at all counts as stale too.
    // Routing sends nothing to an account whose week is used up, so its silence is expected until the reset.
    // A restarted hub has no reading until it serves the account again, so then our own stored one decides.
    const seen = observed(f);
    const age = now - (Number.isFinite(seen) ? seen : date(f.adopted_at));
    const expected = usedUp || (!Number.isFinite(seen) && full.has(label));
    if (claude(f) && busy && !(age <= STALE_MS) && !expected && !waitsItsTurn(f)) {
      const silence = Number.isFinite(age) ? "No reading for " + Math.floor(age / 60_000) + " minutes" : "No reading";
      found.push({ id: "stale " + name, email, title: "ACCOUNT STALE: " + shown, details: [
        silence + " while another Claude account is in use. " + priority,
        "It may be refused, or routing may simply not use it.",
      ] });
    }
  }
  return { found, malformed };
}
