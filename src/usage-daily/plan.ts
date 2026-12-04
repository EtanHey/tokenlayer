// Which recomputed rows the rollup publishes and which stored rows it supersedes. Pure: rollup.ts does the I/O.
import { counterDrops, dailyRowKey, isActiveDailyRow, type UsageDailyRow } from "./types";

export type HeldGroup = {
  machine: string;
  day: string;
  client: string;
  project: string;
  model: string;
  reason: string;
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

export function planRollupWrites(input: RollupPlanInput): RollupPlan {
  const existing = [...input.existing];
  const computedKeys = new Set(input.computed.map(dailyRowKey));
  const isLegacyAgyKey = (prev: UsageDailyRow) =>
    prev.harness === "t3" && prev.client === "t3-code" &&
    computedKeys.has(dailyRowKey({ ...prev, harness: "antigravity" }));
  const replaces = (prev: UsageDailyRow) =>
    input.owned(prev) && (prev.source === "rollup" || isLegacyAgyKey(prev));
  const machineDay = (r: Pick<UsageDailyRow, "machine" | "day">) => `${r.machine}\0${r.day}`;
  const rewritten = existing.filter(
    (prev) => isActiveDailyRow(prev) && (computedKeys.has(dailyRowKey(prev)) || replaces(prev)),
  );
  const heldDays = new Set(counterDrops(rewritten, input.computed, machineDay).map((d) => d.group));
  return {
    rows: input.computed.filter((r) => !heldDays.has(machineDay(r))),
    tombstone: (prev) => !heldDays.has(machineDay(prev)) && replaces(prev),
    held: [...heldDays].sort().map((g) => {
      const [machine, day] = g.split("\0") as [string, string];
      return { machine, day, client: "*", project: "*", model: "*", reason: "would-lower" };
    }),
  };
}
