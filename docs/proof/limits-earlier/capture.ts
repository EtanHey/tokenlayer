// Usage limits, before and after the arrows, over the same invented readings (tests/dashboard/fixtures/limits.ts), and a
// recording of going back and returning. From the repo root, first unpack main into the git-ignored .local folder:
//   mkdir -p .local/proof-base && git archive 26e5b732 | tar -x -C .local/proof-base
// then: bun docs/proof/limits-earlier/capture.ts <path of an installed playwright module> [path of a headless Chrome]
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { limitsDashboard, SATURDAY } from "../../../tests/dashboard/fixtures/limits";

const { chromium } = await import(resolve(process.argv[2] || "node_modules/playwright", "index.mjs"));
const dir = import.meta.dir, frames = resolve(".local/proof-frames");
Date.now = () => SATURDAY; // one time for the server, the readings and the page
const browser = await chromium.launch({ executablePath: process.argv[3] }); // Headless, its own.
type Side = "before" | "after";
async function open(side: Side, width: number, height: number) {
  const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
  const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts");
  const d = limitsDashboard({ now: () => SATURDAY, createHandler, page }), phone = width < 600, net = { slow: 0, fail: false };
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: "dark", hasTouch: phone, isMobile: phone }), tab = await context.newPage();
  tab.on("pageerror", (e: Error) => { throw e; });
  await tab.clock.setFixedTime(new Date(SATURDAY));
  await tab.route("**/*", async (route: any) => {
    const q = route.request(), url = new URL(q.url());
    if (url.origin !== "https://dash.test") return route.abort();
    if (url.searchParams.has("before")) {
      if (net.slow) await Bun.sleep(net.slow);
      if (net.fail) return route.fulfill({ status: 503, body: "{}" });
    }
    const r = await d.ask(url.pathname + url.search, { method: q.method(), headers: q.headers(), body: q.postData() ?? undefined });
    await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) }).catch(() => {}); // the picture was taken before it came
  });
  await tab.goto("https://dash.test/");
  await tab.locator("#refresh-now:not([aria-busy=true])").waitFor();
  await tab.evaluate(() => document.fonts.ready);
  await tab.waitForTimeout(200);
  return { tab, context, net };
}
type Net = Awaited<ReturnType<typeof open>>["net"];
async function picture(name: string, side: Side, width: number, act?: (tab: any, net: Net) => Promise<unknown>) {
  const { tab, context, net } = await open(side, width, width < 600 ? 1440 : 920);
  if (act) { await act(tab, net); await tab.waitForTimeout(300); }
  assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, name);
  await tab.screenshot({ path: `${dir}/${name}.png`, animations: "disabled" });
  await context.close();
}
const back = (weeks: number) => async (tab: any) => {
  for (let i = 0; i < weeks; i++) { await tab.locator("#earlier").click(); await tab.locator(".pool .wait").first().waitFor({ state: "detached" }); }
  await tab.mouse.move(2, 2);
};
try {
  await Promise.all([1440, 390].map(async (width) => {
    await Promise.all([picture(`${width}-before`, "before", width), picture(`${width}-after`, "after", width), picture(`${width}-one-week`, "after", width, back(1)),
      picture(`${width}-two-weeks`, "after", width, back(2)), picture(`${width}-oldest`, "after", width, back(5)),
      picture(`${width}-scrolled`, "after", width, async (tab) => { await tab.setViewportSize({ width, height: 720 }); await back(1)(tab); await tab.evaluate(() => scrollTo(0, 230)); }),
      picture(`${width}-reading`, "after", width, async (tab, net) => { net.slow = 5000; await tab.locator("#earlier").click(); await tab.mouse.move(2, 2); }),
      picture(`${width}-failed`, "after", width, async (tab, net) => { net.fail = true; await tab.locator("#earlier").click(); await tab.mouse.move(2, 2); })]);
    for (const [name, a, b] of [["", "before", "after"], ["one-week-", "before", "one-week"]] as const) for (const fuzz of [0, 5]) {
      const base = `${dir}/${width}-`, r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", `${base}${a}.png`, `${base}${b}.png`, `${base}${name}diff-${fuzz}.png`]);
      console.log(`${width} px, ${b}, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
      assert.equal(r.exitCode, 1);
    }
  }));
  await picture("1440-two-weeks-readout", "after", 1440, async (tab) => {
    await back(2)(tab);
    const b = await tab.locator("#codex .plot").boundingBox();
    await tab.mouse.move(b.x + b.width * 0.62, b.y + 60);
  });

  // The recording: back twice (the first time each stretch has to be read), the readout on the way, then Now. The time
  // each answer takes is what one took in cost.ts. Frames are taken as fast as they come and kept at the pace they were taken.
  mkdirSync(frames, { recursive: true });
  const { tab, context, net } = await open("after", 1200, 920);
  net.slow = 400;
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
  await film(700);
  await click("#earlier", 1300);
  await click("#earlier", 1300);
  const b = await tab.locator("#claude .plot").boundingBox();
  for (let i = 0; i <= 22; i++) { await tab.mouse.move(b.x + b.width * (0.1 + 0.75 * i / 22), b.y + 70); await film(1); }
  await film(500);
  await click("#to-now", 1100);
  await click("#earlier", 900); // the second time it is there at once
  await click("#later", 900);
  await context.close();
  const listed = `${frames}/list.txt`, end = performance.now() - start;
  await Bun.write(listed, shots.map((s, i) => `file '${s.file}'\nduration ${(((shots[i + 1]?.at ?? Math.min(end, s.at + 900)) - s.at) / 1000).toFixed(3)}`).join("\n") + `\nfile '${shots.at(-1)!.file}'\n`);
  const r = Bun.spawnSync(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", listed, "-vf",
    "fps=20,scale=900:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=none", `${dir}/back-and-now.gif`]);
  assert.equal(r.exitCode, 0, r.stderr.toString());
  for (const f of readdirSync(frames)) unlinkSync(`${frames}/${f}`);
  console.log(`${shots.length} frames`);
} finally { await browser.close(); }
