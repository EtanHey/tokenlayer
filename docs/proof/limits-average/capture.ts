// Usage limits, before and after the dotted line of an average week, over the same invented readings
// (tests/dashboard/fixtures/limits.ts). From the repo root, first unpack main into the git-ignored .local folder:
//   mkdir -p .local/proof-base && git archive bbbe72bf | tar -x -C .local/proof-base
// then: bun docs/proof/limits-average/capture.ts <path of an installed playwright module> [path of a headless Chrome]
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { limitsDashboard, SATURDAY, type SceneName } from "../../../tests/dashboard/fixtures/limits";

const { chromium } = await import(resolve(process.argv[2] || "node_modules/playwright", "index.mjs"));
const dir = import.meta.dir, frames = resolve(".local/proof-frames");
Date.now = () => SATURDAY; // one time for the server, the readings and the page
const browser = await chromium.launch({ executablePath: process.argv[3] }); // Headless, its own.
type Side = "before" | "after";
async function open(side: Side, scene: SceneName, width: number, height: number) {
  const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
  const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts");
  const d = limitsDashboard({ scene, now: () => SATURDAY, createHandler, page }), phone = width < 600;
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: "dark", hasTouch: phone, isMobile: phone }), tab = await context.newPage();
  tab.on("pageerror", (e: Error) => { throw e; });
  await tab.clock.setFixedTime(new Date(SATURDAY));
  await tab.route("**/*", async (route: any) => {
    const q = route.request(), url = new URL(q.url());
    if (url.origin !== "https://dash.test") return route.abort();
    const r = await d.ask(url.pathname + url.search, { method: q.method(), headers: q.headers(), body: q.postData() ?? undefined });
    await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) }).catch(() => {});
  });
  await tab.goto("https://dash.test/");
  await tab.locator("#refresh-now:not([aria-busy=true])").waitFor();
  if (side === "after") await tab.locator(".line.usual").first().waitFor({ state: "attached" });
  await tab.evaluate(() => document.fonts.ready);
  await tab.waitForTimeout(200);
  return { tab, context };
}
async function picture(name: string, side: Side, width: number, scene: SceneName = "busy", act?: (tab: any) => Promise<unknown>) {
  const { tab, context } = await open(side, scene, width, width < 600 ? 1440 : 920);
  if (act) { await act(tab); await tab.waitForTimeout(300); }
  assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, name);
  await tab.screenshot({ path: `${dir}/${name}.png`, animations: "disabled" });
  await context.close();
}
const at = async (tab: any, card: string, part: number) => { const b = await tab.locator(card + " .plot").boundingBox(); return [b.x + b.width * part, b.y + 70] as const; };
try {
  await Promise.all([1440, 390].map(async (width) => {
    const phone = width < 600, read = async (tab: any) => { const [x, y] = await at(tab, "#claude", phone ? 0.55 : 0.5); if (phone) await tab.touchscreen.tap(x, y); else await tab.mouse.move(x, y); };
    await Promise.all([picture(`${width}-before`, "before", width), picture(`${width}-after`, "after", width), picture(`${width}-close`, "after", width, "close"), picture(`${width}-weekend`, "after", width, "weekend"),
      picture(`${width}-lasts`, "after", width, "never"), picture(`${width}-empty`, "after", width, "empty"), picture(`${width}-readout`, "after", width, "busy", read),
      picture(`${width}-accounts`, "after", width, "busy", (tab) => tab.locator("#claude .accts").click()),
      picture(`${width}-fable`, "after", width, "busy", (tab) => tab.locator("#claude .seg button").nth(1).click()),
      picture(`${width}-one-week`, "after", width, "busy", (tab) => tab.locator("#earlier").click())]);
    for (const fuzz of [0, 5]) {
      const base = `${dir}/${width}-`, r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", `${base}before.png`, `${base}after.png`, `${base}diff-${fuzz}.png`]);
      console.log(`${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
      assert.equal(r.exitCode, 1);
    }
  }));

  // The recording: the pointer goes along Claude's line past both ends, then the switch to Fable and back.
  mkdirSync(frames, { recursive: true });
  const { tab, context } = await open("after", "busy", 1200, 920);
  const shots: { file: string; at: number }[] = [], start = performance.now();
  const film = async (ms: number) => { for (const until = performance.now() + ms; performance.now() < until;) {
    const file = `${frames}/${String(shots.length + 1).padStart(3, "0")}.png`;
    shots.push({ file, at: performance.now() - start });
    await tab.screenshot({ path: file });
  } };
  await film(700);
  for (let i = 0; i <= 36; i++) { await tab.mouse.move(...await at(tab, "#claude", 0.3 + 0.6 * i / 36)); await film(1); }
  await film(500);
  for (const i of [1, 0]) { await tab.locator("#claude .seg button").nth(i).click(); await film(1100); }
  await context.close();
  const listed = `${frames}/list.txt`, end = performance.now() - start;
  await Bun.write(listed, shots.map((s, i) => `file '${s.file}'\nduration ${(((shots[i + 1]?.at ?? end) - s.at) / 1000).toFixed(3)}`).join("\n") + `\nfile '${shots.at(-1)!.file}'\n`);
  const r = Bun.spawnSync(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", listed, "-vf",
    "fps=20,scale=900:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=none", `${dir}/both-paces.gif`]);
  assert.equal(r.exitCode, 0, r.stderr.toString());
  for (const f of readdirSync(frames)) unlinkSync(`${frames}/${f}`);
  console.log(`${shots.length} frames`);
} finally { await browser.close(); }
