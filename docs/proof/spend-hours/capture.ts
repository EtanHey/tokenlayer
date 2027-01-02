// The Spend page before and after hours are stored: it must look the same. Invented history only
// (tests/dashboard/fixtures/spend.ts). From the repo root, first unpack the base into the git-ignored .local folder:
//   mkdir -p .local/proof-base && git archive c24eb33b60fb4cfffef5771115f2888d2bc2c392 | tar -x -C .local/proof-base
// then: bun docs/proof/spend-hours/capture.ts <path of an installed playwright module>
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { SATURDAY, spendDashboard } from "../../../tests/dashboard/fixtures/spend";

const { chromium } = await import(resolve(process.argv[2]!, "index.mjs"));
const dir = import.meta.dir, at = SATURDAY - 2 * 864e5 + 37 * 60_000;
Date.now = () => at; // one time for the server, the store and the page: a Thursday
const browser = await chromium.launch();
async function picture(side: "before" | "after", width: number) {
  const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
  const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts");
  const d = spendDashboard({ now: () => at, createHandler, page }), phone = width < 600;
  const context = await browser.newContext({ viewport: { width, height: phone ? 1240 : 900 }, colorScheme: "dark", hasTouch: phone, isMobile: phone }), tab = await context.newPage();
  tab.on("pageerror", (e: Error) => { throw e; });
  await tab.addInitScript(`Date.now = () => ${at};`);
  await tab.route("**/*", async (route: any) => {
    const q = route.request(), url = new URL(q.url());
    if (url.origin !== "https://dash.test") return route.abort();
    const r = await d.ask(url.pathname + url.search, { headers: q.headers() });
    await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) });
  });
  await tab.goto("https://dash.test/spend");
  await tab.locator("#refresh-now:not([aria-busy=true])").waitFor({ state: "attached" });
  await tab.waitForTimeout(500);
  assert.ok(await tab.locator(".project").count() > 3, `${side} ${width}: the projects are drawn`);
  await tab.screenshot({ path: `${dir}/spend-${width}-${side}.png`, animations: "disabled" });
  await context.close();
}
try {
  for (const width of [1440, 390]) {
    await picture("before", width);
    await picture("after", width);
    for (const fuzz of [0, 5]) {
      const base = `${dir}/spend-${width}-`, r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", `${base}before.png`, `${base}after.png`, `${base}diff-${fuzz}.png`]);
      console.log(`${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
    }
  }
} finally { await browser.close(); }
