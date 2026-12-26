// The Codex card on Usage limits in four states, before and after, from the same invented readings. The "before" side runs
// the server's vendor line and the page's script of the base commit, the "after" side this checkout's.
// From the repo root, with an empty HOME so that no live file can be read:
//   mkdir -p .local/home .local/base && git archive 2dbbdf06 src | tar -x -C .local/base
//   HOME=$PWD/.local/home PLAYWRIGHT_BROWSERS_PATH=<browsers> bun docs/proof/usual-week-edges/capture.ts <installed playwright module>
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { page } from "../../../src/dashboard/page";
import { overviewSource } from "../../../src/dashboard/overview-source";
import { createHandler } from "../../../src/dashboard/server";
import { labelHash } from "../../../src/lib/hash";
import { fakeHub, state } from "../../../tests/fable/fixtures";

assert.equal(homedir(), resolve(".local/home"), "run with the empty HOME");
const { chromium } = await import(resolve(process.argv[2]!, "index.mjs"));
const dir = import.meta.dir, MIN = 60_000, H = 60 * MIN, D = 24 * H, now = Date.now(), iso = (t: number) => new Date(t).toISOString();
await Bun.write(".local/proof-state.json", JSON.stringify({ ...state(), mode: "partition", fableAccount: "a" }));
const SIDES = ["before", "after"] as const, root = { before: ".local/base/src", after: "src" };
const line = Object.fromEntries(await Promise.all(SIDES.map(async (s) => [s, (await import(resolve(root[s], "dashboard/vendor-history.ts"))).vendorForecast])));

const hub = fakeHub();
for (const o of hub.obs) o.quota!.observed_at = iso(now - MIN);
const quiet = hub.obs.map((_: unknown, i: number) => ["a", "b"][i]!).flatMap((id: string) => Array.from({ length: 12 }, (_, i) => ({ credential: labelHash(id),
  window: "weekly", at: now - (111 - i * 10) * MIN, u: 0.4, reset: String(Math.floor((now + 90 * H) / 1000)) })));

/** Hourly readings that rise by `rate` to `pct` a moment ago; every earlier cycle rose the same way to its own reset. */
function readings(o: { pct: number; rate: number; reset: number; cycle: number; hours: number }) {
  return Array.from({ length: o.hours }, (_, i) => o.hours - 1 - i).map((back) => {
    const at = now - back * H - 30_000, cycles = Math.max(0, Math.ceil((o.reset - o.cycle - at) / o.cycle)), reset = o.reset - cycles * o.cycle;
    const pct = cycles ? 100 - Math.max(0, (reset - at) / H) * o.rate : o.pct - back * o.rate;
    return { at, available: at, pct: Math.round(Math.max(0, Math.min(100, pct)) * 100) / 100, reset };
  });
}
type State = { name: string; window: string; pct: number; reset: number; rows: ReturnType<typeof readings>; query: string };
const week = (pct: number, reset: number) => readings({ pct, rate: 0.6, reset, cycle: 7 * D, hours: 22 * 24 });
const STATES: State[] = [
  // Used up: the usual week still had a time for it.
  { name: "used-up", window: "7d", pct: 100, reset: now + 60 * H, rows: week(100, now + 60 * H), query: "" },
  // The allowance came back early: the card is in the new cycle, the last recorded reading is of the old one.
  { name: "other-cycle", window: "7d", pct: 3, reset: now + 7 * D - H, rows: week(52, now + 60 * H), query: "" },
  // Five hours of history: only the dotted line, whose clock is a moment behind the page's.
  { name: "rough", window: "7d", pct: 40, reset: now + 90 * H, rows: readings({ pct: 40, rate: 0.4, reset: now + 90 * H, cycle: 7 * D, hours: 30 }), query: "" },
  // Thirty days: out in 16 days, back in 20.
  { name: "thirty-days", window: "30d", pct: 52, reset: now + 20 * D, rows: readings({ pct: 52, rate: 0.125, reset: now + 20 * D, cycle: 30 * D, hours: 60 }), query: "?forecast=pace&pace=3h" },
];
const vendor = (s: State, side: typeof SIDES[number]) => ({ observed_at: iso(now), vendors: { codex: { name: "Codex", pct: s.pct, window: s.window, kind: "weekly",
  resets_at: iso(s.reset), observed_at: iso(now - 1000), stale: false, stale_reason: null,
  history: s.rows.map((r) => ({ hour: iso(Math.floor(r.at / H) * H), read_at: iso(r.at), pct: r.pct, window: s.window, reset_at: iso(r.reset) })),
  windows: [{ id: "primary", kind: "weekly", window: s.window, pct: s.pct, resets_at: iso(s.reset) }],
  forecasts: { [s.window]: line[side](new Map([[`codex/${s.window}`, s.rows]]), "codex", s.window, { scores: null, last: null }, now, s.reset) } } } });

