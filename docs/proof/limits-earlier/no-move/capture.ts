// Usage limits one week back, before and after "now" went from beside the big number, over the same invented readings, and
// both side by side while somebody steps back and forth. From the repo root, first unpack main into the git-ignored .local folder:
//   mkdir -p .local/proof-base && git archive 576d3dcd | tar -x -C .local/proof-base
// then: bun docs/proof/limits-earlier/no-move/capture.ts <path of an installed playwright module> [path of a headless Chrome]
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { limitsDashboard, SATURDAY } from "../../../../tests/dashboard/fixtures/limits";

const { chromium } = await import(resolve(process.argv[2] || "node_modules/playwright", "index.mjs"));
const dir = import.meta.dir, frame = (name: string) => resolve(`.local/no-move-${name}.png`);
Date.now = () => SATURDAY; // one time for the server, the readings and the page
const browser = await chromium.launch({ executablePath: process.argv[3] }); // Headless, its own.
type Side = "before" | "after";
async function open(side: Side, width: number, height: number) {
  const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
  const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts");
  // "never": Claude has 193% left, a number as wide as the one that took the second line.
  const d = limitsDashboard({ scene: "never", now: () => SATURDAY, createHandler, page }), phone = width < 600;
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
  await tab.waitForTimeout(200);
  return { tab, context };
}
const step = async (tab: any, id: string) => {
  await tab.locator(id).click();
  await tab.locator(".pool .wait").first().waitFor({ state: "detached" });
  await tab.mouse.move(2, 2);
  await tab.waitForTimeout(300);
};
const run = (...cmd: string[]) => { const r = Bun.spawnSync(cmd); return { code: r.exitCode, said: r.stderr.toString().trim() }; };
try {
  for (const width of [1440, 390]) {
    for (const side of ["before", "after"] as const) {
      const { tab, context } = await open(side, width, width < 600 ? 1440 : 920);
      const tops = () => tab.evaluate(() => [...document.querySelectorAll(".pool")].map((c) => Math.round(c.getBoundingClientRect().top * 10) / 10));
      const now = await tops();
      if (width === 390) await tab.screenshot({ path: frame(side + "-now"), animations: "disabled" });
      await step(tab, "#earlier");
      const back = await tops();
      console.log(`${width} px, ${side}: the four cards move by ${back.map((y: number, i: number) => Math.round((y - now[i]) * 10) / 10).join(", ")} px`);
      if (width === 390) await tab.screenshot({ path: frame(side + "-back"), animations: "disabled" });
      await tab.screenshot({ path: `${dir}/${width}-${side}.png`, animations: "disabled" });
      await context.close();
    }
    for (const fuzz of [0, 5]) {
      const r = run("magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", `${dir}/${width}-before.png`, `${dir}/${width}-after.png`, `${dir}/${width}-diff-${fuzz}.png`);
      console.log(`${width} px, ${fuzz}%: ${r.said} pixels differ`);
      assert.equal(r.code, 1);
    }
  }
  // Main at the left, this branch at the right: now, one week back, and again.
  for (const at of ["now", "back"]) assert.equal(run("magick", frame("before-" + at), "(", "-size", "24x1440", "xc:#333", ")", frame("after-" + at), "+append", "-crop", "804x1100+0+0", "+repage", frame(at)).code, 0);
  assert.equal(run("magick", "-delay", "90", frame("now"), frame("back"), "-loop", "0", "-layers", "optimize", `${dir}/back-and-forth.gif`).code, 0);
} finally { await browser.close(); }
