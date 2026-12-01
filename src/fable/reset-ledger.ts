export type ResetKind = "fable" | "weekly";
export type ResetEntry = {
  left: number | null;
  /** Absent on legacy state and writes from the old dashboard endpoint. */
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
};
export type ResetMeters = Partial<Record<ResetKind, ResetMeter>>;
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

// Percentage points. The scoped meter represents half of the shared weekly
// allowance. Require significant residual before attributing the shared drop
// to a weekly reset, allowing for rounding, lag and intervening usage.
const MIN_DROP = 0.40;
const NEAR_ZERO = 0.05;
const FABLE_SHARE = 0.50;
const MIN_WEEKLY_RESIDUAL = 0.15;
function sameWindowDrop(before?: ResetMeter, after?: ResetMeter) {
  if (!before || !after || before.source !== after.source ||
      after.reset !== before.reset || after.observedAt <= before.observedAt)
    return null;
  return Math.max(0, before.utilization - after.utilization);
}

export function detectedReset(before: ResetMeters, after: ResetMeters): ResetKind | undefined {
  const fableDrop = sameWindowDrop(before.fable, after.fable);
  const weeklyDrop = sameWindowDrop(before.weekly, after.weekly);
  // When the Fable comparison is unavailable, allow its entire share as an explanation.
  const sharedFableDrop = FABLE_SHARE * (fableDrop ?? 1);
  if (weeklyDrop !== null && after.weekly!.utilization <= NEAR_ZERO &&
      weeklyDrop >= MIN_DROP && weeklyDrop - sharedFableDrop >= MIN_WEEKLY_RESIDUAL) return "weekly";
  if (fableDrop !== null && after.fable!.utilization <= NEAR_ZERO && fableDrop >= MIN_DROP) return "fable";
}
