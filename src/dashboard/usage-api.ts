import type { ResetEntry } from "../fable/reset-ledger";
import type { AgyFile } from "../usage/agy-quota";
import { VENDOR_LIMITS, VENDOR_NAMES } from "./vendors";

/** GET /api/usage: one small, stable read for menu-bar apps (BrainBar), from the same readings the pages use.
 * Percentages are USED (0–100), as in the M4's usage.json. A value never read is null, never 0. Fixed ids only. */
export const USAGE_SCHEMA = 1;
/** Fixed ids, so a client that indexes them keeps working. `kiro` stays as a retired entry: always null and stale,
 * `retired: true`; Kiro has no quota reading any more. `cursor` is the key; its name is Grok Build. */
const LABS = ["codex", "cursor", "antigravity", "kiro"] as const;
const RETIRED = { kiro: "Kiro" } as const;
const POOLS = ["gemini", "other"] as const;
const FIVE_HOURS = 5 * 3_600_000, WEEK = 7 * 86_400_000;

type Meter = { pct?: number | null; reset_at?: string | null; observed_at?: string | null; state?: string; basis?: "measured" | "inferred" | null } | undefined;
/** `key` is the reset ledger's key (email or credential id) and `credential` the hashed id, both from ONE hub read:
 * rows are joined by identity, never by display label (two accounts on one domain share a label). */
type Account = { label: string; key?: string; credential?: string; role?: string; weekly?: Meter; fable?: Meter };
type Burn = { credential?: string; weekly?: { pace_24h?: { run_out?: string | null } | null } };
type Vendor = { pct?: number | null; resets_at?: string | null; observed_at?: string | null; stale?: boolean;
  windows?: { id: string; pct: number; resets_at: string | null; kind?: string | null; window?: string | null }[] | null };
type HandPool = { weekly_left: number; five_hour_left: number; weekly_resets_at?: string; five_hour_resets_at?: string };
export type UsageInput = {
  now: number;
  accounts: Account[] | null;
  burn: Burn[] | null;
  /** Ledger key → the account's reset entry (already read through readResets). */
  resets: (key: string) => ResetEntry | undefined;
  routing: { mode?: string; applied?: string } | null;
  vendors: Record<string, Vendor> | null;
  hand: { read_at: string; pools: Record<typeof POOLS[number], HandPool> } | null;
  /** agy usage --json (docs/agy-quota.md); it wins while it is at most 30 minutes old. */
  agy?: AgyFile | null;
};
/** An automatic agy reading older than this gives way to the T3 cache or the hand reading (the card does the same). */
export const AGY_FRESH_MS = 30 * 60_000;

const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : null;
const iso = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null;

function meter(m: Meter) {
  // Inferred-full is current capacity inferred from a reset, with its original measurement time preserved.
  const stale = m?.state !== "fresh" && m?.state !== "held" && m?.state !== "inferred-full";
  return { basis:m?.basis ?? (m?.state === "inferred-full" ? "inferred" : m?.pct != null ? "measured" : null), inferred:m?.state === "inferred-full", left_pct:stale || num(m?.pct) === null ? null : 100 - m!.pct!, used_pct: stale ? null : num(m?.pct), resets_at: iso(m?.reset_at), read_at: iso(m?.observed_at), stale };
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
  const shown = (w: ReturnType<typeof window>): Window => ({ used_pct: w.ends > now ? 100 - w.left : null,
    resets_at: w.reset === null ? null : new Date(w.reset).toISOString() });
  // A window that has run out has reset since, but nobody has read it since, so its value is unknown.
  return poolOf(id, shown(window(p.weekly_left, WEEK, p.weekly_resets_at)), shown(window(p.five_hour_left, FIVE_HOURS, p.five_hour_resets_at)));
}

const used = (left: number) => Math.round((100 - left) * 1000) / 1000;
/** `off` (agy only): agy explicitly disabled this window; "weekly" = the weekly limit is used up. */
type Window = { used_pct: number | null; resets_at: string | null; off?: "weekly" | "unknown" };
/** The pool's own value is its tighter window that still applies. */
const poolOf = (id: string, weekly: Window, five_hour: Window) => {
  const tight = tightest([five_hour, weekly]);
  return { id, used_pct: tight?.used_pct ?? null, resets_at: tight?.resets_at ?? null, weekly, five_hour };
};

/** The one age rule for every reading of the M4 transfer, at the answer's own clock. The snapshot's `stale` flag was set
 * when the snapshot was taken, and stays as it was when the collector stops. A reading without a time is not current. */
function timely(v: Vendor | undefined, now: number) {
  const age = (now - Date.parse(v?.observed_at ?? "")) / 1000;
  return age <= VENDOR_LIMITS.reading_stale_s && age >= -VENDOR_LIMITS.future_tolerance_s;
}