const browser = await chromium.launch(); // Headless, its own.
try {
  for (const s of STATES) for (const side of SIDES) for (const width of [1440, 390]) {
    const handler = createHandler({ page, path: resolve(".local/proof-state.json"), events: resolve(".local/no-events.jsonl"), hub: hub as any,
      ch: { queryJSON: async (sql: string) => (sql.includes("ARRAY JOIN") && !sql.includes(" AS available") ? quiet : []) as any },
      vendors: async () => vendor(s, side) as any, handReading: async () => null, agyQuota: async () => null,
      m4: async () => ({ state: "missing", usage: null, fetched_at: null }),
      origin: "https://dash.test", logins: ["fixture"], secret: "fixture", identityKey: null });
    const source = overviewSource(await Bun.file(`${root[side]}/dashboard/overview.js`).text());
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "dark" });
    try {
      const tab = await context.newPage(), faults: string[] = [];
      tab.on("pageerror", (e: Error) => faults.push(e.message));
      await tab.clock.setFixedTime(new Date(now));
      await tab.route("**/*", async (route: any) => {
        const url = new URL(route.request().url());
        if (url.origin !== "https://dash.test") return route.abort();
        if (url.pathname === "/overview.js") return route.fulfill({ contentType: "text/javascript", body: source });
        const res = await handler(new Request(url, { headers: { "Tailscale-User-Login": "fixture" } }));
        let body: string | Buffer = Buffer.from(await res.arrayBuffer());
        // The page's clock: 5 ms after the forecast's, on both sides.
        if (url.pathname === "/api/overview") body = JSON.stringify({ ...JSON.parse(body.toString()), as_of: iso(now + 5) });
        await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body });
      });
      await tab.goto("https://dash.test/" + s.query);
      const card = tab.locator('article[data-lab="codex"]');
      await tab.locator("#provider-tabs .tab", { hasText: "Codex" }).click();
      await card.locator("svg.chart path").first().waitFor({ state: "attached", timeout: 8000 });
      await tab.evaluate(() => document.fonts.ready);
      await card.scrollIntoViewIfNeeded();
      await card.screenshot({ animations: "disabled", path: `${dir}/${s.name}-${width}-${side}.png` });
      console.log(`${s.name} ${width} ${side}: ${(await card.innerText()).replace(/\s+/g, " ")}`);
      assert.deepEqual(faults, []);
    } finally { await context.close(); }
  }
} finally { await browser.close(); }
// One picture size for both sides (the card's height follows its words), then the two comparisons.
for (const { name } of STATES) for (const width of [1440, 390]) {
  const base = `${dir}/${name}-${width}`, run = (...a: string[]) => Bun.spawnSync(["magick", ...a]);
  const size = SIDES.map((s) => run("identify", "-format", "%w %h", `${base}-${s}.png`).stdout.toString().split(" ").map(Number));
  const [w, h] = [0, 1].map((i) => Math.max(...size.map((x) => x[i]!)));
  for (const s of SIDES) assert.equal(run(`${base}-${s}.png`, "-background", "#000", "-gravity", "NorthWest", "-extent", `${w}x${h}`, "-strip", `${base}-${s}.png`).exitCode, 0);
  for (const fuzz of [0, 5]) {
    const r = run("compare", "-metric", "AE", "-fuzz", fuzz + "%", `${base}-before.png`, `${base}-after.png`, `${base}-diff-${fuzz}.png`);
    console.log(`${name} ${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
    assert(r.exitCode === 0 || r.exitCode === 1);
  }
}
