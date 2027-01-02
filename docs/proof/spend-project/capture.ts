// One project alone on Spend by project: before and after without a choice, the chosen states, a recording, and how long a
// click takes to be painted. Invented history only (tests/dashboard/fixtures/spend.ts). From the repo root, first unpack
// the base into the git-ignored .local folder:
//   mkdir -p .local/proof-base && git archive c24eb33b60fb4cfffef5771115f2888d2bc2c392 | tar -x -C .local/proof-base
// then: bun docs/proof/spend-project/capture.ts <path of an installed playwright module> <path of a Chrome>
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { addDays } from "../../../src/dashboard/spend";
import { israelDay } from "../../../src/usage-daily/types";
import { SATURDAY, history, spendDashboard, usage, type Usage } from "../../../tests/dashboard/fixtures/spend";

const { chromium } = await import(resolve(process.argv[2]!, "index.mjs"));
const dir = import.meta.dir, at = SATURDAY - 2 * 864e5 + 37 * 60_000, video = resolve(".local/proof-video");
Date.now = () => at; // one time for the server, the store and the page: a Thursday
const browser = await chromium.launch({ executablePath: process.argv[3] });
async function open(side: "before" | "after", width: number, height: number, path = "/spend", o: { rows?: Usage[]; record?: boolean } = {}) {
  const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
  const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts");
  const d = spendDashboard({ now: () => at, createHandler, page, rows: o.rows }), phone = width < 600;
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: "dark", hasTouch: phone, isMobile: phone, ...(o.record ? { recordVideo: { dir: video, size: { width, height } } } : {}) }), tab = await context.newPage();
  tab.on("pageerror", (e: Error) => { throw e; });
  await tab.addInitScript(`Date.now = () => ${at};`);
  await tab.route("**/*", async (route: any) => {
    const q = route.request(), url = new URL(q.url());
    if (url.origin !== "https://dash.test") return route.abort();
    const r = await d.ask(url.pathname + url.search, { headers: q.headers() });
    await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) }).catch(() => {});
  });
  await tab.goto("https://dash.test" + path);
  await tab.locator("#refresh-now:not([aria-busy=true])").waitFor({ state: "attached" });
  await tab.waitForTimeout(350);
  return { tab, context, asked: () => d.state.asked.length };
}
// A project that was last worked on before this week.
const slipway = [...history(israelDay(at), 30), usage(addDays(israelDay(at), -9), "slipway", "codex-cli", "gpt-6.1-sol", 900e6)];
const row = (tab: any, name: string) => tab.locator(".project", { has: tab.locator(`.name:text-is("${name}")`) });
async function picture(name: string, side: "before" | "after", width: number, path?: string, act?: (tab: any) => Promise<unknown>, rows?: Usage[]) {
  const { tab, context } = await open(side, width, width < 600 ? 1240 : 900, path, { rows });
  if (act) { await act(tab); await tab.waitForTimeout(500); }
  assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, name);
  await tab.screenshot({ path: `${dir}/${name}.png`, animations: "disabled" });
  await context.close();
}
/** A click, then the pointer out of the way: the state alone. */
const click = (name: string) => async (tab: any) => { await row(tab, name).click({ position: { x: 60, y: 14 } }); await tab.mouse.move(2, 2); };
try {
  for (const width of [1440, 390]) {
    await Promise.all([picture(`${width}-before`, "before", width), picture(`${width}-after`, "after", width), picture(`${width}-chosen`, "after", width, "/spend", click("orchard")),
      picture(`${width}-chosen-model`, "after", width, "/spend?span=30d&by=model&project=harbour"), picture(`${width}-chosen-pointing`, "after", width, "/spend?project=orchard", (tab) => row(tab, "lighthouse").hover({ position: { x: 60, y: 14 } })),
      picture(`${width}-chosen-small`, "after", width, "/spend?project=anchor"), picture(`${width}-nothing`, "after", width, "/spend?span=30d&project=slipway", (tab) => tab.locator('#span [data-value="week"]').click(), slipway)]);
    for (const fuzz of [0, 5]) {
      const base = `${dir}/${width}-`, r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", `${base}before.png`, `${base}after.png`, `${base}diff-${fuzz}.png`]);
      console.log(`${width} px, before and after with nothing chosen, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
    }
  }
  // From click to paint, on a large store: 220 rows a day for 400 days, 120 projects.
  const today = israelDay(at), rows = Array.from({ length: 400 * 220 }, (_, i): Usage => {
    const r = (n: number) => Number(Bun.hash.wyhash(`${i}-${n}`) % 1_000_000n) / 1e6, k = Math.floor(r(1) * 4);
    return usage(addDays(today, -Math.floor(i / 220)), "invented-" + Math.floor(r(2) * r(3) * 120), ["t3-stamped", "claude-code", "codex-cli", "codex-desktop"][k]!, ["claude-opus-5-5", "claude-sonnet-5", "gpt-6.1-sol", "gpt-reserve"][k]!, Math.round(r(4) * 60e6));
  });
  for (const span of ["week", "30d", "all"]) {
    const { tab, context, asked } = await open("after", 1440, 900, "/spend?span=" + span, { rows }), before = asked();
    const ms: number[] = [];
    for (let i = 0; i < 20; i++) ms.push(await tab.evaluate((n: number) => new Promise<number>((done) => {
      const start = performance.now();
      document.getElementById("p-" + n % 8)!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      requestAnimationFrame(() => { const c = new MessageChannel(); c.port1.onmessage = () => done(performance.now() - start); c.port2.postMessage(0); }); // after that frame is painted
    }), i));
    ms.sort((x, y) => x - y);
    console.log(`${span}, a large store: from click to the first painted bars ${ms[10]!.toFixed(0)} ms in the middle of 20, ${ms[19]!.toFixed(0)} ms at most; at rest 200 ms later; questions asked: ${asked() - before}`);
    await context.close();
  }
  // The recording: choose, switch to Model, choose another, Escape. A white ring is the pointer.
  mkdirSync(video, { recursive: true });
  for (const f of readdirSync(video)) unlinkSync(`${video}/${f}`);
  const { tab, context } = await open("after", 1280, 800, "/spend", { record: true });
  await tab.evaluate(() => { const ring = document.createElement("div"); Object.assign(ring.style, { position: "fixed", zIndex: "99", width: "18px", height: "18px", margin: "-9px", borderRadius: "50%", boxShadow: "0 0 0 2px #fff", pointerEvents: "none", left: "-50px" }); document.body.append(ring); addEventListener("pointermove", (e) => { ring.style.left = e.clientX + "px"; ring.style.top = e.clientY + "px"; }); });
  const go = async (to: any, x: number) => { const b = await to.boundingBox(); await tab.mouse.move(b.x + Math.min(x, b.width / 2), b.y + b.height / 2, { steps: 12 }); await tab.waitForTimeout(350); await tab.mouse.down(); await tab.mouse.up(); await tab.waitForTimeout(1300); };
  await tab.waitForTimeout(700);
  await go(row(tab, "orchard"), 90);
  await go(tab.locator('#by [data-by="model"]'), 30);
  await go(row(tab, "lighthouse"), 90);
  await tab.keyboard.press("Escape");
  await tab.waitForTimeout(1300);
  await context.close(); // writes the video
  const webm = `${video}/${readdirSync(video).find((f) => f.endsWith(".webm"))}`;
  const gif = Bun.spawnSync(["ffmpeg", "-y", "-loglevel", "error", "-i", webm, "-vf", "fps=20,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=200[p];[b][p]paletteuse=dither=none", `${dir}/choose-model-another-escape.gif`]);
  assert.equal(gif.exitCode, 0, gif.stderr.toString());
} finally { await browser.close(); }
