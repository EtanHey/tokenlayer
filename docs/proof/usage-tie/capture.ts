// No page reads the /api/usage tie rule. Usage limits must match main pixel for pixel.
// mkdir -p .local/proof-base && git archive 492916e0 src ratchet | tar -x -C .local/proof-base
// bun docs/proof/usage-tie/capture.ts <path to playwright>
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { limitsDashboard, SATURDAY } from "../../../tests/dashboard/fixtures/limits";

const { chromium } = await import(resolve(process.argv[2] || "node_modules/playwright", "index.mjs"));
const dir = import.meta.dir;
Date.now = () => SATURDAY; // one time for the server, the readings and the page
const browser = await chromium.launch(); // Headless, its own.
type Side = "before" | "after";
async function capture(side: Side, width: number, height: number) {
  const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
  const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts");
  const d = limitsDashboard({ scene: "weekend", now: () => SATURDAY, createHandler, page }), phone = width < 600;
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: "dark", hasTouch: phone, isMobile: phone }), tab = await context.newPage();
  tab.on("pageerror", (e: Error) => { throw e; });
  await tab.clock.setFixedTime(new Date(SATURDAY));
  await tab.route("**/*", async (route: any) => {
    const q = route.request(), url = new URL(q.url());
    if (url.origin !== "https://dash.test") return route.abort();
    const r = await d.ask(url.pathname + url.search, { method: q.method(), headers: q.headers(), body: q.postData() ?? undefined });
    await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) });
  });
  await tab.goto("https://dash.test/");
  await tab.locator("#refresh-now:not([aria-busy=true])").waitFor();
  await tab.evaluate(() => document.fonts.ready);
  await tab.locator(".pool").first().waitFor();
  await tab.screenshot({ path: `${dir}/${width}-${side}.png`, animations: "disabled" });
  await context.close();
}
try {
  for (const width of [1440, 390]) {
    for (const side of ["before", "after"] as const) await capture(side, width, width === 390 ? 1440 : 920);
    for (const fuzz of [0, 5]) {
      const prefix = `${dir}/${width}`;
      const r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%",
        prefix + "-before.png", prefix + "-after.png", prefix + `-diff-${fuzz}.png`]);
      const count = r.stderr.toString().trim();
      console.log(`${width} px, ${fuzz}%: ${count} pixels differ`);
      assert.equal(r.exitCode, 0, count);
      assert.equal(parseFloat(count), 0);
    }
  }
} finally { await browser.close(); }
