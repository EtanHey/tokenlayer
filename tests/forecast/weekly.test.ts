import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { weeklyRun, vendorMeter } from "../../src/forecast/weekly";
import { measuredFor, readScores, scoresFile, runsFile } from "../../src/forecast/scores";
import { HOUR } from "../../src/forecast/seasonal";
import { planSeries } from "../../scripts/forecast-backtest/evaluate";
import { meter, mondayAhead } from "./fixtures";

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "tl-forecast-")); dirs.push(d); return d; };

const MONDAY = mondayAhead();
const now = MONDAY + 2 * 24 * HOUR + 12 * HOUR + 30 * 60_000;
const A = "a1b2c3d4e5f60718", B = "0f1e2d3c4b5a6978";
/** Synthetic history: account A has 30 days every 5 min, account B only its last 5 days, Codex 30 days hourly-ish. */
function fixture(o: { sparseOnly?: boolean } = {}) {
  const dense = meter({ from: now - 30 * 24 * HOUR + 2 * 60_000, to: now - 60_000, everyMin: 5, firstReset: MONDAY + 4 * 24 * HOUR });
  const sparse = meter({ from: now - 5 * 24 * HOUR + 2 * 60_000, to: now - 60_000, everyMin: 5, firstReset: MONDAY + 4 * 24 * HOUR });
  const claude = [...(o.sparseOnly ? [] : dense.map(r => ({ credential: A, meter: "weekly", at: r.at, u: r.pct / 100,
      reset: String(r.reset! / 1000), available: r.at + 3_000 }))),
    ...sparse.map(r => ({ credential: B, meter: "weekly", at: r.at, u: r.pct / 100, reset: String(r.reset! / 1000), available: r.at + 3_000 }))];
  const codex = meter({ from: now - 30 * 24 * HOUR + 4 * 60_000, to: now - 60_000, everyMin: 10, firstReset: MONDAY + 3 * 24 * HOUR })
    .map(r => ({ vendor: "codex", window: "7d", at: r.at, pct: r.pct, reset: r.reset }));
  return { claude, codex };
}
const fakeCH = (f: ReturnType<typeof fixture>, fail = false) => ({
  sql: [] as string[],
  async queryJSON<T>(sql: string): Promise<T[]> {
    this.sql.push(sql);
    if (fail) throw new Error("connection refused: secret-looking detail 42%");
    return (sql.includes("proxy_usage") ? f.claude : f.codex) as T[];
  },
});

test("a weekly run scores each meter on its own history and writes only aggregates", async () => {
  const dir = fresh(), ch = fakeCH(fixture());
  expect(await weeklyRun({ ch, dir, now })).toEqual({ ok: true, series: 3 });
  expect(ch.sql.every(s => /^SELECT /.test(s.trim()))).toBe(true);
  const read = readScores(dir);
  expect(read.scores!.scored_at).toBe(new Date(now).toISOString());
  expect(read.scores!.cutoff).toBe(new Date(Math.floor(now / HOUR) * HOUR).toISOString());
  const a = measuredFor(read, `claude/weekly/${A}`);
  expect(a.qualified).toBe(true);
  expect(a.horizons!["6h"].n).toBeGreaterThan(100);
  expect(a.horizons!["6h"].mae).not.toBeNull();
  expect(a.horizons!["24h"].n).toBeGreaterThan(30);
  // A synthetic rhythm repeats exactly, so the hour-of-week line is close to right.
  expect(a.horizons!["24h"].mae!).toBeLessThan(1);
  // Thin: B has 5 days, so no hour has two earlier weeks; nothing is scored and nothing is borrowed from A.
  const b = measuredFor(read, `claude/weekly/${B}`);
  expect(b.horizons!["6h"]).toMatchObject({ n: 0, mae: null, thin: true });
  expect(b.horizons!["24h"]).toMatchObject({ n: 0, mae: null, thin: true });
  const codex = measuredFor(read, "codex/7d");
  expect(codex.qualified).toBe(false);
  // The pooled total and a meter never scored have no number of their own.
  expect(measuredFor(read, "claude/weekly/pool")).toEqual({ scored_at: null, reason: "this meter was not in the last weekly check" });
  const text = readFileSync(scoresFile(dir), "utf8");
  expect(text).not.toContain('"pct"');
  expect(text.length).toBeLessThan(8_000);
  expect(statSync(scoresFile(dir)).mode & 0o777).toBe(0o600);
});

test("a failed run keeps the last valid dated result and records only its stage", async () => {
  const dir = fresh();
  await weeklyRun({ ch: fakeCH(fixture()), dir, now });
  const before = readFileSync(scoresFile(dir), "utf8");
  expect(await weeklyRun({ ch: fakeCH(fixture(), true), dir, now: now + 7 * 24 * HOUR })).toEqual({ ok: false, series: 0 });
  expect(readFileSync(scoresFile(dir), "utf8")).toBe(before);
  const runs = readFileSync(runsFile(dir), "utf8").trim().split("\n").map(l => JSON.parse(l));
  expect(runs.at(-1)).toEqual({ at: new Date(now + 7 * 24 * HOUR).toISOString(), ok: false, stage: "read" });
  expect(readFileSync(runsFile(dir), "utf8")).not.toContain("secret");
  const m = measuredFor(readScores(dir), `claude/weekly/${A}`);
  expect(m.scored_at).toBe(new Date(now).toISOString());
  expect(m.failed_at).toBe(new Date(now + 7 * 24 * HOUR).toISOString());
});

