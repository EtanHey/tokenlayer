// The Usage limits page, Codex tab, before and after: each side's own collector stores the same invented readings.
// Replay from cbccdb07514a0e0b6fc1eafcff15a4e00404eafa. The current server returns 404 for /api/vendors.
// From that repo root, first unpack the base source into the git-ignored .local folder:
//   mkdir -p .local/proof-base .local/home && git archive dc7b75b71006b3028de2276a340c8032ffb409ce | tar -x -C .local/proof-base
// then, with an empty HOME so that no live file can be read:
//   HOME=$PWD/.local/home PLAYWRIGHT_BROWSERS_PATH=<browsers> bun docs/proof/vendor-retry/capture.ts <installed playwright module>
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { startLocalClickHouse } from "../../../src/lib/local-clickhouse";
import { applySchema } from "../../../src/lib/schema";
import { envelope } from "../../../src/usage/vendor-transfer";
import { fakeHub } from "../../../tests/fable/fixtures";

assert.equal(homedir(), resolve(".local/home"), "run with the empty HOME");
const { chromium } = await import(resolve(process.argv[2]!, "index.mjs"));
const dir = import.meta.dir, H = 3_600_000, now = Date.now(), iso = (t: number) => new Date(t).toISOString();
const start = now - 120 * H, resets_at = iso(start + 168 * H);
const reading = (t: number) => ({ codex: { pct: Math.round((t - start) / H * 0.55), window: "7d", observed_at: iso(t), resets_at, stale: false } });
const pages = new Map<number, string>();
let served: unknown;
const browser = await chromium.launch(); // Headless, its own.
try {
  for (const side of ["before", "after"]) {
    const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
    const { createHandler } = await import(root + "/server.ts");
    const { page } = await import(root + "/page.ts");
    const { vendorCollector } = await import(root + "/vendor-history.ts");
    const { readVendorSnapshot } = await import(root + "/vendors.ts");
    const ch = await startLocalClickHouse({ prepare: applySchema });
    try {
      let inserts = 0, t = start;
      const snapshot = () => readVendorSnapshot(async () => ({ mtimeMs: t, text: JSON.stringify(envelope(reading(t), t)) }), t);
      const poll = vendorCollector({ queryJSON: ch.client.queryJSON.bind(ch.client),
        insert: (...args: Parameters<typeof ch.client.insert>) => { inserts++; return ch.client.insert(...args); } }, snapshot, () => t);
      for (; t <= now; t += H) for (let i = 0; i < 3; i++) await poll();
      t = now;
      console.log(`${side}: ${inserts} inserts for 121 readings polled 3 times each`);
      const handler = createHandler({ page, path: resolve(".local/no-state.json"), hub: fakeHub(), ch: ch.client, vendorSnapshot: snapshot,
        origin: "https://dash.test", logins: ["fixture"], secret: "fixture", identityKey: null });
      const ask = (url: URL) => handler(new Request(url, { headers: { "Tailscale-User-Login": "fixture" } }));
      const response = await ask(new URL("https://dash.test/api/vendors"));
      assert.equal(response.status, 200, "Replay this capture at its historical revision. The vendor endpoint was retired.");
      const { history, history_coverage } = (await response.json()).vendors.codex;
      assert(history.length > 100);
      if (side === "before") served = { history, history_coverage }; else assert.deepEqual({ history, history_coverage }, served);
      for (const width of [1440, 390]) {
        const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "dark" });
        try {
          const tab = await context.newPage();
          await tab.clock.setFixedTime(new Date(now));
          await tab.route("**/*", async (route: any) => {
            const url = new URL(route.request().url());
            if (url.origin !== "https://dash.test") return route.abort();
            const res = await ask(url);
            let body: string | Buffer = Buffer.from(await res.arrayBuffer());
            // The page prints the time of the server's read ("Updated 12:34"): the same one on both sides.
            if (url.pathname === "/api/overview") body = JSON.stringify({ ...JSON.parse(body.toString()), as_of: iso(now) });
            await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body });
          });
          await tab.goto("https://dash.test/");
          await tab.locator("#provider-tabs").getByText("Codex").click();
          const card = tab.locator('article[data-lab="codex"]');
          await card.waitFor({ timeout: 8000 });
          await tab.evaluate(() => document.fonts.ready);
          await tab.screenshot({ animations: "disabled", path: `${dir}/${width}-${side}.png` });
          const text = await card.innerText();
          if (side === "before") { pages.set(width, text); if (width === 1440) console.log(text); } else assert.equal(text, pages.get(width));
        } finally { await context.close(); }
      }
    } finally { await ch.stop(); }
  }
} finally { await browser.close(); }
for (const width of [1440, 390]) for (const fuzz of [0, 5]) {
  const base = `${dir}/${width}`;
  const r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%",
    base + "-before.png", base + "-after.png", `${base}-diff-${fuzz}.png`]);
  console.log(`${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
  assert(r.exitCode === 0 || r.exitCode === 1);
}
