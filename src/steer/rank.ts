import { quotaFacts } from "./quota";
import type { Credential } from "./types";

export interface Tiers {
  /** The single soonest-reset Max credential. */
  top: number;
  /** Every other Max credential, healthy or not (the selector skips unavailable ones itself). */
  normal: number;
  /** Claude API keys: Max API credits don't pay for Claude Code, so a key is never above the floor. */
  apiKey: number;
}

export const DEFAULT_TIERS: Tiers = { top: 100, normal: 50, apiKey: 0 };

export interface Assessment {
  kind: "max" | "api_key" | "other";
  healthy: boolean;
  /** Why the credential is not promotable (empty when healthy). */
  reason: string;
  /** Upcoming window resets in epoch ms; null when unknown or already passed. */
  reset5hMs: number | null;
  reset7dMs: number | null;
  util5h: number | null;
  util7d: number | null;
}

// Human-readable diagnostics stay with steering clients; the M4 usage writer imports quota facts only.
const REASONS = ["", "disabled", "error", "unavailable", "cooling down", "7d exhausted", "5h exhausted", "rejected"] as const;
export function assess(c: Credential, now: number): Assessment {
  const provider = (c.provider ?? c.type ?? "").trim().toLowerCase();
  const native = provider === "claude" && (c.account_type ?? "").trim().toLowerCase() === "oauth";
  const { block, ...base } = quotaFacts(c, now, native);
  if (provider !== "claude") return { kind: "other", healthy: false, reason: "not claude", ...base };
  if ((c.account_type ?? "").trim().toLowerCase() !== "oauth") return { kind: "api_key", healthy: false, reason: "api key", ...base };
  return { kind: "max", healthy: block === 0, reason: REASONS[block]!, ...base };
}

const later = (a: number | null, b: number | null) => (a ?? Infinity) - (b ?? Infinity);

/**
 * Target priority per Claude credential id (non-Claude credentials are absent, i.e. untouched).
 * The healthy Max credential whose week resets soonest (5h reset breaks ties) is alone at `top`;
 * one with no reset signal yet is never `top` (unknown is not soon) but stays at `normal`.
 */
export function rank(credentials: Credential[], now: number, opts: { tiers?: Tiers } = {}): Map<string, number> {
  const tiers = opts.tiers ?? DEFAULT_TIERS;
  const out = new Map<string, number>();
  const candidates: { id: string; a: Assessment }[] = [];
  for (const c of credentials) {
    const a = assess(c, now);
    if (a.kind === "other") continue;
    if (a.kind === "api_key") {
      out.set(c.id, tiers.apiKey);
      continue;
    }
    out.set(c.id, tiers.normal);
    if (a.healthy && (a.reset7dMs !== null || a.reset5hMs !== null)) candidates.push({ id: c.id, a });
  }
  candidates.sort((x, y) => later(x.a.reset7dMs, y.a.reset7dMs) || later(x.a.reset5hMs, y.a.reset5hMs) || x.id.localeCompare(y.id));
  if (candidates.length > 0) out.set(candidates[0].id, tiers.top);
  return out;
}