test("no run yet, or a corrupt file, reads as not measured rather than an error", () => {
  const dir = fresh();
  expect(measuredFor(readScores(dir), "codex/7d")).toEqual({ scored_at: null, reason: "no weekly check has run yet" });
  writeFileSync(scoresFile(dir), "{not json");
  expect(readScores(dir).scores).toBeNull();
});

test("sparse history alone still produces a dated file with every meter unmeasured", async () => {
  const dir = fresh();
  expect((await weeklyRun({ ch: fakeCH(fixture({ sparseOnly: true })), dir, now })).ok).toBe(true);
  const m = measuredFor(readScores(dir), `claude/weekly/${B}`);
  expect(Object.values(m.horizons!).every(h => h.n === 0 && h.thin)).toBe(true);
});

test("vendor series map to the evaluator's meter names and the dashboard's keys", () => {
  expect(vendorMeter("codex", "7d")).toEqual({ key: "codex/7d", provider: "codex", meter: "binding-7d" });
  expect(vendorMeter("cursor", "billing")).toEqual({ key: "cursor/billing", provider: "cursor", meter: "binding-other" });
  expect(vendorMeter("antigravity-gemini-weekly", "7d")).toEqual({ key: "antigravity-gemini-weekly/7d", provider: "antigravity", meter: "gemini-weekly" });
  expect(vendorMeter("kiro", "7d")).toBeNull();
});

test("a separate M1 meter is scored on its own readings, under its own key", async () => {
  expect(vendorMeter("codex-m1", "7d")).toEqual({ key: "codex-m1/7d", provider: "codex", meter: "binding-7d" });
  expect(vendorMeter("cursor-m1", "monthly")).toEqual({ key: "cursor-m1/monthly", provider: "cursor", meter: "binding-monthly" });
  expect(vendorMeter("antigravity-other-m1", "7d")).toEqual({ key: "antigravity-other-m1/7d", provider: "antigravity", meter: "other" });
  expect(vendorMeter("antigravity-m1", "7d")).toEqual({ key: "antigravity-m1/7d", provider: "antigravity", meter: "binding-7d" });
  for (const id of ["kiro-m1", "codex-m1-m1", "codex-m2"]) expect(vendorMeter(id, "7d")).toBeNull();
  const f = fixture(), dir = fresh();
  // The M1's own account stands still: its error is its own, never mixed into the M4's meter.
  const m1 = f.codex.map(r => ({ ...r, vendor: "codex-m1", pct: 40 }));
  expect(await weeklyRun({ ch: fakeCH({ ...f, codex: [...f.codex, ...m1] }), dir, now })).toEqual({ ok: true, series: 4 });
  const alone = fresh();
  await weeklyRun({ ch: fakeCH(f), dir: alone, now });
  expect(measuredFor(readScores(dir), "codex/7d")).toEqual(measuredFor(readScores(alone), "codex/7d"));
  expect(measuredFor(readScores(dir), "codex-m1/7d").horizons!["6h"]).toMatchObject({ mae: 0, thin: false });
});

// #295 round one, finding 4: separate counts and a like-for-like comparison, kept readable for version-1 files.
test("each horizon stores eligible, target, predicted and matched counts and paired errors on the same targets", async () => {
  const dir = fresh();
  await weeklyRun({ ch: fakeCH(fixture()), dir, now });
  const raw = JSON.parse(readFileSync(scoresFile(dir), "utf8"));
  expect(raw.version).toBe(2);
  const h = raw.series[`claude/weekly/${A}`].horizons["6h"];
  expect(h.eligible).toBeGreaterThanOrEqual(h.targets);
  expect(h.targets).toBeGreaterThanOrEqual(h.n);
  expect(h.predicted).toBeGreaterThanOrEqual(h.n);
  expect(h.n).toBeGreaterThan(0);
  expect(h.target_coverage).toBeCloseTo(h.targets / h.eligible, 3);
  expect(h.prediction_coverage).toBeCloseTo(h.n / h.targets, 3);
  expect(h.paired).toBeGreaterThan(0);
  expect(h.paired).toBeLessThanOrEqual(h.n);
  for (const k of ["paired_mae", "pace1_mae", "pace3_mae", "pace6_mae"]) expect(typeof h[k]).toBe("number");
  expect(h.pace_mae).toBe(Math.min(h.pace1_mae, h.pace3_mae, h.pace6_mae));
});

