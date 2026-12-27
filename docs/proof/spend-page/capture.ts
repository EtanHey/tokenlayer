// Spend by project, before and after, over the same invented history (tests/dashboard/fixtures/spend.ts), its states, and
// a recording of pointing, regrouping and going back. From the repo root, first unpack main into the git-ignored .local folder:
//   mkdir -p .local/proof-base && git archive 4fe9f88d | tar -x -C .local/proof-base
// then: bun docs/proof/spend-page/capture.ts <path of an installed playwright module> [path of a headless Chrome] [names, comma-separated]
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { SATURDAY, spendDashboard, type SceneName } from "../../../tests/dashboard/fixtures/spend";

const { chromium } = await import(resolve(process.argv[2] || "node_modules/playwright", "index.mjs"));
const dir = import.meta.dir, frames = resolve(".local/proof-frames"), at = SATURDAY - 2 * 864e5 + 37 * 60_000, only = process.argv[4]?.split(",");
Date.now = () => at; // one time for the server, the store and the page: a Thursday
const browser = await chromium.launch({ executablePath: process.argv[3] || undefined }); // Headless, its own.
type Side = "before" | "after";
async function open(side: Side, width: number, height: number, path = "/spend", scene: SceneName = "usual", held = false) {
  const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
  const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts");
  const d = spendDashboard({ scene, now: () => at, createHandler, page, before: () => held ? new Promise<void>(() => {}) : undefined }), phone = width < 600, net = { fail: false };
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: "dark", hasTouch: phone, isMobile: phone }), tab = await context.newPage();
  tab.on("pageerror", (e: Error) => { throw e; });
  await tab.clock.setFixedTime(new Date(at));
  await tab.route("**/*", async (route: any) => {
    const q = route.request(), url = new URL(q.url());
    if (url.origin !== "https://dash.test") return route.abort();
    if (net.fail && url.pathname.startsWith("/api/")) return route.fulfill({ status: 503, body: "{}" });
    const r = await d.ask(url.pathname + url.search, { method: q.method(), headers: q.headers(), body: q.postData() ?? undefined });
    await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) }).catch(() => {});
  });
  await tab.goto("https://dash.test" + path);
  if (!held) await tab.locator("#refresh-now:not([aria-busy=true])").waitFor({ state: "attached" });
  await tab.evaluate(() => document.fonts.ready);
  await tab.waitForTimeout(350);
  return { tab, context, net };
}
async function picture(name: string, side: Side, width: number, o: { path?: string; scene?: SceneName; held?: boolean; height?: number; act?: (tab: any, net: { fail: boolean }) => Promise<unknown> } = {}) {
  if (only && !only.includes(name)) return;
  const { tab, context, net } = await open(side, width, o.height ?? (width < 600 ? 1240 : 900), o.path, o.scene, o.held);
  if (o.act) { await o.act(tab, net); await tab.waitForTimeout(300); }
  if (side === "after") assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, name);
  await tab.screenshot({ path: `${dir}/${name}.png`, animations: "disabled" });
  await context.close();
}
const touch = (tab: any) => tab.evaluate(() => navigator.maxTouchPoints > 0);
const point = async (tab: any) => {
  const p = await tab.locator("#plot").boundingBox(), n = await tab.evaluate(() => parseFloat(getComputedStyle(document.getElementById("plot")!).getPropertyValue("--gut")) || 0), x = p.x + n + (p.width - n) * 0.36;
  if (await touch(tab)) await tab.touchscreen.tap(x, p.y + 60); else await tab.mouse.move(x, p.y + 60);
};
const project = async (tab: any) => { const p = await tab.locator("#p-2").boundingBox(); if (await touch(tab)) await tab.touchscreen.tap(p.x + 60, p.y + 12); else await tab.mouse.move(p.x + 420, p.y + 18); };
const prices = async (tab: any) => { if (await touch(tab)) await tab.locator("#money").tap(); else await tab.locator("#money").hover(); };
const fail = async (tab: any, net: { fail: boolean }) => { net.fail = true; await tab.locator("#refresh-now").click(); await tab.mouse.move(2, 2); };
try {
  for (const width of [1440, 390]) {
    await Promise.all([picture(`${width}-before`, "before", width), picture(`${width}-after`, "after", width), picture(`${width}-pointing`, "after", width, { act: point }), picture(`${width}-project`, "after", width, { act: project }),
      picture(`${width}-prices`, "after", width, { act: prices })]);
    await Promise.all([picture(`${width}-last-week`, "after", width, { path: "/spend?spend=lastweek" }), picture(`${width}-30d`, "after", width, { path: "/spend?span=30d&by=location" }), picture(`${width}-90d`, "after", width, { path: "/spend?span=90d&by=model" }),
      picture(`${width}-all`, "after", width, { path: "/spend?span=all" }), picture(`${width}-late`, "after", width, { scene: "late" })]);
    if (!only) for (const fuzz of [0, 5]) {
      const base = `${dir}/${width}-`, r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", `${base}before.png`, `${base}after.png`, `${base}diff-${fuzz}.png`]);
      console.log(`${width} px, before and after, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
      assert.equal(r.exitCode, 1);
    }
  }
  await Promise.all([picture("1440-first-load", "after", 1440, { held: true }), picture("1440-no-reading", "after", 1440, { act: async (tab, net) => { net.fail = true; await tab.locator('#span [data-value="90d"]').click(); await tab.mouse.move(2, 2); } }),
    picture("1440-failed", "after", 1440, { act: fail }), picture("1440-none", "after", 1440, { scene: "none" }), picture("1440-idle", "after", 1440, { scene: "idle" })]);
  await Promise.all([picture("1440-young", "after", 1440, { scene: "young" }), picture("1440-before-records", "after", 1440, { scene: "young", path: "/spend?spend=lastweek" }), picture("1440-one", "after", 1440, { scene: "one" }),
    picture("1440-hub", "after", 1440, { path: "/spend?source=hub" })]);

  if (!only || only.includes("gif")) {
    // The recording: the hand over the days, a project, the split by where and by model, back twice, then Now. Frames are
    // taken as fast as they come and kept at the pace they were taken.
    mkdirSync(frames, { recursive: true });
    const { tab, context } = await open("after", 1200, 860), clock = performance.now.bind(performance);
    const shots: { file: string; at: number }[] = [], start = clock();
    // A pointer to follow, for the recording only.
    await tab.evaluate(() => { const p = document.createElement("div"); p.id = "pointer"; p.style.cssText = "position:fixed;z-index:99;width:14px;height:14px;margin:-7px;border-radius:50%;background:#fff9;box-shadow:0 0 0 1px #0008;pointer-events:none;left:700px;top:60px";
      document.body.append(p); addEventListener("mousemove", (e) => { p.style.left = e.clientX + "px"; p.style.top = e.clientY + "px"; }, true); });
    const film = async (ms: number) => { for (const until = clock() + ms; clock() < until;) {
      const file = `${frames}/${String(shots.length + 1).padStart(3, "0")}.png`;
      shots.push({ file, at: clock() - start });
      await tab.screenshot({ path: file });
    } };
    const click = async (id: string, ms: number) => { const b = await tab.locator(id).boundingBox(); await tab.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await film(350); await tab.mouse.down(); await tab.mouse.up(); await film(ms); };
    const sweep = async (from: number, to: number) => { const b = await tab.locator("#plot").boundingBox();
      for (let i = 0; i <= 18; i++) { await tab.mouse.move(b.x + b.width * (from + (to - from) * i / 18), b.y + 70); await film(1); } await film(500); };
    await film(600);
    await sweep(0.12, 0.55);
    await click('#by [data-by="location"]', 800);
    await click('#by [data-by="model"]', 800);
    { const b = await tab.locator("#p-1").boundingBox(); await tab.mouse.move(b.x + 420, b.y + 18); await film(900); }
    await click("#earlier", 900);
    await click("#earlier", 900);
    await sweep(0.8, 0.3);
    await click("#to-now", 1000);
    await context.close();
    const listed = `${frames}/list.txt`, end = clock() - start;
    await Bun.write(listed, shots.map((s, i) => `file '${s.file}'\nduration ${(((shots[i + 1]?.at ?? Math.min(end, s.at + 900)) - s.at) / 1000).toFixed(3)}`).join("\n") + `\nfile '${shots.at(-1)!.file}'\n`);
    const r = Bun.spawnSync(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", listed, "-vf",
      "fps=20,scale=900:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=none", `${dir}/pointing-regrouping-back.gif`]);
    assert.equal(r.exitCode, 0, r.stderr.toString());
    for (const f of readdirSync(frames)) unlinkSync(`${frames}/${f}`);
    console.log(`${shots.length} frames`);
  }
} finally { await browser.close(); }
