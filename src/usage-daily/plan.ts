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
// The same guard covers the two Claude labels that left the legacy row: Agent SDK runs that named no app (entrypoint
// sdk-ts, now `claude / agent-sdk`) and runs T3 stamped itself (entrypoint t3-code, now client `t3-stamped`). Before,
// both rolled up as client `t3-code` under harness `t3` (or `claude`, from the old shipper). The family is keyed without
// the client. Besides the family-wide check, every label that already stood apart (native Antigravity, agent-sdk,
// t3-stamped) is checked on its own, so one label's growth can never fund another's loss or disappearance.
//
// Work in T3's newer worktrees used to be stored under a project called `Gits`; the same events now roll up under their
// real repos. Judged per project, a stored `Gits` family would only ever lose, so it would be held while its
// tokens were published again under the repo. So a stored `Gits` family and the families its own events went to (same
// machine, day and model) are decided as one unit, always under the guard above: they all move or all stay. Inside it,
// - the stored `Gits` counters are compared only with what those same events hold now (`fromGits`), never with other
//   usage in the repos they joined;
// - each of those repos must keep its stored counters without the tokens that arrived from `Gits`.
// A family none of those events went to is judged alone, as before.
import { counterDrops, DAILY_COUNTERS, dailyRowKey, isActiveDailyRow, type UsageDailyRow } from "./types";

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
  /** For each computed row, the part of its counters whose events used to be filed under `Gits`. Rows without any are left out. */
  fromGits: readonly UsageDailyRow[];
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

/** The legacy generic T3 row: client `t3-code` under harness `t3`, or `claude` from the old shipper. */
const isGeneric = (r: UsageDailyRow) => r.client === "t3-code" && (r.harness === "t3" || r.harness === "claude");
/** Labels that left the generic T3 row, including Codex files with a T3 Code originator. */
const isNewLabel = (r: UsageDailyRow) =>
  (r.client === "t3-code" && (r.harness === "antigravity" || r.harness === "codex")) || (r.client === "agent-sdk" && r.harness === "claude")
  || (r.client === "t3-stamped" && (r.harness === "t3" || r.harness === "claude"));
const labelOf = (r: UsageDailyRow) => `${r.harness}/${r.client}`;
const isT3 = (r: UsageDailyRow) => isNewLabel(r) || isGeneric(r);
const isGits = (r: UsageDailyRow) => r.project.toLowerCase() === "gits";
/** The unit that moves a stored `Gits` family: one per machine, day and model. */
const gitsUnitOf = (r: UsageDailyRow) => `${r.machine}\0${r.day}\0${r.model}`;
const projectFamilyOf = (r: UsageDailyRow) => `${r.machine}\0${r.day}\0${r.project}\0${r.model}`;

export function planRollupWrites(input: RollupPlanInput): RollupPlan {
  const stored = [...input.existing].filter((r) => isActiveDailyRow(r) && input.owned(r));
  const storedGits = stored.filter((r) => isT3(r) && isGits(r));
  const gitsUnits = new Set(storedGits.map(gitsUnitOf));
  const arrivals = input.fromGits.filter((r) => isT3(r) && gitsUnits.has(gitsUnitOf(r)));
  const joined = new Map([...storedGits, ...arrivals].map((r) => [projectFamilyOf(r), gitsUnitOf(r)]));
  /** The family a T3 row is decided with, or null outside the generic T3 row and the labels that left it. */
  const familyOf = (r: UsageDailyRow): string | null =>
    isT3(r) ? joined.get(projectFamilyOf(r)) ?? projectFamilyOf(r) : null;
  // Families the new label touches: a native row recomputed now, or one stored by an earlier run. Every `Gits` unit too.
  // A legacy T3 row can lose its entire raw history. Guard it even when no new label survives to trigger a move.
  const touched = new Set<string>(gitsUnits);
  for (const r of stored) if (r.harness === "t3" && isGeneric(r)) touched.add(familyOf(r)!);
  for (const r of [...input.computed, ...stored]) {
    if (isNewLabel(r)) {
      const f = familyOf(r);
      if (f) touched.add(f);
    }
  }
  const byFamily = (rows: readonly UsageDailyRow[], f: string) => rows.filter((r) => familyOf(r) === f);

  // No counter may drop for the family, nor for any label that already stood apart, each on its own: generic T3 growth
  // must not fund a native loss, and neither may another separated label's growth (#307 R1-1).
  const separated = (rows: readonly UsageDailyRow[]) => rows.filter(isNewLabel);
  const lowers = (old: readonly UsageDailyRow[], next: readonly UsageDailyRow[]) =>
    counterDrops(old, next, () => "").length > 0 || counterDrops(separated(old), separated(next), labelOf).length > 0;
  const arrived = new Map(arrivals.map((r) => [dailyRowKey(r), r]));
  /** A recomputed row without the tokens that arrived from `Gits`. */
  const own = (r: UsageDailyRow): UsageDailyRow => {
    const gits = arrived.get(dailyRowKey(r));
    return gits ? { ...r, ...Object.fromEntries(DAILY_COUNTERS.map((c) => [c, r[c] - gits[c]])) } : r;
  };
  const gitsUnitLowers = (unit: string, old: readonly UsageDailyRow[], next: readonly UsageDailyRow[]) =>
    lowers(old.filter(isGits), arrivals.filter((r) => gitsUnitOf(r) === unit))
    || [...new Set(old.filter((r) => !isGits(r)).map((r) => r.project))].some((project) =>
      lowers(old.filter((r) => r.project === project), next.filter((r) => r.project === project).map(own)));

  const held = new Map<string, HeldGroup>();
  for (const f of [...touched].sort()) {
    const old = byFamily(stored, f), next = byFamily(input.computed, f);
    const sample = old.find(isGits) ?? old[0] ?? next[0]!;
    const reason: HoldReason | null =
      old.some((r) => isGeneric(r) && r.source !== "rollup") ? "unverified-source"
        : old.length > 0 && sample.day < input.retainedFromDay ? "near-expiry"
          : (gitsUnits.has(f) ? gitsUnitLowers(f, old, next) : lowers(old, next)) ? "would-lower"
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
