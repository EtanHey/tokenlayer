import { labelHash } from "../lib/hash";
import { weekFull } from "../steer/quota";
import type { Credential } from "../steer/types";
import { claude, recoveryEnvelope } from "../usage/recovery-transfer";

export const STALE_MS = 30 * 60_000;
const providers = ["claude", "codex", "antigravity", "copilot", "devin", "gemini", "kimi", "meta", "xai"];
type Account = {
  id: string; provider: string; auth_index?: string; account_type?: string; disabled?: boolean; priority?: number | null;
  status?: string; status_message?: unknown; requires_sign_in?: boolean; access_token_expires_at?: unknown;
  unavailable?: boolean; adopted_at?: unknown; quota?: Credential["quota"];
};
export type Trouble = { id: string; title: string; details: string[] };

function valid(f: unknown): f is Account {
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

/** Labels, dates and numbers only: the hub's own text and the account email never reach the log or inbox. */
export function troubles(files: unknown[], now: number, full: Set<string>): { found: Trouble[]; malformed: number } {
  const accounts = files.filter(valid);
  const live = accounts.filter(f => !f.disabled && f.status !== "disabled");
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
    const label = labelHash(f.auth_index || f.id);
    const name = (providers.includes(f.provider) ? f.provider : "other") + " " + label;
    const priority = "Hub priority " + (Number.isFinite(f.priority) ? f.priority : 0) + ".";
    // Older hubs have no requires_sign_in; they only report the refusal.
    const message = typeof f.status_message === "string" ? f.status_message : "";
    if (f.requires_sign_in === true || (f.status === "error" && /\b401\b|unauthorized/i.test(message))) {
      const expiry = date(f.access_token_expires_at);
      // When only the renewal is refused, the hub keeps using the account until its token ends.
      // It routes nothing to an account in error or marked unavailable.
      const works = f.status !== "error" && !f.unavailable && expiry > now;
      const end = (options: Intl.DateTimeFormatOptions) =>
        new Date(expiry).toLocaleString("en-GB", { timeZone: "Asia/Jerusalem", ...options });
      found.push({ id: "sign-in " + name, title: "ACCOUNT NEEDS SIGN-IN: " + name, details: [
        ...(works ? ["The provider refused to renew this account's sign-in. Its sign-in still works until "
          + end({ weekday: "long" }) + " " + end({ hour: "2-digit", minute: "2-digit" }) + " Israel time, then the account stops. " + priority]
        : ["The provider refuses this account, so the hub sends it no requests. " + priority,
          ...(Number.isFinite(expiry) ? ["Its token expires or expired at " + new Date(expiry).toISOString() + "."] : [])]),
        "Only the owner can sign it in again, on the hub.",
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
      found.push({ id: "stale " + name, title: "ACCOUNT STALE: " + name, details: [
        silence + " while another Claude account is in use. " + priority,
        "It may be refused, or routing may simply not use it.",
      ] });
    }
  }
  return { found, malformed: files.length - accounts.length };
}
