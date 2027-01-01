// The weekly backtest's compact result, as the dashboard reads it. Aggregates only: no readings, no identities beyond
// the credential hash the overview already serves. Written by src/forecast/weekly.ts; read by the dashboard per meter.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const HORIZONS = ["6h", "24h", "reset"] as const;
export type Horizon = typeof HORIZONS[number];
/** One horizon of one meter: how far the hour-of-week line landed from what was later read, in percentage points.
 * Counts are forecast origins. Null counts and errors come from a version-1 file, which did not record them. */
export type HorizonScore = {
  /** Origins whose target time had passed by the cutoff (not right-censored). */
  eligible: number | null;
  /** Eligible origins with an actual reading at the target, in the same reset cycle. */
  targets: number | null;
  /** Eligible origins where the hour-of-week line made a prediction (it abstains without support). */
  predicted: number | null;
  /** Matched: a prediction and a target both. The error below is over these. */
  n: number;
  /** Mean absolute error of the matched predictions, points; null with n = 0. */
  mae: number | null;
  /** targets / eligible, and n / targets; null with a zero denominator. */
  target_coverage: number | null;
  prediction_coverage: number | null;
  /** Targets where the hour-of-week line and all three recent paces predicted: the like-for-like comparison. */
  paired: number;
  /** On those paired targets: the hour-of-week error, each pace's error and the best of the three. */
  paired_mae: number | null;
  pace1_mae: number | null;
  pace3_mae: number | null;
  pace6_mae: number | null;
  pace_mae: number | null;
  /** Reset cycles that finished inside the window and fed this horizon. */
  completed_cycles: number;
};
export type SeriesScore = { qualified: boolean; observations: number; horizons: Record<Horizon, HorizonScore> };
export type ScoreFile = { version: 2; method: "hour-of-week"; scored_at: string; cutoff: string; window_days: number;
  series: Record<string, SeriesScore> };
export type RunLine = { at: string; ok: boolean; series?: number; stage?: string };

export const forecastDir = (env: Record<string, string | undefined> = process.env) =>
  env.TOKENLAYER_FORECAST_DIR || join(homedir(), ".config/tokenlayer/forecast");
export const scoresFile = (dir = forecastDir()) => join(dir, "scores.json");
export const runsFile = (dir = forecastDir()) => join(dir, "runs.jsonl");

/** Below this many scored predictions, or with fewer than two finished cycles, a number is shown as a thin sample. */
export const THIN_N = 30, THIN_CYCLES = 2;

const num = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const nullableNum = (v: unknown) => v === null || num(v);
const count = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
const nullableCount = (v: unknown) => v === null || count(v);
const V2_COUNTS = ["eligible", "targets", "predicted"] as const;
const V2_NUMS = ["mae", "target_coverage", "prediction_coverage", "paired_mae", "pace1_mae", "pace3_mae", "pace6_mae", "pace_mae"] as const;
function validV2(h: any): h is HorizonScore {
  return !!h && count(h.n) && count(h.paired) && count(h.completed_cycles) &&
    V2_COUNTS.every(k => nullableCount(h[k])) && V2_NUMS.every(k => nullableNum(h[k]));
}
/** A version-1 horizon (#295 first draft: `coverage` was matched / eligible and `pace_mae` was over a different
 * subset than `mae`). Its n, error and cycles still read; the counts and the paired comparison it lacked read as null. */
function fromV1(h: any): HorizonScore | null {
  if (!h || !count(h.n) || !nullableNum(h.mae) || !nullableNum(h.coverage) || !nullableNum(h.pace_mae) ||
      !count(h.paired) || !count(h.completed_cycles)) return null;
  return { eligible: null, targets: null, predicted: null, n: h.n, mae: h.mae, target_coverage: null, prediction_coverage: null,
    paired: h.paired, paired_mae: null, pace1_mae: null, pace3_mae: null, pace6_mae: null, pace_mae: null,
    completed_cycles: h.completed_cycles };
}
export function parseScores(value: unknown): ScoreFile | null {
  const v = value as any;
  if (!v || (v.version !== 1 && v.version !== 2) || v.method !== "hour-of-week" || !Number.isFinite(Date.parse(v.scored_at)) ||
      !Number.isFinite(Date.parse(v.cutoff)) || !num(v.window_days) || !v.series || typeof v.series !== "object") return null;
  const series: Record<string, SeriesScore> = {};
  for (const [key, s] of Object.entries(v.series) as [string, any][]) {
    if (!s || typeof s.qualified !== "boolean" || !Number.isSafeInteger(s.observations)) return null;
    const horizons: Partial<Record<Horizon, HorizonScore>> = {};
    for (const h of HORIZONS) {
      const read = v.version === 1 ? fromV1(s.horizons?.[h]) : validV2(s.horizons?.[h]) ? s.horizons[h] as HorizonScore : null;
      if (!read) return null;
      horizons[h] = read;
    }
    series[key] = { qualified: s.qualified, observations: s.observations, horizons: horizons as SeriesScore["horizons"] };
  }
  return { version: 2, method: "hour-of-week", scored_at: v.scored_at, cutoff: v.cutoff, window_days: v.window_days, series };
}

/** The last valid score file and the newest run line. A missing or broken file reads as none; it never throws. */
export function readScores(dir = forecastDir()): { scores: ScoreFile | null; last: RunLine | null } {
  let scores: ScoreFile | null = null, last: RunLine | null = null;
  try {
    const file = scoresFile(dir);
    if (existsSync(file) && statSync(file).size < 4 << 20) scores = parseScores(JSON.parse(readFileSync(file, "utf8")));
  } catch { scores = null; } // read-failure: Hide unverified scores without changing the score file.
  try {
    const file = runsFile(dir);
    if (existsSync(file) && statSync(file).size < 4 << 20) {
      const line = readFileSync(file, "utf8").trim().split("\n").at(-1);
      const parsed = line ? JSON.parse(line) : null;
      if (parsed && typeof parsed.ok === "boolean" && Number.isFinite(Date.parse(parsed.at))) last = parsed;
    }
  } catch { last = null; } // read-failure: Show no last run when the receipt cannot be verified.
  return { scores, last };
}

export type Measured = {
  /** When the backtest that produced these numbers ran; null when this meter was never scored. */
  scored_at: string | null;
  /** Set when the newest weekly run failed after that: the card keeps the older dated result and says so. */
  failed_at?: string;
  qualified?: boolean;
  horizons?: Record<Horizon, HorizonScore & { thin: boolean }>;
  reason?: string;
};
/** One meter's own measured error. Never another meter's: a key that was not scored says so. */
export function measuredFor(read: ReturnType<typeof readScores>, key: string): Measured {
  const failed = read.last && !read.last.ok && (!read.scores || Date.parse(read.last.at) > Date.parse(read.scores.scored_at))
    ? { failed_at: read.last.at } : {};
  const s = read.scores?.series[key];
  if (!read.scores || !s) return { scored_at: null, ...failed,
    reason: read.scores ? "this meter was not in the last weekly check" : "no weekly check has run yet" };
  const horizons = Object.fromEntries(HORIZONS.map(h => [h, { ...s.horizons[h],
    thin: s.horizons[h].n < THIN_N || s.horizons[h].completed_cycles < THIN_CYCLES }])) as Measured["horizons"];
  return { scored_at: read.scores.scored_at, ...failed, qualified: s.qualified, horizons };
}
