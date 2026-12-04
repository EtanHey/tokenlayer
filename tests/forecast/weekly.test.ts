import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { weeklyRun, vendorMeter } from "../../src/forecast/weekly";
import { measuredFor, readScores, scoresFile, runsFile } from "../../src/forecast/scores";
import { HOUR } from "../../src/forecast/seasonal";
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
