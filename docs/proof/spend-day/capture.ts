// One day in its hours on Spend by project: before and after with nothing chosen, the new states, a recording, and how long
// a click takes to be painted. Invented history only (tests/dashboard/fixtures/spend.ts). From the repo root, first unpack
// the base into the git-ignored .local folder:
//   mkdir -p .local/proof-main && git archive 5725ae396cec2306ad3e2f1d12c1318526fc78c9 | tar -x -C .local/proof-main
// then: bun docs/proof/spend-day/capture.ts <path of an installed playwright module> <path of a Chrome>
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { addDays } from "../../../src/dashboard/spend";
import { israelDay } from "../../../src/usage-daily/types";
import { SATURDAY, spendDashboard, usage, type Usage } from "../../../tests/dashboard/fixtures/spend";

const { chromium } = await import(resolve(process.argv[2]!, "index.mjs"));
const dir = import.meta.dir, at = SATURDAY - 2 * 864e5 + 37 * 60_000, video = resolve(".local/proof-video"), today = israelDay(at), tuesday = addDays(today, -2);
Date.now = () => at; // one time for the server, the store and the page: a Thursday
const browser = await chromium.launch({ executablePath: process.argv[3] });
async function open(side: "before" | "after", width: number, height: number, path = "/spend", o: { rows?: Usage[]; record?: boolean } = {}) {
  const root = resolve(side === "before" ? ".local/proof-main" : ".", "src/dashboard");
  const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts");
  const d = spendDashboard({ now: () => at, createHandler, page, rows: o.rows, hours: (day) => day > addDays(today, -12) }), phone = width < 600, asked: string[] = [];
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: "dark", hasTouch: phone, isMobile: phone, ...(o.record ? { recordVideo: { dir: video, size: { width, height } } } : {}) }), tab = await context.newPage();
  tab.on("pageerror", (e: Error) => { throw e; });
  await tab.addInitScript(`Date.now = () => ${at};`);
  await tab.route("**/*", async (route: any) => {
    const q = route.request(), url = new URL(q.url());
    if (url.origin !== "https://dash.test") return route.abort();
    if (url.pathname.startsWith("/api/")) asked.push(url.search);
    const r = await d.ask(url.pathname + url.search, { headers: q.headers() });
    await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) }).catch(() => {});
  });
  await tab.goto("https://dash.test" + path);
  await tab.locator("#refresh-now:not([aria-busy=true])").waitFor({ state: "attached" });
  await tab.waitForTimeout(350);
  return { tab, context, asked };
}
/** The middle of the `i`th of `n` bars. */
const bar = (tab: any, i: number, n: number) => tab.evaluate(([i, n]: number[]) => { const p = document.getElementById("plot")!, b = p.getBoundingClientRect(), gut = parseFloat(getComputedStyle(p).getPropertyValue("--gut")) || 0; return { x: b.x + gut + (b.width - gut) * (i! + 0.5) / n!, y: b.y + 90 }; }, [i, n]);
async function picture(name: string, side: "before" | "after", width: number, path?: string, act?: (tab: any) => Promise<unknown>) {
  const { tab, context } = await open(side, width, width < 600 ? 1240 : 900, path);
  if (act) { await act(tab); await tab.waitForTimeout(500); }
  assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, name);
  await tab.screenshot({ path: `${dir}/${name}.png`, animations: "disabled" });
  await context.close();
}
const point = (i: number, n: number, taps = 0) => async (tab: any) => { const p = await bar(tab, i, n); if (taps) await tab.touchscreen.tap(p.x, p.y); else await tab.mouse.move(p.x, p.y); };
/** How long until what a step draws is painted. */
const painted = (tab: any, step: string) => tab.evaluate((step: string) => new Promise<number>((done) => {
  const start = performance.now();
  new Function(step)();
  requestAnimationFrame(() => { const c = new MessageChannel(); c.port1.onmessage = () => done(performance.now() - start); c.port2.postMessage(0); }); // after that frame is painted
}), step);
try {
  await Promise.all([1440, 390].flatMap((width) => [picture(`${width}-before`, "before", width), picture(`${width}-after`, "after", width),
    picture(`${width}-pointing`, "after", width, "/spend", point(1, 7, width < 600 ? 1 : 0)), picture(`${width}-day`, "after", width, "/spend?day=" + tuesday), picture(`${width}-hour`, "after", width, "/spend?day=" + tuesday, point(14, 24, width < 600 ? 1 : 0)),
    picture(`${width}-day-project`, "after", width, `/spend?day=${tuesday}&project=orchard`), picture(`${width}-today`, "after", width, "/spend?day=" + today), picture(`${width}-no-hours`, "after", width, "/spend?span=30d&day=" + addDays(today, -15))]));
  for (const width of [1440, 390]) for (const fuzz of [0, 5]) {
    const base = `${dir}/${width}-`, r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", `${base}before.png`, `${base}after.png`, `${base}diff-${fuzz}.png`]);
    console.log(`${width} px, before and after with nothing chosen, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
  }
  // From click to paint, on a large store: 220 rows a day for 60 days, 120 projects.
  const rows = Array.from({ length: 60 * 220 }, (_, i): Usage => {
    const r = (n: number) => Number(Bun.hash.wyhash(`${i}-${n}`) % 1_000_000n) / 1e6, k = Math.floor(r(1) * 4);
    return usage(addDays(today, -Math.floor(i / 220)), "invented-" + Math.floor(r(2) * r(3) * 120), ["t3-stamped", "claude-code", "codex-cli", "codex-desktop"][k]!, ["claude-opus-5-5", "claude-sonnet-5", "gpt-6.1-sol", "gpt-reserve"][k]!, Math.round(r(4) * 60e6));
  });
  {
    const { tab, context, asked } = await open("after", 1440, 900, "/spend", { rows }), first: number[] = [], again: number[] = [];
    asked.length = 0;
    const p = await bar(tab, 1, 7), press = `const p = document.getElementById("plot"), o = { bubbles: true, clientX: ${p.x}, clientY: ${p.y}, pointerType: "mouse", detail: 1 }; p.dispatchEvent(new PointerEvent("pointerdown", o)); p.dispatchEvent(new MouseEvent("click", o));`;
    await painted(tab, press); // not here yet: this one asks
    await tab.locator("#whole:not([hidden])").waitFor();
    const once = asked.length;
    for (let i = 0; i < 20; i++) { first.push(await painted(tab, `document.getElementById("whole").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }))`)); again.push(await painted(tab, press)); }
    for (const [what, ms] of [["back to the week", first], ["to the day, its answer here", again]] as const) { ms.sort((x, y) => x - y); console.log(`a large store, ${what}: first new bars painted after ${ms[10]!.toFixed(0)} ms in the middle of 20, ${ms[19]!.toFixed(0)} ms at most; at rest 200 ms later`); }
    console.log(`questions: ${once} for the first click on a day, ${asked.length - once} for the 40 after it`);
    await context.close();
  }
  // The recording: a day, a project, Escape, Escape. A white ring is the pointer.
  mkdirSync(video, { recursive: true });
  for (const f of readdirSync(video)) unlinkSync(`${video}/${f}`);
  const { tab, context } = await open("after", 1280, 800, "/spend", { record: true });
  await tab.evaluate(() => { const ring = document.createElement("div"); Object.assign(ring.style, { position: "fixed", zIndex: "99", width: "18px", height: "18px", margin: "-9px", borderRadius: "50%", boxShadow: "0 0 0 2px #fff", pointerEvents: "none", left: "-50px" }); document.body.append(ring); addEventListener("pointermove", (e) => { ring.style.left = e.clientX + "px"; ring.style.top = e.clientY + "px"; }); });
  const go = async (x: number, y: number) => { await tab.mouse.move(x, y, { steps: 12 }); await tab.waitForTimeout(450); await tab.mouse.down(); await tab.mouse.up(); await tab.waitForTimeout(1300); };
  await tab.waitForTimeout(600);
  const day = await bar(tab, 1, 7);
  await go(day.x, day.y);
  const row = await tab.locator(".project", { has: tab.locator('.name:text-is("orchard")') }).boundingBox();
  await go(row.x + 90, row.y + row.height / 2);
  for (let i = 0; i < 2; i++) { await tab.keyboard.press("Escape"); await tab.waitForTimeout(1200); }
  await context.close(); // writes the video
  const webm = `${video}/${readdirSync(video).find((f) => f.endsWith(".webm"))}`;
  const gif = Bun.spawnSync(["ffmpeg", "-y", "-loglevel", "error", "-i", webm, "-vf", "fps=20,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=200[p];[b][p]paletteuse=dither=none", `${dir}/day-project-escape-escape.gif`]);
  assert.equal(gif.exitCode, 0, gif.stderr.toString());
} finally { await browser.close(); }
