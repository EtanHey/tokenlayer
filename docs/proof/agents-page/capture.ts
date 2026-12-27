// Agents per Mac, before and after, over the same invented conversations (tests/dashboard/fixtures/agents.ts), its states,
// and a recording of pointing and going back. From the repo root, first unpack main into the git-ignored .local folder:
//   mkdir -p .local/proof-base && git archive b31dd117 | tar -x -C .local/proof-base
// then: bun docs/proof/agents-page/capture.ts <path of an installed playwright module> [path of a headless Chrome]
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { agentsDashboard, SATURDAY, type SceneName } from "../../../tests/dashboard/fixtures/agents";

const { chromium } = await import(resolve(process.argv[2] || "node_modules/playwright", "index.mjs"));
const dir = import.meta.dir, frames = resolve(".local/proof-frames"), at = SATURDAY + 37 * 60_000;
Date.now = () => at; // one time for the server, the store and the page
const browser = await chromium.launch({ executablePath: process.argv[3] }); // Headless, its own.
type Side = "before" | "after";
type Older = "held" | "failed"; // a server that has just started: its older days are on their way, or cannot be read
async function open(side: Side, width: number, height: number, scene: SceneName = "usual", older?: Older) {
  const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
  const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts");
  const before = (sql: string) => Number(/slot \* 300 >= (\d+)/.exec(sql)?.[1] ?? Infinity) * 1000 > at - 3 * 864e5 || !older ? undefined : older === "held" ? new Promise<void>(() => {}) : Promise.reject(Error("Timeout exceeded"));
  const d = agentsDashboard({ scene, now: () => at, createHandler, page, before }), phone = width < 600, net = { fail: false, weight: 0 };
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
  await tab.goto("https://dash.test/agents");
  await tab.locator(older === "held" ? "#card-m4 .tower" : "#refresh-now:not([aria-busy=true])").first().waitFor({ state: "attached" });
  await tab.evaluate(() => document.fonts.ready);
  await tab.waitForTimeout(250);
  return { tab, context, net };
}
async function picture(name: string, side: Side, width: number, o: { scene?: SceneName; older?: Older; height?: number; act?: (tab: any, net: { fail: boolean }) => Promise<unknown> } = {}) {
  const { tab, context, net } = await open(side, width, o.height ?? (width < 600 ? 1240 : 900), o.scene, o.older);
  if (o.act) { await o.act(tab, net); await tab.waitForTimeout(300); }
  if (side === "after") assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, name);
  await tab.screenshot({ path: `${dir}/${name}.png`, animations: "disabled" });
  await context.close();
}
const back = async (tab: any) => { await tab.locator("#earlier").click(); await tab.mouse.move(2, 2); };
const down = async (tab: any) => { await back(tab); await tab.evaluate(() => scrollTo(0, 330)); };
const month = async (tab: any) => { await tab.locator('#agents-span [data-value="30d"]').click(); await tab.mouse.move(2, 2); };
const point = async (tab: any) => { // the same bar on each: a third from the right
  const p = await tab.locator("#card-m4 .plot").boundingBox();
  if (await tab.evaluate(() => navigator.maxTouchPoints > 0)) await tab.touchscreen.tap(p.x + p.width * 0.62, p.y + 60);
  else await tab.mouse.move(p.x + p.width * 0.62, p.y + 60);
};
try {
  await Promise.all([1440, 390].map(async (width) => {
    await Promise.all([picture(`${width}-before`, "before", width), picture(`${width}-after`, "after", width), picture(`${width}-pointing`, "after", width, { act: point }),
      picture(`${width}-one-week`, "after", width, { act: back }), picture(`${width}-30d`, "after", width, { act: month }),
      picture(`${width}-late`, "after", width, { scene: "late" }), picture(`${width}-never`, "after", width, { scene: "never" })]);
    for (const fuzz of [0, 5]) {
      const base = `${dir}/${width}-`, r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", `${base}before.png`, `${base}after.png`, `${base}diff-${fuzz}.png`]);
      console.log(`${width} px, before and after, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
      assert.equal(r.exitCode, 1);
    }
  }));
  await Promise.all([picture("1440-none", "after", 1440, { scene: "none" }), picture("1440-zero", "after", 1440, { scene: "zero" }), picture("1440-young", "after", 1440, { scene: "young" }),
    picture("1440-starting", "after", 1440, { older: "held" }), picture("1440-unread", "after", 1440, { older: "failed" }), picture("390-scrolled", "after", 390, { act: down, height: 720 }),
    picture("1440-failed", "after", 1440, { act: async (tab, net) => { net.fail = true; await tab.locator("#refresh-now").click(); await tab.mouse.move(2, 2); } })]);

  // The recording: the hand over a card, back twice, the hand again, then Now. Frames are taken as fast as they come and
  // kept at the pace they were taken.
  mkdirSync(frames, { recursive: true });
  const { tab, context } = await open("after", 1200, 900);
  const shots: { file: string; at: number }[] = [], start = performance.now();
  // A pointer to follow, for the recording only.
  await tab.evaluate(() => { const p = document.createElement("div"); p.id = "pointer"; p.style.cssText = "position:fixed;z-index:99;width:14px;height:14px;margin:-7px;border-radius:50%;background:#fff9;box-shadow:0 0 0 1px #0008;pointer-events:none;left:700px;top:60px";
    document.body.append(p); addEventListener("mousemove", (e) => { p.style.left = e.clientX + "px"; p.style.top = e.clientY + "px"; }, true); });
  const film = async (ms: number) => { for (const until = performance.now() + ms; performance.now() < until;) {
    const file = `${frames}/${String(shots.length + 1).padStart(3, "0")}.png`;
    shots.push({ file, at: performance.now() - start });
    await tab.screenshot({ path: file });
  } };
  const click = async (id: string, ms: number) => { const b = await tab.locator(id).boundingBox(); await tab.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await film(350); await tab.mouse.down(); await tab.mouse.up(); await film(ms); };
  const sweep = async (card: string, from: number, to: number) => { const b = await tab.locator(`${card} .plot`).boundingBox();
    for (let i = 0; i <= 20; i++) { await tab.mouse.move(b.x + b.width * (from + (to - from) * i / 20), b.y + 70); await film(1); } await film(500); };
  await film(700);
  await sweep("#card-both", 0.25, 0.85);
  await click("#earlier", 900);
  await click("#earlier", 900);
  await sweep("#card-m4", 0.8, 0.3);
  await click("#to-now", 1000);
  await context.close();
  const listed = `${frames}/list.txt`, end = performance.now() - start;
  await Bun.write(listed, shots.map((s, i) => `file '${s.file}'\nduration ${(((shots[i + 1]?.at ?? Math.min(end, s.at + 900)) - s.at) / 1000).toFixed(3)}`).join("\n") + `\nfile '${shots.at(-1)!.file}'\n`);
  const r = Bun.spawnSync(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", listed, "-vf",
    "fps=20,scale=900:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=none", `${dir}/pointing-and-back.gif`]);
  assert.equal(r.exitCode, 0, r.stderr.toString());
  for (const f of readdirSync(frames)) unlinkSync(`${frames}/${f}`);
  console.log(`${shots.length} frames`);
} finally { await browser.close(); }
