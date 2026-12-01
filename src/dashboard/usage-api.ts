import type { ResetEntry } from "../fable/reset-ledger";

/** GET /api/usage: one small, stable read for menu-bar apps (BrainBar), from the same readings the pages use.
 * Percentages are USED (0–100), as in the M4's usage.json. A value never read is null, never 0. Fixed ids only. */
export const USAGE_SCHEMA = 1;
const LABS = ["codex", "cursor", "antigravity", "kiro"] as const;
const POOLS = ["gemini", "other"] as const;
const FIVE_HOURS = 5 * 3_600_000, WEEK = 7 * 86_400_000;

type Meter = { pct?: number | null; reset_at?: string | null; observed_at?: string | null; state?: string } | undefined;
type Account = { label: string; role?: string; weekly?: Meter; fable?: Meter };
type Burn = { label: string; weekly?: { pace_24h?: { empty_at?: string | null } | null } };
type Vendor = { pct?: number | null; resets_at?: string | null; observed_at?: string | null; stale?: boolean;
  windows?: { id: string; pct: number; resets_at: string | null }[] | null };
type HandPool = { weekly_left: number; five_hour_left: number; weekly_resets_at?: string; five_hour_resets_at?: string };
export type UsageInput = {
  now: number;
  accounts: Account[] | null;
  burn: Burn[] | null;
  /** Label → the account's reset ledger entry (already read through readResets). */
  resets: Map<string, ResetEntry | undefined>;
  routing: { mode?: string; applied?: string } | null;
  vendors: Record<string, Vendor> | null;
  hand: { read_at: string; pools: Record<typeof POOLS[number], HandPool> } | null;
};

const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : null;
const iso = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null;

function meter(m: Meter) {
  // "fresh" and "held" (unchanged, with no request since) are current readings; anything else is stale.
  const stale = m?.state !== "fresh" && m?.state !== "held";
  return { used_pct: stale ? null : num(m?.pct), resets_at: iso(m?.reset_at), read_at: iso(m?.observed_at), stale };
}

/** A count is a fact only when confirmed (as the Routing page's resetFact); after its expiry it is 0. */
function resets(r: ResetEntry | undefined, now: number) {
  if (!r) return null;
  const exp = iso(r.expiresAt);
  const expired = exp !== null && Date.parse(exp) <= now;
  const left = r.confirmedByEtan === true && num(r.left) !== null ? (expired ? 0 : Math.max(0, Math.floor(r.left!)))
    : r.left === null && r.confirmedZero === true ? 0 : null;
  const kind = r.kind === "fable" || r.kind === "weekly" ? r.kind : "unknown";
  return { left, kind, expires_at: exp, checked_at: iso(r.checkedAt) };
}

/** A hand-read window counts until its own length has passed (5 h, 7 d) or its entered reset, whichever is first. */
function handPool(id: typeof POOLS[number], p: HandPool, readAt: number, now: number) {
  const window = (left: number, length: number, reset?: string) => {
    const at = reset ? Date.parse(reset) : NaN;
    return { left, ends: Math.min(readAt + length, Number.isFinite(at) ? at : Infinity), reset: Number.isFinite(at) ? at : null };
  };
  const live = [window(p.five_hour_left, FIVE_HOURS, p.five_hour_resets_at), window(p.weekly_left, WEEK, p.weekly_resets_at)]
    .filter(w => w.ends > now);
  if (!live.length) return { id, used_pct: 0, resets_at: null };
  const tight = live.reduce((a, b) => b.left < a.left ? b : a);
  return { id, used_pct: 100 - tight.left, resets_at: tight.reset === null ? null : new Date(tight.reset).toISOString() };
}

function lab(id: typeof LABS[number], v: Vendor | undefined, hand: UsageInput["hand"], now: number) {
  const live = v && v.stale === false && num(v.pct) !== null;
  if (live) return { id, used_pct: num(v.pct), resets_at: iso(v.resets_at), read_at: iso(v.observed_at), stale: false,
    source: "live" as const, pools: (v.windows ?? []).filter(w => (POOLS as readonly string[]).includes(w.id))
      .map(w => ({ id: w.id, used_pct: num(w.pct), resets_at: iso(w.resets_at) })) };
  const readAt = hand ? Date.parse(hand.read_at) : NaN;
  if (id === "antigravity" && hand && Number.isFinite(readAt)) {
    const pools = POOLS.map(p => handPool(p, hand.pools[p], readAt, now));
    const tight = pools.reduce((a, b) => b.used_pct > a.used_pct ? b : a);
    return { id, used_pct: tight.used_pct, resets_at: tight.resets_at, read_at: new Date(readAt).toISOString(),
      // A hand reading is stale once every window in it has run its length.
      stale: now >= readAt + WEEK, source: "hand" as const, pools };
  }
  return { id, used_pct: null, resets_at: null, read_at: v ? iso(v.observed_at) : null, stale: true, source: null, pools: [] };
}

export function usageSummary(i: UsageInput) {
  return {
    schema: USAGE_SCHEMA,
    as_of: new Date(i.now).toISOString(),
    claude: i.accounts?.map(a => ({
      account: a.label,
      role: a.role === "fable" ? "fable-first" : a.role === "other" ? "other-first" : null,
      weekly: meter(a.weekly),
      fable: meter(a.fable),
      run_out_at: iso(i.burn?.find(b => b.label === a.label)?.weekly?.pace_24h?.empty_at),
      resets: resets(i.resets.get(a.label), i.now),
    })) ?? null,
    routing: i.routing ? { mode: i.routing.mode ?? null, applied: i.routing.applied ?? null } : null,
    labs: LABS.map(id => lab(id, i.vendors?.[id], i.hand, i.now)),
  };
}
