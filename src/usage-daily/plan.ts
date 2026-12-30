// A coincidentally equal loss and gain can look like a project move, even during a T3 relabel.
// Compare each project's five counters together and each label that left generic T3 on its own.
// Only legacy Gits and its known destinations share a decision. An ambiguous loss elsewhere
// stays under its old key, even at the risk of double counting it. Other projects still publish.
import { DAILY_COUNTERS, dailyRowKey, isActiveDailyRow, type UsageDailyRow } from "./types";

export type HoldReason = "unverified-source" | "near-expiry" | "would-lower";
export type HeldGroup = {
  machine: string;
  day: string;
  client: string;
  project: string;
  model: string;
  reason: HoldReason;
  warning?: string;
};

export type RollupPlanInput = {
  /** Former credit for marked prefixes, grouped by the exact daily key. */
  copied?: readonly UsageDailyRow[];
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
const unitOf = (r: UsageDailyRow) => `${r.machine}\0${r.day}\0${r.model}`;
const unitLabel = (r: UsageDailyRow) => `${unitOf(r)}\0${labelOf(r)}`;
const projectFamilyOf = (r: UsageDailyRow) => `${r.machine}\0${r.day}\0${r.project}\0${r.model}`;

function groupBy<T>(rows: Iterable<T>, key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const group = groups.get(k);
    if (group) group.push(row);
    else groups.set(k, [row]);
  }
  return groups;
}

type Change = { row: UsageDailyRow; family: string; delta: number[] };
const loses = (change: Change) => change.delta.some(n => n < 0);
const unknown = (r: UsageDailyRow) => r.project === "(other)" || isGits(r);

/** A generic T3 row can split into native labels, but one native label cannot pay for another's loss. */
function lowers(changes: Change[]) {
  if (changes.some(c => isNewLabel(c.row) && loses(c))) return true;
  for (const project of groupBy(changes, c => c.row.project).values()) {
    if (DAILY_COUNTERS.some((_, i) => project.reduce((sum, c) => sum + c.delta[i]!, 0) < 0)) return true;
  }
  return false;
}

