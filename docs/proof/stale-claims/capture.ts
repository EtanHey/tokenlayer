// Claude routing and Spend by project, before and after, over the same invented hub and history (tests/dashboard/fixtures).
// Routing: a tab with a fresh "On", looked at again five seconds after another tab turned the order off, with the answer to
// its own question still on the way. Spend: the hand on Tuesday, whose Codex tokens came through T3 with an upper-case model.
// From the repo root, first unpack main into the git-ignored .local folder:
//   mkdir -p .local/proof-base && git archive 2fd6dedb src | tar -x -C .local/proof-base
// then: bun docs/proof/stale-claims/capture.ts <path of an installed playwright module> <path of Chrome>
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { routingDashboard, SATURDAY } from "../../../tests/dashboard/fixtures/routing";
import { spendDashboard, usage } from "../../../tests/dashboard/fixtures/spend";
import { addDays, mondayOf } from "../../../src/dashboard/spend";
import { israelDay } from "../../../src/usage-daily/types";

const { chromium } = await import(resolve(process.argv[2]!, "index.mjs"));
const dir = import.meta.dir, thursday = SATURDAY - 2 * 864e5 + 37 * 60_000;
let at = thursday;
Date.now = () => at; // one time for the server, the store and the page
type Side = "before" | "after";
const sides = ["before", "after"] as const;
const modules = async (side: Side) => {
  const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
  return { createHandler: (await import(root + "/server.ts")).createHandler, page: (await import(root + "/page.ts")).page };
};
const browser = await chromium.launch({ executablePath: process.argv[3] }); // Headless, its own.
type Ask = (path: string, init?: RequestInit) => Promise<Response>;
async function context(width: number) {
  const phone = width < 600;
  return browser.newContext({ viewport: { width, height: 900 }, colorScheme: "dark", reducedMotion: "reduce", hasTouch: phone, isMobile: phone });
}
/** A tab of the page. `net.hold`: its questions get no answer from then on. */
async function open(ctx: any, ask: Ask, path: string, net = { hold: false }) {
  const tab = await ctx.newPage();
  tab.on("pageerror", (e: Error) => { throw e; });
  await tab.clock.setFixedTime(new Date(at));
  await tab.route(/./, async (route: any) => {
    const q = route.request(), url = new URL(q.url());
    if (url.origin !== "https://dash.test") return route.abort();
    if (net.hold && url.pathname.startsWith("/api/")) return;
    const r = await ask(url.pathname + url.search, { method: q.method(), headers: q.headers(), body: q.postData() ?? undefined });
    await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) }).catch(() => {});
  });
  await tab.goto("https://dash.test" + path);
  await tab.locator("#refresh-now:not([aria-busy=true])").first().waitFor({ state: "attached" });
  await tab.evaluate(() => document.fonts.ready);
  return tab;
}
const shoot = async (tab: any, name: string) => { await tab.waitForTimeout(300); await tab.screenshot({ path: `${dir}/${name}.png`, animations: "disabled" }); };

try {
  for (const width of [1440, 390]) for (const side of sides) {
    const parts = await modules(side);
    // ---- Routing ----
    at = SATURDAY + 37 * 60_000;
    const hub = routingDashboard({ scene: "usual", ...parts });
    await hub.settled();
    const both = await context(width), net = { hold: false }, first = await open(both, hub.ask, "/routing", net), second = await open(both, hub.ask, "/routing");
    at += 5_000;
    await second.locator("#power").click();
    await second.locator("#go").click();
    await second.locator("#state", { hasText: "Off" }).waitFor();
    net.hold = true;
    await second.close();
    await first.clock.setFixedTime(new Date(at));
    await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    const order = `${await first.locator("#state").innerText()}, button ${await first.locator("#power").isVisible() ? await first.locator("#power").innerText() : "none"}, first card "${(await first.locator(".pool .note").first().innerText()).replace(/\s+/g, " ")}"`;
    console.log(`routing ${width} ${side}: ${order}`);
    assert.equal(order.includes("Serving now"), side === "before");
    await shoot(first, `routing-${width}-${side}`);
    await both.close();
    hub.close();
    // ---- Spend ----
    at = thursday;
    const monday = mondayOf(israelDay(at)), day = (n: number) => addDays(monday, n);
    const rows = [0, 1, 2, 3].flatMap((n) => [usage(day(n), "harbour", "claude-code", "claude-opus-5-5", (40 + 9 * n) * 1e6), usage(day(n), "lighthouse", "t3-stamped", "claude-sonnet-5", 18e6)])
      .concat(usage(day(1), "harbour", "t3-code", "GPT-6.1-SOL", 31e6, { harness: "t3" }), usage(day(3), "harbour", "codex-cli", "gpt-6.1-sol", 24e6));
    const history = spendDashboard({ rows, now: () => at, ...parts }), one = await context(width), tab = await open(one, history.ask, "/spend");
    await tab.locator("#plot").focus();
    await tab.keyboard.press("Home");
    await tab.keyboard.press("ArrowRight");
    const val = (await tab.locator("#plot .val").innerText()).replace(/\s+/g, " ");
    console.log(`spend ${width} ${side}: ${val}`);
    assert.equal(val.includes("Not recorded yet: Codex"), side === "before");
    assert.match(val, /Codex 31 M/);
    await shoot(tab, `spend-${width}-${side}`);
    await one.close();
  }
} finally { await browser.close(); }
for (const page of ["routing", "spend"]) for (const width of [1440, 390]) for (const fuzz of [0, 5]) {
  const base = `${dir}/${page}-${width}-`, r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", `${base}before.png`, `${base}after.png`, `${base}diff-${fuzz}.png`]);
  console.log(`${page} ${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
  assert.equal(r.exitCode, 1);
}
process.exit(0); // the pages' own timers