/** The M4 transfer's Antigravity windows (T3 Code's own agy read) while that row is current: not marked stale, `timely`,
 * a percentage in 0–100 and a 5h or 7d window (overview.js `transferMeters`). */
function transferWindows(v: Vendor | undefined, now: number) {
  const obs = Date.parse(v?.observed_at ?? "");
  if (!v || v.stale || !Array.isArray(v.windows) || !timely(v, now)) return { obs, windows: [] };
  return { obs, windows: v.windows.filter(w => num(w.pct) !== null && w.pct >= 0 && w.pct <= 100 && (w.window === "5h" || w.window === "7d")) };
}

/** Both of agy's pools, each window taken from the same source the card picks (overview.js `agyState` / `pick`):
 * agy's own window while its read is under 30 minutes old and the window has a number (0 included) or an explicit off;
 * else the transfer's current window for that pool and window, when it is newer than agy's read or agy has nothing for
 * the window. A window past its refresh, an aged agy window and a window no source has are null: the summary reports
 * only current readings (the card shows an aged one with its age, and never counts it either). Each window keeps its
 * read time, so the pool and the lab carry the time and reset of the window that binds them. Null when there is no agy
 * file, or no window of either source is current. */
function agyLab(agy: AgyFile | null | undefined, v: Vendor | undefined, now: number) {
  const read = Date.parse(agy?.read_at ?? "");
  if (!agy || !Number.isFinite(read)) return null;
  const fresh = read <= now + 60_000 && now - read <= AGY_FRESH_MS && agy.pools.length > 0;
  const past = (at: string | null) => at !== null && Date.parse(at) <= now;
  const t = transferWindows(v, now);
  type Picked = Window & { at: number };
  const none = (resets_at: string | null = null): Picked => ({ used_pct: null, resets_at, at: NaN });
  const pick = (id: string, p: AgyFile["pools"][number] | undefined, key: "weekly" | "five_hour"): Picked => {
    const m = p?.[key];
    const reset = m ? iso(m.refreshes_at) : null;
    const off = m && "off" in m && !(m.off === "weekly" && past(iso(p!.weekly.refreshes_at))) ? m.off : null;
    const usable = !!m && (off !== null || (m.left_pct !== null && !past(reset)));
    const sent = t.windows.find(w => w.id === id && w.window === (key === "weekly" ? "7d" : "5h"));
    const current = sent && !past(iso(sent.resets_at));
    if (usable && fresh) return { used_pct: off ? null : used(m!.left_pct!), resets_at: reset, ...(off ? { off } : {}), at: read };
    if (current && (!usable || !(t.obs <= read))) return { used_pct: sent!.pct, resets_at: iso(sent!.resets_at), at: t.obs };
    // agy's own window that is aged, unreported or past its refresh; a reset transfer window; or nothing at all.
    return m ? none(reset) : sent && !(t.obs <= read) ? none(iso(sent.resets_at)) : none();
  };
  const pools = POOLS.flatMap(id => {
    const p = agy.pools.find(x => x.id === id);
    if (!p && !t.windows.some(w => w.id === id)) return [];
    const weekly = pick(id, p, "weekly"), five_hour = pick(id, p, "five_hour");
    const bind = tightest([five_hour, weekly]);
    const bare = ({ at: _, ...w }: Picked): Window => w;
    return [{ row: { id, used_pct: bind?.used_pct ?? null, resets_at: bind?.resets_at ?? null, weekly: bare(weekly), five_hour: bare(five_hour) },
      at: bind?.at ?? NaN }];
  });
  const tight = tightest(pools.map(p => ({ ...p, used_pct: p.row.used_pct, resets_at: p.row.resets_at })));
  return tight ? { id: "antigravity" as const, used_pct: tight.used_pct, resets_at: tight.resets_at,
    read_at: new Date(tight.at).toISOString(), stale: false, source: "live" as const, pools: pools.map(p => p.row) } : null;
}

/** The tightest pool that still holds a current value; null when none does. */
function tightest<P extends { used_pct: number | null; resets_at: string | null }>(pools: P[]) {
  // Preserve pool and five-hour precedence on ties unless only the other reset is known.
  return pools.filter(p => p.used_pct !== null).reduce<P | null>((a, b) =>
    a === null || b.used_pct! > a.used_pct! ||
    (b.used_pct === a.used_pct && a.resets_at === null && b.resets_at !== null) ? b : a, null);
}

/** Codex and Grok Build: every limit the provider reports, each with its own value (null once past its own reset, or
 * when the reading is not current). Additive: the lab's own fields are unchanged. */