export function planRollupWrites(input: RollupPlanInput): RollupPlan {
  const stored = [...input.existing].filter(r => isActiveDailyRow(r) && input.owned(r));
  const computed = new Set(input.computed.map(dailyRowKey));
  // A backfilled stamp or SDK label has its own key. Keep it out of the legacy Gits migration
  // on both sides, even when another label on the same day still has to migrate.
  const separate = new Set(stored.filter(r => isGits(r) && r.source !== "rollup" &&
    (r.client === "t3-stamped" || r.client === "agent-sdk")).map(unitLabel));
  const migrates = (r: UsageDailyRow) => isT3(r) && !separate.has(unitLabel(r));
  const gits = new Set(stored.filter(r => isGits(r) && migrates(r)).map(unitOf));
  const arrivals = input.fromGits.filter(r => migrates(r) && gits.has(unitOf(r)));
  const joined = new Set(arrivals.map(projectFamilyOf));
  const familyOf = (r: UsageDailyRow) => {
    if (!isT3(r) || (isGits(r) && separate.has(unitLabel(r)))) return dailyRowKey(r);
    return (isGits(r) && gits.has(unitOf(r))) || joined.has(projectFamilyOf(r)) ? unitOf(r) : projectFamilyOf(r);
  };

  // Compare known Gits arrivals under their former project. They must cover the old Gits counters
  // without other use in the repos they joined, and vice versa. Never change the rows being published.
  const changes = new Map<string, Change>();
  const add = (row: UsageDailyRow, sign: number) => {
    const key = dailyRowKey(isGits(row) && migrates(row) ? { ...row, project: "Gits" } : row);
    const change = changes.get(key) ?? { row, family: familyOf(row), delta: DAILY_COUNTERS.map(() => 0) };
    DAILY_COUNTERS.forEach((c, i) => { change.delta[i]! += sign * row[c]; });
    changes.set(key, change);
  };
  for (const r of stored) add(r, -1);
  for (const r of input.computed) add(r, 1);
  for (const r of arrivals) {
    add(r, -1);
    add({ ...r, project: "Gits" }, 1);
  }

  const families = groupBy(changes.values(), c => c.family);
  const held = new Map<string, HoldReason>();
  const balancedRelabels = new Set<string>();
  for (const [f, old] of groupBy(stored, familyOf)) {
    const r = old[0]!;
    const own = families.get(f)!;
    if (!isT3(r) && (r.source === "rollup" || computed.has(dailyRowKey(r)))) continue;
    // A legacy T3 row can lose its entire raw history. Guard it even when no new label survives to trigger a move.
    if (isT3(r) && !gits.has(f) && !old.some(o => o.harness === "t3" && isGeneric(o)) &&
      !own.some(c => isNewLabel(c.row)) &&
      old.every(o => o.source === "rollup" || computed.has(dailyRowKey(o)))) continue;
    if (old.some(o => o.source !== "rollup" && (isGeneric(o) || !computed.has(dailyRowKey(o))))) held.set(f, "unverified-source");
    else if (r.day < input.retainedFromDay) held.set(f, "near-expiry");
    else if (lowers(own)) held.set(f, "would-lower");
    else if (own.some(loses)) balancedRelabels.add(f);
  }

  // Only release a loss against an independently publishable destination. Other gains never inherit a hold.
  const unverified = new Set<string>();
  const ambiguousRelabels = new Set<string>();
  const moved = new Map<Change, string>();
  const labels = groupBy(changes.values(), c => unitLabel(c.row));
  const t3Units = groupBy([...changes.values()].filter(c => isT3(c.row)), c => unitOf(c.row));
  for (const group of labels.values()) {
    const losses = group.filter(loses);
    if (losses.length !== 1) continue;
    const loss = losses[0]!;
    // A native gain can already be paying for a native loss. Only widen the search
    // for a lone generic loss, and never let a new label fund another new label.
    const unit = t3Units.get(unitOf(loss.row));
    let candidates = group;
    let delta = loss.delta;
    if (isGeneric(loss.row) && loss.row.source === "rollup" && unit?.filter(loses).length === 1) {
      candidates = [...group, ...unit.filter(c => isNewLabel(c.row))];
      // Usage relabelled in place has already covered part of the generic loss.
      const local = unit.filter(c => c.row.project === loss.row.project);
      delta = DAILY_COUNTERS.map((_, i) => Math.min(0, local.reduce((sum, c) => sum + c.delta[i]!, 0)));
    }
    const gains = candidates.filter(c => c.family !== loss.family && c.delta.some((n, i) => n > 0 && delta[i]! < 0));
    const exact = gains.filter(c => c.delta.every((n, i) => n === -delta[i]!));
    const match = exact.length === 1 ? exact[0] : gains.length === 1 ? gains[0] : undefined;
    if (!match || held.has(match.family)) continue;
    if (loss.row.source !== "rollup") {
      if (exact.length === 1 && !computed.has(dailyRowKey(loss.row))) {
        unverified.add(dailyRowKey(match.row)).add(dailyRowKey(loss.row));
        if (balancedRelabels.has(match.family)) ambiguousRelabels.add(match.family);
      }
      continue;
    }
    if (exact.length === 1 || ((unknown(loss.row) || unknown(match.row)) &&
      match.delta.every((n, i) => n + delta[i]! >= 0))) moved.set(loss, match.family);
  }

  // Check local balances without withheld twins, assuming recorded moves can land.
  const copies = new Map(input.copied?.map(r => [dailyRowKey(r), r]));
  const explained = (c: Change) => {
    const copy = copies.get(dailyRowKey(c.row));
    return copy && DAILY_COUNTERS.every((k, i) => c.delta[i]! + copy[k] >= 0);
  };
  for (const f of ambiguousRelabels) held.set(f, "would-lower");
  for (const [f, reason] of held) {
    if (reason !== "would-lower") continue;
    const remaining = families.get(f)!.filter(c => !moved.has(c) && !unverified.has(dailyRowKey(c.row)));
    // Never use spare copy credit to cover another label, project or counter.
    if (!lowers(remaining) || (!ambiguousRelabels.has(f) && remaining.filter(loses).every(explained))) held.delete(f);
  }

  // A newly held destination must keep every sender, even one skipped above
  // or balanced by another move. Map iteration visits those senders in turn.
  if (ambiguousRelabels.size && moved.size) {
    const incoming = groupBy(moved, ([, destination]) => destination);
    for (const destination of held.keys()) {
      for (const [loss] of incoming.get(destination) ?? []) {
        if (!held.has(loss.family)) held.set(loss.family, "would-lower");
      }
    }
  }

  const owned = new Set(stored.map(dailyRowKey));
  const report: HeldGroup[] = [];
  for (const [f, reason] of held) {
    const own = families.get(f)!;
    const losses = own.filter(c => loses(c) && !unverified.has(dailyRowKey(c.row)));
    const { machine, day, client, project, model } = (own.find(c => isGits(c.row)) ?? losses[0] ?? own[0]!).row;
    const item: HeldGroup = { machine, day, client, project, model, reason };
    const warnings = losses.flatMap(c => {
      // A retained backfill can duplicate a local relabel even if nothing was published.
      const ambiguous = ambiguousRelabels.has(f);
      const split = isGeneric(c.row) && (ambiguous || own.some(d => isNewLabel(d.row)));
      if (isGeneric(c.row) && !ambiguous && !t3Units.get(unitOf(c.row))?.some(d => {
        const key = dailyRowKey(d.row);
        // A later hold preserves a previously published row in another project.
        return computed.has(key) && !unverified.has(key) &&
          (!held.has(d.family) || (d.row.project !== c.row.project && owned.has(key)));
      })) return [];
      const size = c.delta.reduce((sum, n, i) => DAILY_COUNTERS[i] === "reasoning_tokens" ? sum : sum + Math.max(0, -n), 0);
      const where = c.row.project === project ? "" : `project=${c.row.project} `;
      const count = size || -c.delta[DAILY_COUNTERS.indexOf("reasoning_tokens")]!;
      return `${where}${count}${size ? "" : " reasoning"} token${count === 1 ? "" : "s"} ${split ? "kept, some may be counted twice" : "may be counted twice"}`;
    });
    if (warnings.length) item.warning = warnings.join(", ");
    report.push(item);
  }

  const withheld = (r: UsageDailyRow) => held.has(familyOf(r)) || unverified.has(dailyRowKey(r));
  return {
    rows: input.computed.filter(r => !withheld(r)),
    tombstone: r => r.source === "rollup" && owned.has(dailyRowKey(r)) && !withheld(r),
    held: report,
  };
}
