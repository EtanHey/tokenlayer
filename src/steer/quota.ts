import type { Credential } from "./types";
import type { Observation } from "../fable/core";

const PREFIX = "anthropic-ratelimit-unified-";

function signalsOf(q: Credential["quota"]): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(q?.signals ?? {})) out.set(k.toLowerCase(), String(v).trim().toLowerCase());
  return out;
}

/** A representative status describes one window. Shared windows still block independently. */
function representsFable(s: Map<string, string>) {
  const claim = s.get(PREFIX + "representative-claim");
  if (claim === "7d_oi" || claim === "seven_day_oi" || claim === "seven_day_fable") return true;
  if (claim === "5h" || claim === "five_hour" || claim === "7d" || claim === "seven_day") return false;
  const week = s.get(PREFIX + "7d-status");
  return (week === "allowed" || week === "allowed_warning") && s.get(PREFIX + "7d_oi-status") === "rejected";
}

/** A refusal needs no utilization reading. An ordinary response need not carry this window. */
export function fableStatus(q: Credential["quota"], now: number) {
  const s = signalsOf(q);
  const scoped = representsFable(s);
  const status = s.get(PREFIX + "7d_oi-status") ?? (scoped ? s.get(PREFIX + "status") : undefined);
  const reset = num(s.get(PREFIX + "7d_oi-reset")) ?? (scoped ? num(s.get(PREFIX + "reset")) : null);
  return { q, status: reset !== null && reset * 1000 <= now ? undefined : status,
    resetMs: reset === null ? null : reset * 1000, at: Date.parse(q?.observed_at ?? "") };
}

export function fableQuota(c: Observation) {
  return Object.entries(c.model_quotas ?? {}).filter(([m]) => m.startsWith("claude-fable-"))
    .map(([, q]) => q).sort((a, b) => Date.parse(b.observed_at ?? "") - Date.parse(a.observed_at ?? ""))[0];
}

// The account wins ties. A percentage alone cannot rescind the other snapshot's refusal.
export function fableRefusal(c: Observation, now: number) {
  const latest = [c.quota, fableQuota(c)].map(q => fableStatus(q, now))
    .filter(q => q.status && q.at >= now - 300000 && q.at <= now + 60000)
    .sort((a, b) => b.at - a.at)[0];
  return latest?.status === "rejected" ? latest : undefined;
}

function num(v: string | undefined): number | null {
  if (v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function isFuture(ts: string | null | undefined, now: number, remainingSeconds = 0): boolean {
  const ms = Date.parse(ts ?? "");
  return Number.isFinite(ms) ? ms > now : remainingSeconds > 0;
}

interface Window {
  resetMs: number | null;
  util: number | null;
  /** The window says this credential is out of quota right now. */
  exhausted: boolean;
}

/** Read one unified window (`5h`, `7d`, or `""` for the representative one). A window whose reset has passed is stale. */
function window(s: Map<string, string>, name: string, now: number): Window {
  const p = name ? `${PREFIX}${name}-` : PREFIX;
  const resetSec = num(s.get(`${p}reset`));
  // Date ends 100 million days after the epoch. A later reset in seconds is unknown.
  const resetMs = resetSec === null || resetSec > 8.64e12 ? null : resetSec * 1000;
  const util = num(s.get(`${p}utilization`));
  if (resetMs !== null && resetMs <= now) return { resetMs: null, util: null, exhausted: false };
  const exhausted = s.get(`${p}status`)?.toLowerCase() === "rejected" || (util !== null && util >= 1);
  return { resetMs, util, exhausted };
}

/**
 * The last reading says the week is used up and its reset is still ahead. The hub keeps the last served reading,
 * which stops at 0.99 before the refusal. Steering keeps using `exhausted`, so it still routes at 0.99.
 */
export function weekFull(q: Credential["quota"], now: number) {
  const week = window(signalsOf(q), "7d", now);
  return week.resetMs !== null && (week.exhausted || (week.util !== null && week.util >= 0.99));
}

/** Shared quota facts for a credential. Block codes are private to the rank adapter; the writer needs only zero/nonzero. */
export function quotaFacts(c: Credential, now: number, check = true, checkWeekly = true) {
  const s = signalsOf(c.quota), h5 = window(s, "5h", now), d7 = window(s, "7d", now), unified = window(s, "", now);
  const status = check ? (c.status ?? "").trim().toLowerCase() : "";
  // Ordered exactly like the steering reason list: first blocker wins. No display strings enter the writer.
  const block = !check ? 0 : c.disabled || status === "disabled" ? 1
    : status === "error" ? 2
    : c.unavailable ? 3
    : isFuture(c.next_retry_after, now) || (c.cooldowns ?? []).some(cd =>
      isFuture(cd.retry_at, now, cd.remaining_seconds)) ? 4
    : checkWeekly && d7.exhausted ? 5 : h5.exhausted ? 6 : unified.exhausted && !representsFable(s) ? 7 : 0;
  return { reset5hMs: h5.resetMs, reset7dMs: d7.resetMs, util5h: h5.util, util7d: d7.util, block };
}

export function weekRefused(q: Credential["quota"], now: number) {
  const s = signalsOf(q), claim = s.get(PREFIX + "representative-claim");
  const direct = window(s, "7d", now), main = window(s, "", now);
  return direct.exhausted ? direct : (claim === "7d" || claim === "seven_day") && main.exhausted ? main : undefined;
}

/** A representative amount belongs only to the named window. Discard readings from a past reset. */
export function windowMeasurement(q: Credential["quota"], scoped: boolean, now: number) {
  const at = Date.parse(q?.observed_at ?? "");
  if (!(at > 0 && at <= now)) return;
  const s = signalsOf(q), claim = s.get(PREFIX + "representative-claim");
  const direct = window(s, scoped ? "7d_oi" : "7d", now);
  const matches = scoped ? representsFable(s) : claim === "7d" || claim === "seven_day";
  const { util, resetMs } = direct.util === null && matches ? window(s, "", now) : direct;
  if (util !== null && util >= 0 && util <= 1) return { utilization: util, observedAt: at, reset: resetMs };
}

/** The usage writer runs these readers on the hub. */
export const headerReaders = () =>
  [`const PREFIX=${JSON.stringify(PREFIX)}`, signalsOf, representsFable, fableStatus, fableQuota, fableRefusal,
    num, isFuture, window, quotaFacts, weekRefused, windowMeasurement].join("\n");
