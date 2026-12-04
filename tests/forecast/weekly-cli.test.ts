// The weekly job as launchd runs it: the real entry point (bun src/forecast/weekly.ts), its env file and score folder,
// against a local HTTP server that answers like ClickHouse with synthetic rows. One success, then one failed run.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOUR, MIN } from "../../src/forecast/seasonal";
import { meter } from "./fixtures";

const root = join(import.meta.dir, "../..");
mkdirSync(join(root, "docs.local"), { recursive: true });
const dir = mkdtempSync(join(root, "docs.local", "forecast-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const password = "synthetic-ch-password-7Qm2";
const A = "a1b2c3d4e5f60718";
// Readings at 3 minutes past each 10-minute mark, whatever the clock: one 2 s before a mark once left every hourly
// origin's latest known reading 10 min + 1 s old, so the hosted run (job 144851160570) scored nothing. See weekly.test.ts.
const now = Math.floor(Date.now() / (10 * MIN)) * 10 * MIN + 3 * MIN;
const rows = meter({ from: now - 29 * 24 * HOUR, to: now - HOUR, everyMin: 10, firstReset: now + 40 * HOUR })
  .map(r => ({ credential: A, meter: "weekly", at: r.at, u: r.pct / 100, reset: String(r.reset! / 1000), available: r.at + 2_000 }));

let fail = false;
const seen: string[] = [];
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const sql = await req.text();
  seen.push(sql.trim().split(/\s+/)[0]!);
  if (fail) return new Response(`Code: 210. connection refused for ${password}`, { status: 500 });
  const out = sql.includes("proxy_usage") ? rows : [];
  return new Response(out.map(r => JSON.stringify(r)).join("\n") + (out.length ? "\n" : ""));
} });
afterAll(() => server.stop(true));
const envFile = join(dir, "clickhouse.env");
writeFileSync(envFile, `CLICKHOUSE_URL=http://127.0.0.1:${server.port}\nCLICKHOUSE_USER=reader\nCLICKHOUSE_PASSWORD=${password}\n`, { mode: 0o600 });

async function run() {
  const proc = Bun.spawn([process.execPath, "src/forecast/weekly.ts"], { cwd: root, stdout: "pipe", stderr: "pipe",
    env: { PATH: process.env.PATH, HOME: dir, TOKENLAYER_ENV_FILES: envFile, TOKENLAYER_FORECAST_DIR: join(dir, "forecast") } });
  return { out: await new Response(proc.stdout).text(), err: await new Response(proc.stderr).text(), code: await proc.exited };
}

test("the scheduled entry point writes a dated aggregate score file, and a failed run keeps it", async () => {
  const ok = await run();
  expect(ok.code).toBe(0);
  expect(JSON.parse(ok.out)).toMatchObject({ ok: true, series: 1 });
  expect(seen.every(s => s === "SELECT")).toBe(true);
  const file = join(dir, "forecast", "scores.json");
  const text = readFileSync(file, "utf8");
  const scores = JSON.parse(text);
  expect(Date.now() - Date.parse(scores.scored_at)).toBeLessThan(60_000);
  expect(scores.window_days).toBe(30);
  const h = scores.series[`claude/weekly/${A}`].horizons;
  expect(h["6h"].n).toBeGreaterThan(100); // about 340: the last two weeks of origins, each with two earlier weeks
  expect(h["6h"].mae).toBeLessThan(1); // a repeating synthetic week is predicted closely
  expect(scores.version).toBe(2);
  expect(h["24h"].mae).not.toBeNull();
  expect(text).not.toContain('"pct"');
  expect(statSync(file).mode & 0o777).toBe(0o600);

  fail = true;
  const bad = await run();
  expect(bad.code).toBe(1);
  expect(JSON.parse(bad.out)).toMatchObject({ ok: false, series: 0 });
  expect(readFileSync(file, "utf8")).toBe(text); // the last valid result stays
  const runs = readFileSync(join(dir, "forecast", "runs.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  expect(runs.map(r => r.ok)).toEqual([true, false]);
  expect(runs[1].stage).toBe("read");
  for (const t of [ok.out, ok.err, bad.out, bad.err, readFileSync(join(dir, "forecast", "runs.jsonl"), "utf8")]) expect(t).not.toContain(password);

  // A run that reads and scores but cannot append its receipt exits 1 and leaves the published file as it was.
  fail = false;
  renameSync(join(dir, "forecast", "runs.jsonl"), join(dir, "runs-kept.jsonl"));
  mkdirSync(join(dir, "forecast", "runs.jsonl"));
  const unreceipted = await run();
  expect(unreceipted.code).toBe(1);
  expect(JSON.parse(unreceipted.out)).toMatchObject({ ok: false, series: 0 });
  expect(readFileSync(file, "utf8")).toBe(text);
}, 60_000);
