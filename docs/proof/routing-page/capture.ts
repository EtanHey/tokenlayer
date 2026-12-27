// Claude routing, before and after, over the same invented hub and store (tests/dashboard/fixtures/routing.ts), its states,
// and a recording of pointing, 7d, and Turn off with its question and Cancel. Prints the weight of page and answer too.
// From the repo root, first unpack main into the git-ignored .local folder:
//   mkdir -p .local/proof-main && git archive 664b818a | tar -x -C .local/proof-main
// then: bun docs/proof/routing-page/capture.ts <path of an installed playwright module> [path of a headless Chrome]
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { routingDashboard, SATURDAY, type SceneName } from "../../../tests/dashboard/fixtures/routing";

const { chromium } = await import(resolve(process.argv[2] || "node_modules/playwright", "index.mjs"));
const dir = import.meta.dir, frames = resolve(".local/proof-frames"), at = SATURDAY + 37 * 60_000;
Date.now = () => at; // one time for the server, the store and the page
const browser = await chromium.launch({ executablePath: process.argv[3] }); // Headless, its own.
type Side = "before" | "after";
type Net = { fail: boolean; hold: boolean; got: Map<string, [number, number]> };
async function open(side: Side, width: number, height: number, scene: SceneName = "usual", span = "", net: Net = { fail: false, hold: false, got: new Map() }) {
  const root = resolve(side === "before" ? ".local/proof-main" : ".", "src/dashboard");
  const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts");
  const d = routingDashboard({ scene, createHandler, page }), phone = width < 600;
  if (side === "after") await d.settled();
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: "dark", hasTouch: phone, isMobile: phone }), tab = await context.newPage();
  tab.on("pageerror", (e: Error) => { throw e; });
  await tab.clock.setFixedTime(new Date(at));
  await tab.route("**/*", async (route: any) => {
    const q = route.request(), url = new URL(q.url());
    if (url.origin !== "https://dash.test") return route.abort();
    if (net.hold && url.pathname.startsWith("/api/")) return; // for ever
    if (net.fail && url.pathname.startsWith("/api/")) return route.fulfill({ status: 503, body: "{}" });
    const r = await d.ask(url.pathname + url.search, { method: q.method(), headers: q.headers(), body: q.postData() ?? undefined }), raw = Buffer.from(await r.arrayBuffer());
    const body = r.headers.get("Content-Encoding") === "gzip" ? Buffer.from(Bun.gunzipSync(raw)) : raw;
    net.got.set(url.pathname, [body.length, Bun.gzipSync(body).length]);
    await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: raw }).catch(() => {});
  });
  await tab.goto("https://dash.test/routing" + (span ? "?span=" + span : ""));
  if (!net.hold) await tab.locator("#refresh-now:not([aria-busy=true])").first().waitFor({ state: "attached" });
  await tab.evaluate(() => document.fonts.ready);
  await tab.waitForTimeout(250);
  return { tab, context, net, close: async () => { await context.close(); d.close(); } };
}
type Shot = { scene?: SceneName; span?: string; height?: number; net?: Net; act?: (tab: any, net: Net) => Promise<unknown> };
async function picture(name: string, side: Side, width: number, o: Shot = {}) {
  const { tab, net, close } = await open(side, width, o.height ?? (width < 600 ? 1500 : 1100), o.scene, o.span, o.net);
  if (o.act) { await o.act(tab, net); await tab.waitForTimeout(300); }
  if (side === "after") assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, name);
  await tab.screenshot({ path: `${dir}/${name}.png`, animations: "disabled" });
  await close();
  return net.got;
}
const point = (along: number) => async (tab: any) => {
  const p = await tab.locator(".pool .plot").first().boundingBox();
  if (await tab.evaluate(() => navigator.maxTouchPoints > 0)) await tab.touchscreen.tap(p.x + p.width * along, p.y + 60); else await tab.mouse.move(p.x + p.width * along, p.y + 60);
};
/** By keyboard, an hour at a time, into the two hours whose requests name no account. */
const twoDaysAgo = async (tab: any) => { await tab.locator(".pool .plot").first().focus(); await tab.keyboard.press("Home"); for (let i = 0; i < 51; i++) await tab.keyboard.press("ArrowLeft"); };
const ask = async (tab: any) => { await tab.locator("#power").click(); await tab.mouse.move(2, 2); };
const about = async (tab: any) => { await tab.locator(".pool .accts").first().click(); };
const projects = async (tab: any) => { await tab.locator('#kind [data-value="projects"]').click(); if (await tab.evaluate(() => innerWidth > 600)) await tab.locator('#list [data-i="1"]').hover(); else await tab.locator("#who").evaluate((e: Element) => scrollTo(0, e.getBoundingClientRect().top - 130)); };
const log = async (tab: any) => { await tab.locator("#log-open").click(); await tab.locator("#log .change[data-e]").nth(1).click(); await tab.mouse.move(2, 2); await tab.evaluate(() => scrollTo(0, 1e5)); };
const refused = async (tab: any, net: Net) => { net.fail = true; await tab.locator("#refresh-now").click(); await tab.mouse.move(2, 2); };
const unchanged = async (tab: any, net: Net) => { await tab.locator("#power").click(); net.fail = true; await tab.locator("#go").click(); await tab.mouse.move(2, 2); };
try {
  await Promise.all([1440, 390].map(async (width) => {
    const [before, after] = await Promise.all([picture(`${width}-before`, "before", width), picture(`${width}-after`, "after", width)]);
    if (width === 1440) for (const [side, got] of [["before", before], ["after", after]] as const) {
      const sum = (api: boolean) => [...got].filter(([p]) => p.startsWith("/api/") === api).reduce(([a, b], [, [x, y]]) => [a + x, b + y] as [number, number], [0, 0] as [number, number]);
      console.log(`${side}: page, styles and scripts ${sum(false).join(" B, ")} B gzip; answers ${sum(true).join(" B, ")} B gzip (${[...got.keys()].filter((p) => p.startsWith("/api/")).join(", ")})`);
    }
    for (const fuzz of [0, 5]) {
      const base = `${dir}/${width}-`, r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", `${base}before.png`, `${base}after.png`, `${base}diff-${fuzz}.png`]);
      console.log(`${width} px, before and after, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
      assert.equal(r.exitCode, 1);
    }
  }));
  // Two at a time: each group ends before the next begins.
  for (const width of [1440, 390]) for (const group of [
    [["pointing", { act: point(0.72) }], ["48h", { span: "48h" }], ["7d", { span: "7d" }], ["7d-pointing", { span: "7d", act: point(0.72) }], ["30d", { span: "30d" }]],
    [["turn-off", { act: ask }], ["account", { act: about }], ["projects", { act: projects }], ["changes", { act: log }], ["empty-now", { scene: "first" }]],
    [["both-empty", { scene: "empty" }], ["off", { scene: "off" }], ["split", { scene: "split" }], ["paused", { scene: "paused" }], ["fable", { scene: "fable" }]],
    [["one", { scene: "one" }], ["three", { scene: "three", height: width < 600 ? 1500 : 1300 }], ["signed-out", { scene: "signedOut" }], ["unread", { scene: "unread" }], ["silent", { scene: "silent" }]],
    [["first-load", { net: { fail: false, hold: true, got: new Map() } }], ["failed", { act: refused }], ["change-failed", { act: unchanged }], ["not-confirmed", { scene: "pending" }], ["notice", { scene: "affinity" }]],
    [["from-before", { scene: "still" }], ["both-asked", { scene: "both" }], ["nobody-asks", { scene: "idle" }], ["no-account", { scene: "loose", act: twoDaysAgo }]],
  ] as [string, Shot][][]) await Promise.all(group.map(([name, o]) => picture(`${width}-${name}`, "after", width, o)));

  // The recording: the hand over a card, 7d, the hand over its bars, the plan again, then Turn off, its question, Cancel.
  // Frames are taken as fast as they come and kept at the pace they were taken.
  mkdirSync(frames, { recursive: true });
  const { tab, close } = await open("after", 1200, 820);
  const shots: { file: string; at: number }[] = [], start = performance.now();
  // A pointer to follow, for the recording only.
  await tab.evaluate(() => { const p = document.createElement("div"); p.id = "pointer"; p.popover = "manual"; p.style.cssText = "position:fixed;inset:auto;border:0;padding:0;width:14px;height:14px;margin:-7px;border-radius:50%;background:#fff9;box-shadow:0 0 0 1px #0008;pointer-events:none;left:700px;top:60px";
    document.body.append(p); p.showPopover(); addEventListener("mousemove", (e) => { p.style.left = e.clientX + "px"; p.style.top = e.clientY + "px"; }, true);
    document.getElementById("power")!.addEventListener("click", () => { p.hidePopover(); p.showPopover(); }); }); // above the question as well
  const film = async (ms: number) => { for (const until = performance.now() + ms; performance.now() < until;) {
    const file = `${frames}/${String(shots.length + 1).padStart(3, "0")}.png`;
    shots.push({ file, at: performance.now() - start });
    await tab.screenshot({ path: file });
  } };
  const click = async (id: string, ms: number) => { const b = await tab.locator(id).boundingBox(); await tab.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await film(350); await tab.mouse.down(); await tab.mouse.up(); await film(ms); };
  const sweep = async (from: number, to: number) => { const b = await tab.locator(".pool .plot").first().boundingBox();
    for (let i = 0; i <= 20; i++) { await tab.mouse.move(b.x + b.width * (from + (to - from) * i / 20), b.y + 70); await film(1); } await film(500); };
  await film(700);
  await sweep(0.25, 0.8);
  await click('#span [data-value="7d"]', 700);
  await sweep(0.5, 0.9);
  await click('#span [data-value="plan"]', 600);
  await click("#power", 1500);
  await click("#stay", 1000);
  await close();
  const listed = `${frames}/list.txt`, end = performance.now() - start;
  await Bun.write(listed, shots.map((s, i) => `file '${s.file}'\nduration ${(((shots[i + 1]?.at ?? Math.min(end, s.at + 900)) - s.at) / 1000).toFixed(3)}`).join("\n") + `\nfile '${shots.at(-1)!.file}'\n`);
  const r = Bun.spawnSync(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", listed, "-vf",
    "fps=20,scale=900:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=none", `${dir}/pointing-7d-turn-off.gif`]);
  assert.equal(r.exitCode, 0, r.stderr.toString());
  for (const f of readdirSync(frames)) unlinkSync(`${frames}/${f}`);
  console.log(`${shots.length} frames`);
} finally { await browser.close(); }
