// The Usage limits page at the recent pace, before and after, from the same invented readings. Two cards: a Claude account
// that is used up, and Codex when its five-hour window is the tightest limit. Only overview.js differs between the sides.
// From the repo root, with an empty HOME so that no live file can be read:
//   mkdir -p .local/home && git show 13bcaabbcfb43c93168101f837b80a00b14c64bc:src/dashboard/overview.js > .local/base-overview.js
//   HOME=$PWD/.local/home PLAYWRIGHT_BROWSERS_PATH=<browsers> bun docs/proof/readings-agree/capture.ts <installed playwright module>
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
const dir = import.meta.dir, MIN = 60_000, H = 60 * MIN, now = Date.now(), iso = (t: number) => new Date(t).toISOString();
await Bun.write(".local/proof-state.json", JSON.stringify({ ...state(), mode: "partition", fableAccount: "a" }));

// Claude: account a reached 100% a minute ago and comes back in 24 h; account b has plenty left.
const accounts = [{ id: "a", used: 1, back: 24, hour: 0.012 }, { id: "b", used: 0.4, back: 130, hour: 0.004 }];
const secs = (h: number) => String(Math.floor((now + h * H) / 1000));
const hub = fakeHub();
for (const [i, a] of accounts.entries()) {
  hub.obs[i]!.quota!.observed_at = iso(now - MIN);
  Object.assign(hub.obs[i]!.quota!.signals!, { "Anthropic-Ratelimit-Unified-7d-Utilization": String(a.used), "Anthropic-Ratelimit-Unified-7d-Reset": secs(a.back) });
}
const pace = accounts.flatMap((a) => Array.from({ length: 12 }, (_, i) => ({ credential: labelHash(a.id), window: "weekly",
  at: now - (111 - i * 10) * MIN, u: a.used - ((111 - i * 10) * a.hour) / 60, reset: secs(a.back) })));
const history = accounts.flatMap((a) => Array.from({ length: 48 }, (_, i) => {
  const hour = Math.floor(now / H) * H - (47 - i) * H, read_at = Math.min(now - MIN, hour + H / 2);
  return { credential: labelHash(a.id), hour, requests: 1, reset: secs(a.back), u: a.used - ((now - read_at) / H) * a.hour, fu: null, read_at };
}));
// Codex: five-hour windows filling at 7 points an hour, one after the other; the current one resets in an hour.
const five = Array.from({ length: 48 }, (_, i) => 48 - i).map((h) => ({ hour: iso(now - h * H), read_at: iso(now - h * H),
  pct: 2 + 7 * ((((4 - h) % 5) + 5) % 5), window: "5h", reset_at: null }));
const codex = { name: "Codex", pct: 30, window: "5h", kind: "session", resets_at: iso(now + H), observed_at: iso(now - 1000), stale: false, stale_reason: null,
  history: five, windows: [{ id: "primary", kind: "session", window: "5h", pct: 30, resets_at: iso(now + H) },
    { id: "secondary", kind: "weekly", window: "7d", pct: 12, resets_at: iso(now + 90 * H) }] };
const handler = createHandler({ page, path: resolve(".local/proof-state.json"), events: resolve(".local/no-events.jsonl"), hub: hub as any,
  ch: { queryJSON: async (sql: string) => (sql.includes(" AS available") ? [] : sql.includes("ARRAY JOIN") ? pace : sql.includes("AS read_at") ? history : []) as any },
  vendors: async () => ({ observed_at: iso(now), vendors: { codex } }) as any, handReading: async () => null, agyQuota: async () => null,
  m4: async () => ({ state: "missing", usage: null, fetched_at: null }),
  origin: "https://dash.test", logins: ["fixture"], secret: "fixture", identityKey: null });

const SHOTS = [{ name: "used-up", lab: "claude", chip: `[data-acct="${labelHash("a")}"]` }, { name: "five-hour", lab: "codex", chip: null }];
const bodies = new Map<string, string>(); // each answer once, so both sides draw the same bytes
const browser = await chromium.launch(); // Headless, its own.
try {
  for (const side of ["before", "after"]) for (const width of [1440, 390]) {
    const source = overviewSource(await Bun.file(side === "before" ? ".local/base-overview.js" : "src/dashboard/overview.js").text());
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
        if (url.pathname.startsWith("/api/")) body = bodies.get(url.href) ?? bodies.set(url.href, body.toString()).get(url.href)!;
        await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body });
      });
      await tab.goto("https://dash.test/?forecast=pace&pace=3h");
      for (const { name, lab, chip } of SHOTS) {
        const card = tab.locator(`article[data-lab="${lab}"]`);
        await tab.locator(`#provider-tabs .tab`, { hasText: lab === "claude" ? "Claude" : "Codex" }).click();
        await card.locator("svg.chart path").first().waitFor({ timeout: 8000 });
        if (chip) await card.locator(chip).click();
        await tab.evaluate(() => document.fonts.ready);
        await card.scrollIntoViewIfNeeded();
        await card.screenshot({ animations: "disabled", path: `${dir}/${name}-${width}-${side}.png` });
        console.log(`${name} ${width} ${side}: ${(await card.innerText()).replace(/\s+/g, " ")}`);
      }
      assert.deepEqual(faults, []);
    } finally { await context.close(); }
  }
} finally { await browser.close(); }
for (const { name } of SHOTS) for (const width of [1440, 390]) for (const fuzz of [0, 5]) {
  const base = `${dir}/${name}-${width}`;
  const r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", base + "-before.png", base + "-after.png", `${base}-diff-${fuzz}.png`]);
  console.log(`${name} ${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
  assert(r.exitCode === 0 || r.exitCode === 1);
}
