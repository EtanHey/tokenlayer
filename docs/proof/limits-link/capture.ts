// Usage limits opened from an old link that carries a choice, before and after: /?forecast=pace&pace=24h#limits.
// Real server and pages, two invented accounts, no store. Each account used little until 3 h ago and more since, so the
// 24 h pace draws another line than the default view (here its rough estimate, since there is no month of history).
// From the repo root, first unpack the base source into the git-ignored .local folder:
//   mkdir -p .local/proof-base && git archive 13bcaabbcfb43c93168101f837b80a00b14c64bc src ratchet | tar -x -C .local/proof-base
// then: bun docs/proof/limits-link/capture.ts <path of an installed playwright module>
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { labelHash } from "../../../src/lib/hash";
import { fakeHub, state } from "../../../tests/fable/fixtures";

const { chromium } = await import(resolve(process.argv[2] || "node_modules/playwright", "index.mjs"));
const LINK = "/?forecast=pace&pace=24h#limits";
const dir = import.meta.dir, now = Date.now(), HOUR = 3_600_000;
const accounts = [{ id: "a", used: 0.52, reset: now + 60 * HOUR }, { id: "b", used: 0.31, reset: now + 84 * HOUR }];
const seconds = (t: number) => String(Math.floor(t / 1000));
const hub = fakeHub();
for (const [i, a] of accounts.entries()) {
  hub.obs[i]!.quota!.observed_at = new Date(now - 60_000).toISOString();
  Object.assign(hub.obs[i]!.quota!.signals!, { "Anthropic-Ratelimit-Unified-7d-Utilization": String(a.used),
    "Anthropic-Ratelimit-Unified-7d-Reset": seconds(a.reset), "Anthropic-Ratelimit-Unified-7d_oi-Reset": seconds(a.reset) });
}
/** The weekly level `ago` hours back: 2 points an hour in the last 3 h, a quarter of a point an hour before that. */
const level = (a: typeof accounts[number], ago: number) => Math.max(0, a.used - 0.02 * Math.min(ago, 3) - 0.0025 * Math.max(0, ago - 3));
const pace = (hours: number) => accounts.flatMap(a => Array.from({ length: hours * 6 }, (_, i) => hours - (i + 1) / 6)
  .map(ago => ({ credential: labelHash(a.id), window: "weekly", at: now - 60_000 - ago * HOUR, u: level(a, ago), reset: seconds(a.reset) })));
const hourly = accounts.flatMap(a => Array.from({ length: 48 }, (_, i) => {
  const ago = 47 - i, hour = Math.floor(now / HOUR) * HOUR - ago * HOUR;
  return { credential: labelHash(a.id), hour, requests: 1, reset: seconds(a.reset), u: level(a, ago), fu: null, read_at: Math.min(now - 60_000, hour + HOUR / 2) };
}));
const ch = { queryJSON: async (sql: string): Promise<any> => {
  if (sql.includes("ARRAY JOIN")) return pace(Number(/INTERVAL (\d+) HOUR/.exec(sql)![1]));
  if (sql.includes("AS read_at")) return hourly;
  if (sql.includes("AS now")) return [{ now }];
  return [];
} };
const statePath = resolve(".local/proof-state.json");
await Bun.write(statePath, JSON.stringify({ ...state(), mode: "partition" }));

const browser = await chromium.launch(); // Headless, its own.
try {
  await Promise.all(["before", "after"].flatMap(side => [1440, 390].map(async width => {
    const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
    const { createHandler } = await import(root + "/server.ts");
    const { page } = await import(root + "/page.ts");
    const handler = createHandler({ page, path: statePath, events: statePath + ".events", hub, ch, vendors: async () => ({ vendors: {} }),
      forecastScores: () => ({ scores: null, last: null }), origin: "https://dash.test", logins: ["fixture"], secret: "fixture", identityKey: null });
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "dark" });
    try {
      const tab = await context.newPage(), reads: string[] = [];
      await tab.clock.setFixedTime(new Date(now));
      await tab.route(/./, async (route: any) => {
        const url = new URL(route.request().url());
        if (url.origin !== "https://dash.test") return route.abort();
        if (url.pathname === "/api/overview") reads.push(url.search);
        const res = await handler(new Request(url, { headers: { "Tailscale-User-Login": "fixture" } }));
        await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
      });
      await tab.goto("https://dash.test" + LINK);
      await tab.locator('#limits article[data-lab="claude"] svg.chart path').first().waitFor({ timeout: 10_000 });
      await tab.evaluate(() => document.fonts.ready);
      const seen = { address: tab.url().replace("https://dash.test", ""), reads,
        prediction: await tab.locator('#forecast-view [aria-pressed="true"]').innerText(),
        lookback: await tab.locator("#burn-group").isVisible() ? await tab.locator('#burn-window [aria-pressed="true"]').innerText() : "not shown",
        sideways: await tab.evaluate(() => document.documentElement.scrollWidth > innerWidth) };
      console.log(side, width, JSON.stringify(seen));
      assert.deepEqual(seen, side === "before"
        ? { address: "/", reads: ["?window=3h"], prediction: "Usual week", lookback: "not shown", sideways: false }
        : { address: "/?forecast=pace&pace=24h", reads: ["?window=24h"], prediction: "Recent pace", lookback: "24h", sideways: false });
      await tab.screenshot({ animations: "disabled", path: `${dir}/${width}-${side}.png` });
    } finally { await context.close(); }
  })));
} finally { await browser.close(); }
for (const width of [1440, 390]) for (const fuzz of [0, 5]) {
  const base = `${dir}/${width}`;
  const r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%",
    base + "-before.png", base + "-after.png", `${base}-diff-${fuzz}.png`]);
  console.log(`${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
  assert.equal(r.exitCode, 1); // 1 = the pictures differ.
}