test("a sparse meter keeps eligible origins apart from scored ones (the old file merged them)", async () => {
  const { summarize } = await import("../../src/forecast/weekly");
  // The reviewer's origin, moved by whole 8904-hour cycles (53 x 168) so both the gap cycle and the hour of week line up.
  const cycle = 8904 * HOUR, at = (Math.floor(Date.now() / cycle) + 1) * cycle + 300 * HOUR;
  // The reviewer's sparse fixture: four of every 53 hours unread.
  const rows = meter({ from: at - 29 * 24 * HOUR, to: at + 28 * HOUR, firstReset: at + 30 * HOUR, everyMin: 10 })
    .filter(r => { const t = Math.floor(r.at / HOUR) % 53; return t < 7 || t > 10; }).map(r => ({ ...r, available: r.at + 60_000 }));
  const h = summarize({ provider: "claude", meter: "weekly", segment: 1, start: rows[0]!.at, end: at + 29 * HOUR, rows }, true).horizons["6h"];
  expect({ eligible: h.eligible, targets: h.targets, n: h.n }).toEqual({ eligible: 638, targets: 598, n: 268 });
  expect(h.target_coverage).toBe(0.937);
  expect(h.prediction_coverage).toBe(0.448);
});

test("a version-1 score file still reads: its errors show, the counts it lacked read as unknown", () => {
  const dir = fresh();
  const old = { n: 120, mae: 1.84, coverage: 0.42, pace_mae: 2.4, paired: 60, completed_cycles: 3 };
  writeFileSync(scoresFile(dir), JSON.stringify({ version: 1, method: "hour-of-week", scored_at: new Date(now).toISOString(),
    cutoff: new Date(now).toISOString(), window_days: 30, series: { "codex/7d": { qualified: false, observations: 9,
      horizons: { "6h": old, "24h": old, reset: { ...old, n: 0, mae: null } } } } }));
  const m = measuredFor(readScores(dir), "codex/7d");
  expect(m.horizons!["6h"]).toMatchObject({ n: 120, mae: 1.84, completed_cycles: 3, eligible: null, targets: null, predicted: null,
    target_coverage: null, prediction_coverage: null, paired_mae: null, pace_mae: null });
  expect(m.horizons!.reset).toMatchObject({ n: 0, mae: null, thin: true });
});

// Finding 5: the receipt is the commit point.
test("a run whose receipt cannot be appended reports failure and keeps the last good scores", async () => {
  const { mkdirSync } = await import("node:fs");
  const dir = fresh();
  expect((await weeklyRun({ ch: fakeCH(fixture()), dir, now })).ok).toBe(true);
  const good = readFileSync(scoresFile(dir), "utf8");
  rmSync(runsFile(dir));
  mkdirSync(runsFile(dir)); // a directory where the log should be: the append fails after the new file was prepared
  expect(await weeklyRun({ ch: fakeCH(fixture()), dir, now: now + 7 * 24 * HOUR })).toEqual({ ok: false, series: 0 });
  expect(readFileSync(scoresFile(dir), "utf8")).toBe(good);
  expect(readScores(dir).scores!.scored_at).toBe(new Date(now).toISOString());
  // With no earlier file, a failed receipt leaves none rather than an unreceipted one.
  const empty = fresh();
  mkdirSync(runsFile(empty));
  expect((await weeklyRun({ ch: fakeCH(fixture()), dir: empty, now })).ok).toBe(false);
  expect(readScores(empty).scores).toBeNull();
});

// Hosted job 144851160570: the CLI fixture's readings were spaced 10 min from the test's own clock, each known 2 s
// later. When that clock fell in the last 2 s before a 10-minute mark, every hour's newest reading became known just
// after the hour, so each origin's latest known reading was 10 min + under 2 s old: past the 10-minute freshness rule.
// Every origin was skipped (no fresh reading) and no 6 h prediction existed. The rule is right; the fixture now pins
// its offset, and both sides of the boundary are exercised here.
test("readings 10 min apart known 2 s late: a clock 2 s before a 10-minute mark leaves every origin stale", async () => {
  const { exportHistory } = await import("../../src/forecast/weekly");
  const run = async (clock: number) => {
    const rows = meter({ from: clock - 29 * 24 * HOUR, to: clock - HOUR, everyMin: 10, firstReset: clock + 40 * HOUR })
      .map(r => ({ credential: A, meter: "weekly", at: r.at, u: r.pct / 100, reset: String(r.reset! / 1000), available: r.at + 2_000 }));
    const { envelope } = await exportHistory({ async queryJSON<T>(sql: string) { return (sql.includes("proxy_usage") ? rows : []) as T[]; } },
      Math.floor(clock / HOUR) * HOUR);
    const plan = planSeries(envelope.series[0]!);
    return { origins: plan.ticks, stale: plan.noFresh, sixHour: plan.tickets.filter(t => t.horizon === "6h").length };
  };
  const mark = Math.floor(now / HOUR) * HOUR + 50 * 60_000; // a 10-minute mark
  const failing = await run(mark - 1_000), passing = await run(mark - 3_000), pinned = await run(mark + 3 * 60_000);
  expect(failing.stale).toBe(failing.origins);
  expect(failing.sixHour).toBe(0);
  expect(passing.stale).toBe(0);
  expect(passing.sixHour).toBeGreaterThan(500);
  expect(pinned.sixHour).toBeGreaterThan(500);
});
