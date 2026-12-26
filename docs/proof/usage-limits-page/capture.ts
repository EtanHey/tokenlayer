// Usage limits, before and after, over the same invented readings (tests/dashboard/fixtures/limits.ts), and a recording of
// the readout and the switch. From the repo root, first unpack main into the git-ignored .local folder:
//   mkdir -p .local/proof-base && git archive 50ca826f5eec1a1960b8e78f858bca2dff239e6d | tar -x -C .local/proof-base
// then: bun docs/proof/usage-limits-page/capture.ts <path of an installed playwright module> [path of a headless Chrome]
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { limitsDashboard, SATURDAY, type SceneName } from "../../../tests/dashboard/fixtures/limits";

const { chromium } = await import(resolve(process.argv[2] || "node_modules/playwright", "index.mjs"));
const dir = import.meta.dir, frames = resolve(".local/proof-frames");
Date.now = () => SATURDAY; // one time for the server, the readings and the page
const browser = await chromium.launch({ executablePath: process.argv[3] }); // Headless, its own.
type Side = "before" | "after";
async function open(side: Side, scene: SceneName, width: number, height: number, scale = 1) {
  const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
  const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts");
  const d = limitsDashboard({ scene, now: () => SATURDAY, createHandler, page });
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, colorScheme: "dark", hasTouch: width < 600 });
  const tab = await context.newPage();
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
  await tab.getByText(side === "before" ? "Remaining" : "Claude", { exact: true }).first().waitFor();
  await tab.waitForTimeout(side === "before" ? 900 : 200);
  await tab.evaluate(() => document.fonts.ready);
  return { tab, context };
}
async function picture(name: string, side: Side, scene: SceneName, width: number, act?: (tab: any) => Promise<unknown>, fullPage = false) {
  const { tab, context } = await open(side, scene, width, width < 600 ? 1440 : 920);
  if (act) { await act(tab); await tab.waitForTimeout(250); }
  if (side === "after") assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, name);
  await tab.screenshot({ path: `${dir}/${name}.png`, animations: "disabled", fullPage });
  await context.close();
}
const over = (share: number) => async (tab: any) => {
  const b = await tab.locator("#claude .plot").boundingBox();
  await tab.mouse.move(b.x + b.width * share, b.y + 60);
};
try {
  for (const width of [1440, 390]) {
    await picture(`${width}-before`, "before", "usual", width);
    await picture(`${width}-before-whole-page`, "before", "usual", width, undefined, true);
    await picture(`${width}-after`, "after", "usual", width);
    for (const fuzz of [0, 5]) {
      const base = `${dir}/${width}`, r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", base + "-before.png", base + "-after.png", `${base}-diff-${fuzz}.png`]);
      console.log(`${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
      assert.equal(r.exitCode, 1);
    }
    for (const scene of ["empty", "unknown"] as const) await picture(`${width}-${scene}`, "after", scene, width);
    await picture(`${width}-accounts`, "after", "usual", width, (tab) => tab.locator("#claude .accts").click());
  }
  await picture("1440-readout", "after", "usual", 1440, over(0.62));

  // The recording: the readout walks along the line, then the switch goes to Fable and back. Frames are taken as fast as
  // they come and kept at the pace they were taken.
  mkdirSync(frames, { recursive: true });
  const { tab, context } = await open("after", "usual", 1200, 920);
  const list: string[] = [];
  let n = 0;
  const frame = async (seconds: number) => {
    const file = `${frames}/${String(++n).padStart(3, "0")}.png`;
    await tab.screenshot({ path: file });
    list.push(`file '${file}'\nduration ${seconds}`);
  };
  const b = await tab.locator("#claude .plot").boundingBox();
  await frame(0.8);
  for (let i = 0; i <= 44; i++) { await tab.mouse.move(b.x + b.width * (0.2 + 0.74 * i / 44), b.y + 70); await frame(0.07); }
  await tab.mouse.move(b.x - 200, b.y + b.height - 12);
  await frame(0.6);
  for (const i of [1, 0]) { await tab.locator("#claude .seg button").nth(i).click(); await tab.waitForTimeout(220); await frame(1.1); }
  await context.close();
  const listed = `${frames}/list.txt`;
  await Bun.write(listed, list.join("\n") + `\nfile '${frames}/${String(n).padStart(3, "0")}.png'\n`);
  const r = Bun.spawnSync(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", listed, "-vf",
    "scale=900:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=none", `${dir}/readout-and-switch.gif`]);
  assert.equal(r.exitCode, 0, r.stderr.toString());
  for (const f of readdirSync(frames)) unlinkSync(`${frames}/${f}`);
} finally { await browser.close(); }
