// Which recomputed rows the rollup publishes and which stored rows it supersedes. Pure: rollup.ts does the I/O.
//
// Outside T3 only a move from an unverified source needs a hold. Inside T3, a native Antigravity transcript
// now rolls up as harness `antigravity` where it used to be folded
// into harness `t3` with the same machine, day, client, project and model (one "T3 family"). Moving a stored family to
// the new labels is allowed only when the stored rows provably came from the events being recomputed:
// - the rollup wrote the generic T3 row and any row that moves projects. A native row can refresh in place;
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
// A folder can also disappear or come back when an earlier line leaves or enters the read. Match the resulting
// changes by label, after accounting for known Gits arrivals. Keep both ends together even when another guard fires.
import { counterDrops, DAILY_COUNTERS, dailyRowKey, isActiveDailyRow, type DailyCounter, type UsageDailyRow } from "./types";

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
/** A row under one of the labels that left the generic T3 row: native T3 Antigravity, an Agent SDK run, a T3 stamp. */
const isNewLabel = (r: UsageDailyRow) =>
  (r.client === "t3-code" && r.harness === "antigravity") || (r.client === "agent-sdk" && r.harness === "claude")
  || (r.client === "t3-stamped" && (r.harness === "t3" || r.harness === "claude"));
const labelOf = (r: UsageDailyRow) => `${r.harness}/${r.client}`;
const isT3 = (r: UsageDailyRow) => isNewLabel(r) || isGeneric(r);
const isGits = (r: UsageDailyRow) => r.project.toLowerCase() === "gits";
const unitOf = (r: UsageDailyRow) => `${r.machine}\0${r.day}\0${r.model}`;
const projectFamilyOf = (r: UsageDailyRow) => `${r.machine}\0${r.day}\0${r.project}\0${r.model}`;

type Change = {
  family: string;
  old?: UsageDailyRow;
  next?: UsageDailyRow;
};

const delta = (change: Change, counter: DailyCounter) =>
  (change.next?.[counter] ?? 0) - (change.old?.[counter] ?? 0);

