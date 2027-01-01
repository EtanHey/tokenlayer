// The API credits under the cards of Usage limits, before and after, over the same invented readings, and a recording of the
// readout. From the repo root, first unpack main into the git-ignored .local folder:
//   mkdir -p .local/proof-base && git archive 8c8afd4f2a3583ef8ef82fad4097d06c23aa9657 | tar -x -C .local/proof-base
// then: bun docs/proof/api-credits/capture.ts <path of an installed playwright module> [path of a headless Chrome]
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import type { CreditsAnswer } from "../../../src/dashboard/credits-source";
import { limitsDashboard, SATURDAY } from "../../../tests/dashboard/fixtures/limits";

const { chromium } = await import(resolve(process.argv[2] || "node_modules/playwright", "index.mjs"));
const dir = import.meta.dir, frames = resolve(".local/proof-frames"), H = 3_600_000, DAY = 24 * H;
Date.now = () => SATURDAY; // one time for the server, the readings and the page
const iso = (days: number) => new Date(SATURDAY + days * DAY).toISOString();
type Part = NonNullable<CreditsAnswer>;
const row = (o: Partial<Part["credits"][number]>) => ({ id: "x", service: "OpenAI", account: "harbor.example", usd: 200, left: 200, loose: false, expires: iso(20), since: iso(-9), before: 0, spent: [], ...o });
const three: Part = { at: iso(0), old: false, credits: [
  row({ id: "ending", left: 153.4, expires: iso(1.375), since: iso(-24), spent: [{ purpose: "skill tests", usd: 31.2 }, { purpose: "reviews", usd: 14.9 }, { purpose: "probe", usd: 0.5 }] }),
  row({ id: "claude", service: "Claude API", account: "lantern.example", left: 62, loose: true, before: 40, expires: iso(12.3), ends: iso(5),
    spent: [{ purpose: "skill tests", usd: 71 }, { purpose: "reviews", usd: 19 }, { purpose: "Other", usd: 8 }] }),
  row({ id: "new", expires: iso(29.29) })] };
const SCENES = { three, one: { ...three, credits: [three.credits[2]!] }, old: { ...three, at: iso(-0.2), old: true },
  ended: { ...three, credits: [{ ...three.credits[1]!, ends: iso(-2) }, { ...three.credits[2]!, ends: null }] } };

// Where the marks, the money and the dates stand beside the days of the cards.
const columns = (tab: any) => tab.evaluate(() => {
  const words = (e: Element) => { const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect().right; };
  const all = (q: string, f: (e: Element) => number) => [...document.querySelectorAll(q)].map((e) => Math.round(f(e) * 10) / 10), days = document.querySelector(".limits .days")!.getBoundingClientRect();
  return { daysStart: days.left, marksStart: all(".credit .lab-mark", (e) => e.getBoundingClientRect().left), moneyEnds: all(".credit .left b", (e) => e.getBoundingClientRect().right), datesEnd: all(".credit .end", words), daysEnd: days.right };
});
const browser = await chromium.launch({ executablePath: process.argv[3] }); // Headless, its own.
async function open(side: "before" | "after", scene: keyof typeof SCENES, width: number, height: number) {
  const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
  const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts");
  const d = limitsDashboard({ now: () => SATURDAY, createHandler, page, apiCredits: async () => SCENES[scene] });
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: "dark", hasTouch: width < 600 });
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
  await tab.waitForTimeout(200);
  await tab.evaluate(() => document.fonts.ready);
  return { tab, context };
}
async function picture(name: string, side: "before" | "after", scene: keyof typeof SCENES, width: number, act?: (tab: any) => Promise<unknown>, height = width < 600 ? 1800 : 1200) {
  const { tab, context } = await open(side, scene, width, height);
  if (act) { await act(tab); await tab.waitForTimeout(250); }
  assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, name);
  await tab.screenshot({ path: `${dir}/${name}.png`, animations: "disabled" });
  await context.close();
}
try {
  for (const width of [1440, 390]) {
    await picture(`${width}-before`, "before", "three", width);
    await picture(`${width}-after`, "after", "three", width, async (tab) => console.log(width, "px", JSON.stringify(await columns(tab))));
    for (const fuzz of [0, 5]) {
      const base = `${dir}/${width}`, r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", base + "-before.png", base + "-after.png", `${base}-diff-${fuzz}.png`]);
      console.log(`${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
      assert.equal(r.exitCode, 1);
    }
    for (const scene of ["one", "old", "ended"] as const) await picture(`${width}-${scene}`, "after", scene, width);
    await picture(`${width}-readout`, "after", "three", width, (tab) => tab.locator(".credit").nth(1)[width < 600 ? "tap" : "hover"](), width < 600 ? 2000 : 1200);
  }
  // Two recordings, each kept at the pace it was taken. With a mouse: the pointer rests on a row and goes on to the next ones; on
  // the last one a click keeps the readout and a second click closes it. On a phone: a tap opens it in its row, a tap closes it.
  for (const width of [1200, 390]) {
    mkdirSync(frames, { recursive: true });
    const { tab, context } = await open("after", "three", width, width < 600 ? 1900 : 1200), rows = tab.locator(".credit");
    const list: string[] = [], box = await tab.locator("#credits").boundingBox(), above = width < 600 ? 60 : 100;
    const clip = { x: box.x - 8, y: box.y - above, width: box.width + 16, height: box.height + above + (width < 600 ? 190 : 64) };
    let n = 0;
    const frame = async (seconds: number) => {
      const file = `${frames}/${String(++n).padStart(3, "0")}.png`;
      await tab.screenshot({ path: file, clip });
      list.push(`file '${file}'\nduration ${seconds}`);
    };
    const after = async () => { for (let k = 0; k < 7; k++) await frame(0.06); await frame(1.2); };
    await frame(0.8);
    if (width < 600) for (let k = 0; k < 2; k++) { await rows.nth(1).tap(); await after(); }
    else {
      for (const i of [0, 1, 2]) { await rows.nth(i).hover(); await after(); }
      for (let k = 0; k < 2; k++) { await tab.mouse.down(); for (let j = 0; j < 4; j++) await frame(0.06); await tab.mouse.up(); await after(); }
      await tab.mouse.move(box.x + 60, box.y - 150);
      await frame(0.8);
    }
    await context.close();
    await Bun.write(`${frames}/list.txt`, list.join("\n") + `\nfile '${frames}/${String(n).padStart(3, "0")}.png'\n`);
    const r = Bun.spawnSync(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", `${frames}/list.txt`, "-vf",
      `scale=${Math.min(900, clip.width)}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=none`, `${dir}/readout${width < 600 ? "-390" : ""}.gif`]);
    assert.equal(r.exitCode, 0, r.stderr.toString());
    for (const f of readdirSync(frames)) unlinkSync(`${frames}/${f}`);
  }
} finally { await browser.close(); }
