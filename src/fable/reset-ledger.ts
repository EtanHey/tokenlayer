export type ResetKind = "fable" | "weekly";
export type ResetEntry = {
  left: number | null;
  /** Absent on legacy state. */
  kind?: ResetKind | "unknown";
  expiresAt?: string;
  confirmedByEtan: boolean;
  confirmedZero?: boolean;
  checkedAt?: string;
  lastUsedAt?: string;
  source?: "etan" | "detected";
};
export type ResetMeter = {
  utilization: number;
  reset: number;
  observedAt: number;
  source: "usage" | "hub";
  /** A copy of a hub header: that header's `quotaKey`, and when a clear superseded it. Absent on older state. */
  from?: string;
  supersededAt?: number;
};
export type ResetMeters = {
  fable?: ResetMeter & { weeklyShareUsed?: number };
  weekly?: ResetMeter;
};
export type ResetUsedEvent = {
  op: string;
  at: string;
  account: string;
  stage: "reset-used";
  kind: ResetKind;
  left: number | null;
  source: "detected";
};

export function validResetDate(value: string) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value))
    return false;
  const date = value.slice(0, 10);
  const day = Date.parse(date + "T00:00:00Z");
  return Number.isFinite(Date.parse(value)) && Number.isFinite(day) &&
    new Date(day).toISOString().slice(0, 10) === date;
}

export function resetLeft(entry: ResetEntry, now: number) {
  return entry.expiresAt && Date.parse(entry.expiresAt) <= now ? 0 : entry.left;
}

export function readResets(entries?: Record<string, ResetEntry>, now = Date.now()) {
  return entries && Object.fromEntries(Object.entries(entries).map(([account, entry]) =>
    [account, { ...entry, kind: entry.kind ?? "unknown", left: resetLeft(entry, now) }],
  ));
}

// Fractions of each meter. Require a significant residual beyond the Fable
// contribution before attributing a weekly drop, allowing for rounding and lag.
const MIN_DROP = 0.40;
const NEAR_ZERO = 0.05;
const MIN_WEEKLY_RESIDUAL = 0.15;
function sameWindowDrop(before?: ResetMeter, after?: ResetMeter) {
  // A timestamp change establishes a new baseline. Whether a granted reset
  // can move resets_at is unverified until a real reset is observed.
  if (!before || !after || before.source !== after.source ||
      after.reset !== before.reset || after.observedAt <= before.observedAt)
    return null;
  return Math.max(0, before.utilization - after.utilization);
}

export function detectedReset(before: ResetMeters, after: ResetMeters, heldKind: ResetEntry["kind"]): ResetKind | undefined {
  const fableDrop = sameWindowDrop(before.fable, after.fable);
  const weeklyDrop = sameWindowDrop(before.weekly, after.weekly);
  const weeklyNearZero = weeklyDrop !== null && weeklyDrop >= MIN_DROP && after.weekly!.utilization <= NEAR_ZERO;
  // Without share metadata, a comparable scoped drop bounds its weekly
  // contribution at 100% allowance. With neither, the contribution is unknown.
  const sharedFableDrop = before.fable?.weeklyShareUsed ?? fableDrop ?? 1;
  if (weeklyNearZero && weeklyDrop >= sharedFableDrop + MIN_WEEKLY_RESIDUAL) return "weekly";
  if (fableDrop !== null && fableDrop >= MIN_DROP && after.fable!.utilization <= NEAR_ZERO)
    return weeklyNearZero && heldKind === "weekly" ? "weekly" : "fable";
}