function groupBy<T>(items: Iterable<T>, keyOf: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** Compare changes, not absolute totals: one session may leave several behind or join an occupied project. */
function matchMoves(changes: Change[]) {
  const labels = groupBy(changes, change => {
    const r = change.old ?? change.next!;
    return `${unitOf(r)}\0${labelOf(r)}`;
  });

  const links = new Map<string, Set<string>>();
  const unverified = new Set<string>();
  for (const group of labels.values()) {
    const losses = group.filter(a => DAILY_COUNTERS.some(c => delta(a, c) < 0));
    const gains = group.filter(b => DAILY_COUNTERS.some(c => delta(b, c) > 0));
    for (const a of losses) {
      if (!isT3(a.old!) && a.old!.source === "rollup") continue;
      const possible = gains.filter(b => b.family !== a.family &&
        DAILY_COUNTERS.some(c => delta(a, c) < 0 && delta(b, c) > 0));
      if (!possible.length) continue;
      if (a.old!.source !== "rollup") unverified.add(a.family);
      // Prefer an exact transfer. Fresh use at either end can leave a surplus when a folder appears or
      // disappears. Accept that only with one possible destination and no shortfall in any counter.
      const unknown = (r: UsageDailyRow) => r.project === "(other)" || isGits(r);
      const exact = possible.filter(b => DAILY_COUNTERS.every(c => delta(a, c) === -delta(b, c)));
      const sole = possible.length === 1 ? possible[0] : undefined;
      const covered = sole && (unknown(a.old!) || unknown(sole.next!)) &&
        DAILY_COUNTERS.every(c => delta(a, c) + delta(sole, c) >= 0);
      const match = losses.length !== 1 ? undefined : exact.length === 1 ? exact[0] : covered ? sole : undefined;
      if (match) {
        // Reserve both sides in the comparison. A gain cannot also fund a legacy label's disappearance.
        // The rows sent to the writer retain the entire recomputation, including new use.
        a.old = a.next;
        match.next = match.old;
      }
      for (const b of match ? [match] : possible) {
        const left = links.get(a.family) ?? new Set<string>();
        const right = links.get(b.family) ?? new Set<string>();
        links.set(a.family, left.add(b.family));
        links.set(b.family, right.add(a.family));
      }
    }
  }
  return { links, unverified };
}

export function planRollupWrites(input: RollupPlanInput): RollupPlan {
  const stored = [...input.existing].filter((r) => isActiveDailyRow(r) && input.owned(r));
  const storedGits = stored.filter((r) => isT3(r) && isGits(r));
  const gitsUnits = new Set(storedGits.map(unitOf));
  const arrivals = input.fromGits.filter((r) => isT3(r) && gitsUnits.has(unitOf(r)));
  const joined = new Map(arrivals.map((r) => [projectFamilyOf(r), unitOf(r)]));
  const familyOf = (r: UsageDailyRow) => {
    if (!isT3(r)) return dailyRowKey(r);
    if (isGits(r) && gitsUnits.has(unitOf(r))) return unitOf(r);
    return joined.get(projectFamilyOf(r)) ?? projectFamilyOf(r);
  };
  // Families the new label touches: a native row recomputed now, or one stored by an earlier run. Every `Gits` unit too.
  const touched = new Set<string>(gitsUnits);
  for (const r of [...input.computed, ...stored]) {
    if (isNewLabel(r)) touched.add(familyOf(r));
  }
  // Put the known arrivals back under Gits for comparison only. Its balance and each repo's own balance
  // then face the same per-project checks. The decision to publish them remains indivisible.
  const changes = new Map<string, Change>();
  const add = (row: UsageDailyRow, side: "old" | "next", subtract?: UsageDailyRow) => {
    const r = { ...row };
    if (isT3(r) && isGits(r)) r.project = "Gits";
    if (subtract) for (const c of DAILY_COUNTERS) r[c] -= subtract[c];
    const key = dailyRowKey(r);
    let change = changes.get(key);
    if (!change) {
      change = { family: familyOf(r) };
      changes.set(key, change);
    }
    const prev = change[side];
    if (prev) for (const c of DAILY_COUNTERS) prev[c] += r[c];
    else change[side] = r;
  };
  const arrived = new Map(arrivals.map((r) => [dailyRowKey(r), r]));
  const computed = new Map(input.computed.map(r => [dailyRowKey(r), r]));
  for (const r of stored) add(r, "old");
  for (const [key, r] of computed) add(r, "next", arrived.get(key));
  for (const r of arrivals) add({ ...r, project: "Gits" }, "next");

  const { links, unverified } = matchMoves([...changes.values()]);
  for (const f of links.keys()) touched.add(f);
  const byFamily = groupBy(changes.values(), change => change.family);
  const storedByFamily = groupBy(stored, familyOf);
  const lowers = (f: string) => {
    const own = byFamily.get(f)!;
    const old = own.flatMap(change => change.old ?? []);
    const next = own.flatMap(change => change.next ?? []);
    const label = (r: UsageDailyRow) => `${r.project}\0${labelOf(r)}`;
    return counterDrops(old, next, r => r.project).length > 0 ||
      counterDrops(old.filter(isNewLabel), next.filter(isNewLabel), label).length > 0;
  };

  const held = new Map<string, HeldGroup>();
  for (const f of [...touched].sort()) {
    const old = storedByFamily.get(f);
    if (!old) continue;
    const sample = old.find(isGits) ?? old[0]!;
    const unsafe = old.some(r => {
      if (r.source === "rollup") return false;
      const same = computed.get(dailyRowKey(r));
      return isGeneric(r) || !same || DAILY_COUNTERS.some(c => same[c] < r[c]);
    });
    const reason: HoldReason | null =
      unsafe || unverified.has(f) ? "unverified-source"
        : sample.day < input.retainedFromDay ? "near-expiry"
          : lowers(f) ? "would-lower"
            : null;
    if (reason) {
      const { machine, day, client, project, model } = sample;
      held.set(f, { machine, day, client, project, model, reason });
    }
  }
  // If either side fails a guard, keep every linked change out of the write, reporting the original cause.
  const blocked = new Set(held.keys());
  for (const f of blocked) for (const peer of links.get(f) ?? []) blocked.add(peer);
  const isHeld = (r: UsageDailyRow) => blocked.has(familyOf(r));
  const ownedKeys = new Set(stored.map(dailyRowKey));
  return {
    rows: input.computed.filter((r) => !isHeld(r)),
    tombstone: (prev) => ownedKeys.has(dailyRowKey(prev)) && !isHeld(prev) && prev.source === "rollup",
    held: [...held.values()],
  };
}
