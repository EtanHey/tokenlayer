import { accountEmail } from "../lib/account-email";
import { SIGNIN } from "../lib/egress";
import { labelHash } from "../lib/hash";
import { weekFull } from "../steer/quota";
import type { Credential } from "../steer/types";
import { claude, recoveryEnvelope } from "../usage/recovery-transfer";

export const STALE_MS = 30 * 60_000;
const providers = ["claude", "codex", "antigravity", "copilot", "devin", "gemini", "kimi", "meta", "xai"];
export type Account = {
  id: string; provider: string; auth_index?: string; account_type?: string; disabled?: boolean; priority?: number | null;
  status?: string; status_message?: unknown; requires_sign_in?: boolean; access_token_expires_at?: unknown;
  unavailable?: boolean; adopted_at?: unknown; quota?: Credential["quota"]; email?: unknown; last_inference_verified_at?: unknown;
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
export function storedFull(state: unknown, now: number) {
  // The controller may save a new reading after this check started.
  const meters = Object.entries(recoveryEnvelope(state, now + 60_000));
  return new Set(meters.filter(([, { weekly }]) => weekly && weekFull({ signals: {
    "anthropic-ratelimit-unified-7d-utilization": String(weekly.utilization),
    "anthropic-ratelimit-unified-7d-reset": String(weekly.reset / 1000),
  } }, now)).map(([label]) => label));
}

/** The provider wants a new sign-in. Older hubs have no requires_sign_in; they only report the refusal. */
export function needsSignIn(f: Account) {
  const message = typeof f.status_message === "string" ? f.status_message : "";
  return f.requires_sign_in === true || (f.status === "error" && /\b401\b|unauthorized/i.test(message));
}
export const isOff = (f: Account) => !!f.disabled || f.status === "disabled";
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

/** Labels, dates, numbers and the account's own plain email. The email reaches the inbox, so the owner knows which account
 * to sign in; the log's redactor still removes it there. The hub's own text never reaches either. */
export function troubles(files: unknown[], now: number, full: Set<string>): { found: Trouble[]; malformed: number } {
  const accounts = files.filter(valid);
  const live = accounts.filter(f => !isOff(f));
  // Before its first reading, an account's silence counts from when the hub loaded it.
  const age = (f: Account) => {
    const seen = date(f.quota?.observed_at);
    return now - (Number.isFinite(seen) ? seen : date(f.adopted_at));
  };
  // A request served after this check started reads as slightly in the future; anything later is a bad date.
  const reading = (f: Account) => {
    const ago = now - date(f.quota?.observed_at);
    return ago > -60_000 && ago <= 5 * 60_000;
  };
  const found: Trouble[] = [];
  for (const f of live) {
    const label = accountLabel(f), email = accountEmail(f.email);
    const provider = providers.includes(f.provider) ? f.provider : "other";
    const name = provider + " " + label;
    const shown = email ? email + " (" + provider + " " + shortId(f, accounts) + ")" : name;
    const priority = "Hub priority " + (Number.isFinite(f.priority) ? f.priority : 0) + ".";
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
    // Quota is read from served requests, so silence means trouble only while another Claude account is being read.
    const busy = live.some(o => o !== f && claude(o) && reading(o));
    // Negated, so an account with no usable date at all counts as stale too.
    // Routing sends nothing to an account whose week is used up, so its silence is expected until the reset.
    // A restarted hub has no reading until it serves the account again, so then our own stored one decides.
    const expected = weekFull(f.quota, now) || (!Number.isFinite(date(f.quota?.observed_at)) && full.has(label));
    if (claude(f) && busy && !(age(f) <= STALE_MS) && !expected) {
      const silence = Number.isFinite(age(f)) ? "No reading for " + Math.floor(age(f) / 60_000) + " minutes" : "No reading";
      found.push({ id: "stale " + name, email, title: "ACCOUNT STALE: " + shown, details: [
        silence + " while another Claude account is in use. " + priority,
        "It may be refused, or routing may simply not use it.",
      ] });
    }
  }
  return { found, malformed: files.length - accounts.length };
}
