// The weekly backtest's compact result, as the dashboard reads it. Aggregates only: no readings, no identities beyond
// the credential hash the overview already serves. Written by src/forecast/weekly.ts; read by the dashboard per meter.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const HORIZONS = ["6h", "24h", "reset"] as const;
export type Horizon = typeof HORIZONS[number];
/** One horizon of one meter: how far the hour-of-week line landed from what was later read, in percentage points. */
export type HorizonScore = {
  /** Scored predictions (forecast origins with a real later reading in the same cycle). */
  n: number;
  /** Mean absolute error of those predictions, points; null with n = 0. */
  mae: number | null;
  /** Share of eligible origins that had a later reading to score against; null with no eligible origin. */
  coverage: number | null;
  /** The best of the 1, 3 and 6 h paces on the same targets, for comparison; null without a common target. */
  pace_mae: number | null;
  paired: number;
  /** Reset cycles that finished inside the window and fed this horizon. */
  completed_cycles: number;
};
export type SeriesScore = { qualified: boolean; observations: number; horizons: Record<Horizon, HorizonScore> };
export type ScoreFile = { version: 1; method: "hour-of-week"; scored_at: string; cutoff: string; window_days: number;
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
function validHorizon(h: any): h is HorizonScore {
  return !!h && Number.isSafeInteger(h.n) && h.n >= 0 && nullableNum(h.mae) && nullableNum(h.coverage) &&
    nullableNum(h.pace_mae) && Number.isSafeInteger(h.paired) && Number.isSafeInteger(h.completed_cycles);
}
export function parseScores(value: unknown): ScoreFile | null {
  const v = value as any;
  if (!v || v.version !== 1 || v.method !== "hour-of-week" || !Number.isFinite(Date.parse(v.scored_at)) ||
      !Number.isFinite(Date.parse(v.cutoff)) || !num(v.window_days) || !v.series || typeof v.series !== "object") return null;
  for (const s of Object.values(v.series) as any[])
    if (!s || typeof s.qualified !== "boolean" || !Number.isSafeInteger(s.observations) ||
        !HORIZONS.every(h => validHorizon(s.horizons?.[h]))) return null;
  return v as ScoreFile;
}

/** The last valid score file and the newest run line. A missing or broken file reads as none; it never throws. */
export function readScores(dir = forecastDir()): { scores: ScoreFile | null; last: RunLine | null } {
  let scores: ScoreFile | null = null, last: RunLine | null = null;
  try {
    const file = scoresFile(dir);
    if (existsSync(file) && statSync(file).size < 4 << 20) scores = parseScores(JSON.parse(readFileSync(file, "utf8")));
  } catch { scores = null; }
  try {
    const file = runsFile(dir);
    if (existsSync(file) && statSync(file).size < 4 << 20) {
      const line = readFileSync(file, "utf8").trim().split("\n").at(-1);
      const parsed = line ? JSON.parse(line) : null;
      if (parsed && typeof parsed.ok === "boolean" && Number.isFinite(Date.parse(parsed.at))) last = parsed;
    }
  } catch { last = null; }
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
