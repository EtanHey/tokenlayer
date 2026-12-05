// Which recomputed rows the rollup publishes and which stored rows it supersedes. Pure: rollup.ts does the I/O.
//
// Outside T3 the rollup keeps its usual behaviour: it publishes every recomputed key and supersedes stored keys it wrote
// itself. Inside T3, a native Antigravity transcript now rolls up as harness `antigravity` where it used to be folded
// into harness `t3` with the same machine, day, client, project and model (one "T3 family"). Moving a stored family to
// the new labels is allowed only when the stored rows provably came from the events being recomputed:
// - every stored row in the family was written by the rollup itself, not by a file backfill (whose generic T3
//   contribution cannot be told apart from the native one);
// - the day is inside session_events' retention, so none of its events can have expired;
// - no token counter of the family, or of its native part alone, would go down.
// Otherwise the family is held: its stored rows stay exactly as they are (still counted, under their old labels), none of
// its recomputed rows are published (so the native twin never counts twice), and the hold is reported. Every other key,
// on the same day or not, is published as usual.
//
// The same guard covers Claude Agent SDK runs that named no app (entrypoint sdk-ts): they used to roll up as harness
// `t3`, client `t3-code`, and now roll up as harness `claude`, client `agent-sdk`. Their family is the same T3 family,
// keyed without the client, and agent-sdk rows count as its new-label part.
import { counterDrops, dailyRowKey, isActiveDailyRow, type UsageDailyRow } from "./types";

export type HoldReason = "unverified-source" | "near-expiry" | "would-lower";
export type HeldGroup = {
  machine: string;
  day: string;
  client: string;
  project: string;
  model: string;
  reason: HoldReason;
};

export type RollupPlanInput = {
  /** Rows the rollup recomputed from session_events, all on days it owns. */
  computed: readonly UsageDailyRow[];
  /** Stored usage_daily FINAL rows over the refreshed range. */
  existing: Iterable<UsageDailyRow>;
  /** Whether the rollup owns this stored row's day (live floor and window). */
  owned: (r: UsageDailyRow) => boolean;
  /** Earliest Israel day whose session_events cannot have expired yet. */
  retainedFromDay: string;
};

export type RollupPlan = {
  rows: UsageDailyRow[];
  tombstone: (prev: UsageDailyRow) => boolean;
  held: HeldGroup[];
};

/** A row under one of the labels that left the generic T3 row: native T3 Antigravity, or an Agent SDK run. */
const isNewLabel = (r: UsageDailyRow) =>
  (r.client === "t3-code" && r.harness === "antigravity") || (r.client === "agent-sdk" && r.harness === "claude");
/** The T3 family a row belongs to, or null outside the generic T3 row and the labels that left it. */
function familyOf(r: UsageDailyRow): string | null {
  if (!isNewLabel(r) && !(r.client === "t3-code" && r.harness === "t3")) return null;
  return `${r.machine}\0${r.day}\0${r.project}\0${r.model}`;
}

export function planRollupWrites(input: RollupPlanInput): RollupPlan {
  const stored = [...input.existing].filter((r) => isActiveDailyRow(r) && input.owned(r));
  // Families the new label touches: a native row recomputed now, or one stored by an earlier run.
  const touched = new Set<string>();
  for (const r of [...input.computed, ...stored]) {
    if (isNewLabel(r)) {
      const f = familyOf(r);
      if (f) touched.add(f);
    }
  }
  const byFamily = (rows: readonly UsageDailyRow[], f: string) => rows.filter((r) => familyOf(r) === f);

  // No counter may drop for the family, nor for its native part alone (generic T3 growth must not fund a native loss).
  const native = (rows: readonly UsageDailyRow[]) => rows.filter(isNewLabel);
  const lowers = (old: readonly UsageDailyRow[], next: readonly UsageDailyRow[]) =>
    counterDrops(old, next, () => "").length > 0 || counterDrops(native(old), native(next), () => "").length > 0;

  const held = new Map<string, HeldGroup>();
  for (const f of [...touched].sort()) {
    const old = byFamily(stored, f), next = byFamily(input.computed, f);
    const sample = old[0] ?? next[0]!;
    const reason: HoldReason | null =
      old.some((r) => r.harness === "t3" && r.source !== "rollup") ? "unverified-source"
        : old.length > 0 && sample.day < input.retainedFromDay ? "near-expiry"
          : lowers(old, next) ? "would-lower"
            : null;
    if (reason) {
      const { machine, day, client, project, model } = sample;
      held.set(f, { machine, day, client, project, model, reason });
    }
  }
  const isHeld = (r: UsageDailyRow) => {
    const f = familyOf(r);
    return f !== null && held.has(f);
  };
  const migrating = (r: UsageDailyRow) => {
    const f = familyOf(r);
    return f !== null && touched.has(f) && !held.has(f);
  };
  const ownedKeys = new Set(stored.map(dailyRowKey));
  return {
    rows: input.computed.filter((r) => !isHeld(r)),
    // A migrating family's stored keys are all rollup-written; elsewhere only rollup-written keys are superseded.
    tombstone: (prev) => ownedKeys.has(dailyRowKey(prev)) && !isHeld(prev) && (prev.source === "rollup" || migrating(prev)),
    held: [...held.values()],
  };
}