function limitWindows(id: typeof LABS[number], v: Vendor | undefined, live: boolean, now: number) {
  if ((id !== "codex" && id !== "cursor") || !Array.isArray(v?.windows) || !v.windows.length) return {};
  return { windows: v.windows.map(w => {
    const resets_at = iso(w.resets_at);
    return { id: w.id, kind: w.kind ?? null, window: w.window ?? null,
      used_pct: live && !(resets_at !== null && Date.parse(resets_at) <= now) ? num(w.pct) : null, resets_at };
  }) };
}

function lab(id: typeof LABS[number], v: Vendor | undefined, hand: UsageInput["hand"], now: number, agy?: AgyFile | null) {
  if (id in RETIRED) return { id, used_pct: null, resets_at: null, read_at: null, stale: true, source: null, pools: [], retired: true };
  const automatic = id === "antigravity" ? agyLab(agy, v, now) : null;
  if (automatic) return automatic;
  // Every verdict uses ONE clock, `now` (the response's as_of): the snapshot reader judged freshness a moment earlier,
  // so a reset that fell between the two reads is re-checked here (R-261b).
  const past = (at: string | null) => at !== null && Date.parse(at) <= now;
  if (v && v.stale === false && num(v.pct) !== null && timely(v, now)) {
    const read_at = iso(v.observed_at);
    // One pool per fixed id. The transfer may carry both of a pool's windows (binding first); each goes to its own slot,
    // and the pool's value is its tighter window still current, as in agy's branch. A window past its own reset has
    // not been read since: its old percentage is not current (overview.js does the same).
    const shown = (w: NonNullable<Vendor["windows"]>[number] | undefined): Window => {
      const reset = iso(w?.resets_at);
      return { used_pct: !w || past(reset) ? null : num(w.pct), resets_at: w ? reset : null };
    };
    const pools = POOLS.flatMap(id => {
      const own = (v.windows ?? []).filter(w => w.id === id);
      if (!own.length) return [];
      const tight = tightest(own.map(shown));
      // With nothing current the pool keeps its binding window's own (passed) reset, as before.
      return [{ id, used_pct: tight?.used_pct ?? null, resets_at: tight ? tight.resets_at : iso(own[0].resets_at),
        weekly: shown(own.find(w => w.window === "7d")), five_hour: shown(own.find(w => w.window === "5h")) }];
    });
    if (pools.length) {
      const tight = tightest(pools);
      if (tight) return { id, used_pct: tight.used_pct, resets_at: tight.resets_at, read_at, stale: false, source: "live" as const, pools };
      // Every live pool has reset since its reading: fall through to the hand reading, else stale.
    } else {
      // Codex and Grok Build: a binding window that reset after the snapshot was read gives way to the tightest window
      // still current at `now` (the page does the same). With none current the reading is stale.
      // A missing reset stays current, but ranks below every known reset that passed the filter.
      const until = (w: { resets_at: string | null }, missing = Infinity) =>
        iso(w.resets_at) === null ? missing : Date.parse(w.resets_at!);
      const binding = !past(iso(v.resets_at)) ? { pct: num(v.pct), resets_at: iso(v.resets_at) }
        : (v.windows ?? []).filter(w => num(w.pct) !== null && until(w) > now).sort((a, b) => b.pct - a.pct || until(b, now) - until(a, now))
          .map(w => ({ pct: num(w.pct), resets_at: iso(w.resets_at) }))[0];
      if (binding) return { id, used_pct: binding.pct, resets_at: binding.resets_at, read_at, stale: false, source: "live" as const,
        pools, ...limitWindows(id, v, true, now) };
    }
  }
  const readAt = hand ? Date.parse(hand.read_at) : NaN;
  if (id === "antigravity" && hand && Number.isFinite(readAt)) {
    const pools = POOLS.map(p => handPool(p, hand.pools[p], readAt, now));
    const tight = tightest(pools);
    // Stale once no window in the reading is current any more.
    return { id, used_pct: tight?.used_pct ?? null, resets_at: tight?.resets_at ?? null, read_at: new Date(readAt).toISOString(),
      stale: tight === null, source: "hand" as const, pools };
  }
  return { id, used_pct: null, resets_at: null, read_at: v ? iso(v.observed_at) : null, stale: true, source: null, pools: [],
    ...limitWindows(id, v, false, now) };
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
      // "not before reset" (or no pace) is not a date, so it reads as null.
      run_out_at: a.credential ? iso(i.burn?.find(b => b.credential === a.credential)?.weekly?.pace_24h?.run_out) : null,
      resets: a.key === undefined ? null : resets(i.resets(a.key), i.now),
    })) ?? null,
    routing: i.routing ? { mode: i.routing.mode ?? null, applied: i.routing.applied ?? null } : null,
    labs: LABS.map(id => ({ name: id in RETIRED ? RETIRED[id as keyof typeof RETIRED] : VENDOR_NAMES[id as keyof typeof VENDOR_NAMES],
      ...lab(id, i.vendors?.[id], i.hand, i.now, i.agy) })),
  };
}
