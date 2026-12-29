// The four pages, before and after they read faster, over the same invented numbers (tests/dashboard/fixtures).
// From the repo root, first unpack main into the git-ignored .local folder:
//   mkdir -p .local/proof-base && git archive 2fd6dedb | tar -x -C .local/proof-base
// then: bun docs/proof/pages-at-a-glance/capture.ts <path of an installed playwright module> <path of a headless Chrome> [names, comma-separated] [folder]
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { agentsDashboard } from "../../../tests/dashboard/fixtures/agents";
import { limitsDashboard, SATURDAY } from "../../../tests/dashboard/fixtures/limits";
import { routingDashboard } from "../../../tests/dashboard/fixtures/routing";
import { spendDashboard } from "../../../tests/dashboard/fixtures/spend";

const { chromium } = await import(resolve(process.argv[2]!, "index.mjs"));
const only = process.argv[4] ? process.argv[4].split(",") : null, dir = resolve(process.argv[5] || import.meta.dir);
mkdirSync(dir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.argv[3] || undefined }); // Headless, its own.
type Side = "before" | "after";
type Shot = { page: "usage" | "agents" | "spend" | "routing"; scene: string; path?: string; light?: boolean; height?: number; act?: (tab: any) => Promise<unknown> };
const TIME = { usage: SATURDAY, agents: SATURDAY + 37 * 60_000, spend: SATURDAY - 2 * 864e5 + 37 * 60_000, routing: SATURDAY + 37 * 60_000 };

async function picture(name: string, side: Side, width: number, o: Shot) {
  const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard"), at = TIME[o.page], phone = width < 600;
  const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts");
  const make = { usage: limitsDashboard, agents: agentsDashboard, spend: spendDashboard, routing: routingDashboard }[o.page] as (o: object) => any;
  const d = make({ scene: o.scene, now: () => at, createHandler, page });
  if (o.page === "routing") await d.settled();
  if (o.page === "usage") for (let i = 0; i < 100 && (await d.ask("/api/limits")).headers.has("X-Tokenlayer-Pending"); i++) await Bun.sleep(5);
  const context = await browser.newContext({ viewport: { width, height: o.height ?? (phone ? 1300 : 900) }, colorScheme: o.light ? "light" : "dark", hasTouch: phone, isMobile: phone }), tab = await context.newPage();
  tab.on("pageerror", (e: Error) => { throw e; });
  await tab.clock.setFixedTime(new Date(at));
  await tab.route("**/*", async (route: any) => {
    const q = route.request(), url = new URL(q.url());
    if (url.origin !== "https://dash.test") return route.abort();
    const r = await d.ask(url.pathname + url.search, { method: q.method(), headers: q.headers(), body: q.postData() ?? undefined });
    await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) }).catch(() => {});
  });
  await tab.goto("https://dash.test" + (o.path ?? { usage: "/", agents: "/agents", spend: "/spend", routing: "/routing" }[o.page]));
  await tab.locator("#refresh-now:not([aria-busy=true])").first().waitFor({ state: "attached" });
  await tab.evaluate(() => document.fonts.ready);
  await tab.waitForTimeout(350);
  if (o.act) { await o.act(tab); await tab.waitForTimeout(300); }
  assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, name);
  await tab.screenshot({ path: `${dir}/${name}.png`, animations: "disabled" });
  await context.close();
  d.close?.();
}
/** The hand at a share of a card's chart. */
const point = (card: string, along: number) => async (tab: any) => {
  const p = await tab.locator(card + " .plot").boundingBox(), n = await tab.evaluate(() => navigator.maxTouchPoints > 0);
  if (n) await tab.touchscreen.tap(p.x + p.width * along, p.y + 60); else await tab.mouse.move(p.x + p.width * along, p.y + 60);
};
const SHOTS: Record<string, Shot> = {
  usage: { page: "usage", scene: "close" }, "usage-busy": { page: "usage", scene: "busy" }, "usage-lasts": { page: "usage", scene: "never" }, "usage-weekend": { page: "usage", scene: "weekend" }, "usage-usual": { page: "usage", scene: "usual" },
  "usage-light": { page: "usage", scene: "close", light: true }, "usage-pointing": { page: "usage", scene: "busy", act: point("#claude", 0.45) },
  agents: { page: "agents", scene: "usual" }, "agents-30d": { page: "agents", scene: "usual", path: "/agents?span=30d" }, "agents-pointing": { page: "agents", scene: "usual", act: point("#card-m4", 0.62) },
  spend: { page: "spend", scene: "usual" }, "spend-30d": { page: "spend", scene: "usual", path: "/spend?span=30d&by=location" }, "spend-pointing": { page: "spend", scene: "usual", act: point("#card-total", 0.36) },
  routing: { page: "routing", scene: "empty" }, "routing-later": { page: "routing", scene: "later" }, "routing-usual": { page: "routing", scene: "usual" }, "routing-7d": { page: "routing", scene: "empty", path: "/routing?span=7d" },
};
async function pair(name: string, width: number, shot: Shot) {
  const base = `${width}-${name}`;
  await Promise.all((["before", "after"] as const).map((side) => picture(`${base}-${side}`, side, width, shot)));
  for (const fuzz of [0, 5]) {
    const r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", `${dir}/${base}-before.png`, `${dir}/${base}-after.png`, `${dir}/${base}-diff-${fuzz}.png`]);
    console.log(`${base}, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
    assert.ok(r.exitCode! < 2, r.stderr.toString());
  }
}
try {
  for (const page of ["usage", "agents", "spend", "routing"] as const) {
    Date.now = () => TIME[page]; // one time for the server, the store and the page: so one page after the other, four pictures at a time
    const jobs = Object.entries(SHOTS).filter(([name, s]) => s.page === page && (!only || only.includes(name))).flatMap(([name, s]) => [1440, 390].map((width) => () => pair(name, width, s)));
    await Promise.all([0, 1].map(async () => { for (let job; (job = jobs.shift());) await job(); }));
  }
} finally { await browser.close(); }
