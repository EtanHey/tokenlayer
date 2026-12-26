// The Routing log at Sat 28 Mar 2026 00:30 in Israel, just after the 23-hour Friday, before and after. Invented entries.
// From the repo root: bun docs/proof/routing-yesterday/capture.ts <path of an installed playwright module>
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { page } from "../../../src/dashboard/page";
import { createHandler } from "../../../src/dashboard/server";
import { fakeHub, state } from "../../../tests/fable/fixtures";

const BASE = "13bcaabbcfb43c93168101f837b80a00b14c64bc";
const { chromium } = await import(resolve(process.argv[2] || "node_modules/playwright", "index.mjs"));
const now = Date.parse("2026-03-28T00:30:00+03:00");
Date.now = () => now;
const at = (time: string) => new Date(time).toISOString();
const change = (op: string, time: string, stage = "priority") => stage === "off" ? [{ op, stage, status: "readback", at: at(time) }]
  : [{ op, id: "b", stage, status: "intent", fields: { priority: 50 }, at: at(time) }, { op, id: "b", stage, status: "readback", priority: 50, at: at(time) }];
const events = [
  ...change("thu-1", "2026-03-26T14:20:00+02:00", "off"), ...change("thu-2", "2026-03-26T21:05:00+02:00"),
  ...change("fri-1", "2026-03-27T10:15:00+03:00"), ...change("fri-2", "2026-03-27T18:40:00+03:00", "off"),
  ...change("sat-1", "2026-03-28T00:12:00+03:00"),
];
const dir = import.meta.dir, tmp = mkdtempSync(resolve(".local") + "/routing-");
writeFileSync(tmp + "/state.json", JSON.stringify(state()));
writeFileSync(tmp + "/events.jsonl", events.map((e) => JSON.stringify(e)).join("\n") + "\n");
const handler = createHandler({ page, path: tmp + "/state.json", events: tmp + "/events.jsonl", hub: fakeHub() as any,
  ch: { queryJSON: async () => [] }, origin: "https://dash.test", logins: ["fixture"], secret: "fixture" });
const before = Bun.spawnSync(["git", "show", BASE + ":src/dashboard/routing.js"]).stdout.toString();
assert(before.includes("function drawLog"));

const browser = await chromium.launch(); // Headless, its own.
try {
  for (const side of ["before", "after"]) for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "dark" });
    const tab = await context.newPage();
    await tab.clock.setFixedTime(new Date(now));
    await tab.route("**/*", async (route: any) => {
      const url = new URL(route.request().url());
      if (url.origin !== "https://dash.test") return route.abort();
      const res = await handler(new Request(url, { headers: { "Tailscale-User-Login": "fixture" } }));
      const old = side === "before" && url.pathname === "/routing.js";
      await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: old ? before : Buffer.from(await res.arrayBuffer()) });
    });
    await tab.goto("https://dash.test/routing");
    await tab.locator("#log-list .entry").first().waitFor({ timeout: 8000 });
    await tab.evaluate(() => document.fonts.ready);
    const days = await tab.locator("#log-list .day").allInnerTexts();
    console.log(side, width, JSON.stringify(days));
    assert.deepEqual(days, side === "before" ? ["Today, Sat 28 Mar", "Fri 27 Mar", "Yesterday, Thu 26 Mar"]
      : ["Today, Sat 28 Mar", "Yesterday, Fri 27 Mar", "Thu 26 Mar"]);
    await tab.locator("#log").screenshot({ animations: "disabled", path: `${dir}/${width}-${side}.png` });
    await context.close();
  }
} finally { await browser.close(); rmSync(tmp, { recursive: true }); }
for (const width of [1440, 390]) for (const fuzz of [0, 5]) {
  const base = `${dir}/${width}`;
  const r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", base + "-before.png", base + "-after.png", `${base}-diff-${fuzz}.png`]);
  console.log(`${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
  assert.equal(r.exitCode, 1);
}
