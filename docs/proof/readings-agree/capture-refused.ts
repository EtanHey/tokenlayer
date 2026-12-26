// The Claude card when Claude refused an account yesterday at 97% and nothing has gone through it since: before, "First
// empty" said the account is used up now. Page and server both come from the old commit on the "before" side.
// From the repo root, with an empty HOME so that no live file can be read:
//   mkdir -p .local/home .local/base && git archive 59595f5c1843766e5154c09f121155a74a29e2b6 src tests ratchet scripts package.json | tar -x -C .local/base
//   HOME=$PWD/.local/home PLAYWRIGHT_BROWSERS_PATH=<browsers> bun docs/proof/readings-agree/capture-refused.ts <installed playwright module>
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { labelHash } from "../../../src/lib/hash";
import { fakeHub, state } from "../../../tests/fable/fixtures";

assert.equal(homedir(), resolve(".local/home"), "run with the empty HOME");
const { chromium } = await import(resolve(process.argv[2]!, "index.mjs"));
const dir = import.meta.dir, MIN = 60_000, H = 60 * MIN, now = Date.now(), iso = (t: number) => new Date(t).toISOString();
await Bun.write(".local/proof-state.json", JSON.stringify({ ...state(), mode: "partition", fableAccount: "a" }));

// Account a: 97% used and refused 20 h ago, reset in 24 h, no request since. Account b: read a minute ago, plenty left.
const accounts = [{ id: "a", used: 0.97, status: "rejected", read: 20 * H, back: 24, hour: 0.012 },
  { id: "b", used: 0.4, status: "allowed", read: MIN, back: 130, hour: 0.004 }];
const secs = (h: number) => String(Math.floor((now + h * H) / 1000));
const hub = fakeHub();
for (const [i, a] of accounts.entries()) {
  hub.obs[i]!.quota!.observed_at = iso(now - a.read);
  Object.assign(hub.obs[i]!.quota!.signals!, { "Anthropic-Ratelimit-Unified-7d-Utilization": String(a.used),
    "Anthropic-Ratelimit-Unified-7d-Status": a.status, "Anthropic-Ratelimit-Unified-7d-Reset": secs(a.back) });
}
const rows = accounts.flatMap((a) => Array.from({ length: 48 }, (_, i) => {
  const read_at = now - a.read - (47 - i) * H / 2;
  return { credential: labelHash(a.id), window: "weekly", at: read_at, read_at, hour: Math.floor(read_at / H) * H, requests: 1,
    reset: secs(a.back), u: a.used - ((47 - i) / 2) * a.hour, fu: null };
}));
const answer = async (sql: string) => (sql.includes("weekly_requests") ? accounts.map((a) => ({ credential: labelHash(a.id), weekly_requests: 0, fable_requests: 0 }))
  : sql.includes(" AS available") ? [] : sql.includes("ARRAY JOIN") ? rows.filter((r) => r.at > now - 3 * H) : sql.includes("AS read_at") ? rows : []) as any;

const browser = await chromium.launch(); // Headless, its own.
try {
  for (const side of ["before", "after"]) {
    const src = resolve(side === "before" ? ".local/base/src/dashboard" : "src/dashboard");
    const [{ page }, { overviewSource }, { createHandler }] = await Promise.all(["page", "overview-source", "server"].map((f) => import(`${src}/${f}.ts`)));
    const source = overviewSource(await Bun.file(`${src}/overview.js`).text());
    const handler = createHandler({ page, path: resolve(".local/proof-state.json"), events: resolve(".local/no-events.jsonl"), hub: hub as any,
      ch: { queryJSON: answer }, vendors: async () => ({ observed_at: iso(now), vendors: {} }) as any, handReading: async () => null, agyQuota: async () => null,
      m4: async () => ({ state: "missing", usage: null, fetched_at: null }),
      origin: "https://dash.test", logins: ["fixture"], secret: "fixture", identityKey: null });
    for (const width of [1440, 390]) {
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
          await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
        });
        await tab.goto("https://dash.test/?forecast=pace&pace=3h");
        const card = tab.locator('article[data-lab="claude"]');
        await tab.locator("#provider-tabs .tab", { hasText: "Claude" }).click();
        await card.locator("svg.chart path").first().waitFor({ timeout: 8000 });
        await tab.evaluate(() => document.fonts.ready);
        await card.scrollIntoViewIfNeeded();
        await card.screenshot({ animations: "disabled", path: `${dir}/refused-${width}-${side}.png` });
        console.log(`refused ${width} ${side}: ${(await card.innerText()).replace(/\s+/g, " ")}`);
        assert.deepEqual(faults, []);
      } finally { await context.close(); }
    }
  }
} finally { await browser.close(); }
for (const width of [1440, 390]) for (const fuzz of [0, 5]) {
  const base = `${dir}/refused-${width}`;
  const r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", base + "-before.png", base + "-after.png", `${base}-diff-${fuzz}.png`]);
  console.log(`refused ${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
  assert(r.exitCode === 0 || r.exitCode === 1);
}
