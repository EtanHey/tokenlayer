// BrainBar's two reads before and after, and the "Agents per Mac" page, which must not change. Invented data only.
// From the repo root, first unpack the base source into the git-ignored .local folder:
//   mkdir -p .local/proof-base && git archive 13bcaabbcfb43c93168101f837b80a00b14c64bc | tar -x -C .local/proof-base
// then: bun docs/proof/brainbar-reads/capture.ts <path of an installed playwright module>
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { readVendorSnapshot } from "../../../src/dashboard/vendors";
import { envelope } from "../../../src/usage/vendor-transfer";
import { fakeHub, state } from "../../../tests/fable/fixtures";

const { chromium } = await import(resolve(process.argv[2] || "node_modules/playwright", "index.mjs"));
const dir = import.meta.dir, now = Date.now(), H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const statePath = resolve(".local/proof-state.json");
await Bun.write(statePath, JSON.stringify(state()));

// The snapshot was taken two seconds after the reading, and the collector has not run since: 959 s old at the answer's clock.
const read = now - 959_000, reset = iso(now + 4 * H);
const row = (id: string) => ({ pct: 83, window: "5h", resets_at: reset, observed_at: iso(read), stale: false,
  windows: [{ id, pct: 83, resets_at: reset, window: "5h" }] });
const snapshot = await readVendorSnapshot(async () => ({ mtimeMs: read + 2000,
  text: JSON.stringify(envelope({ codex: row("primary"), antigravity: row("gemini") }, read + 2000)) }), read + 2000);
const answer = (sql: string): any[] => {
  if (sql.includes("ship_heartbeat")) return [{ machine: "m1", last_beat: now - 20_000, result: "ok", error_class: "" },
    { machine: "m4", last_beat: now - 1000, result: "error", error_class: "file_errors" }];
  if (sql.includes("running_now")) return [["m1", 3, 5, 21], ["m4", 7, 12, 40], ["", 10, 17, 61]].map(([machine, running_now, last_hour, last_day]) =>
    ({ machine, running_now, last_hour, last_day, last_event: now - 5000 }));
  if (sql.includes("AS hour")) return ["m1", "m4", ""].flatMap((machine, i) => Array.from({ length: 160 }, (_, h) =>
    ({ machine, hour: Math.floor(now / H - h) * 3600, agents: 1 + (h * (i + 3)) % 9 })));
  return sql.includes("AS now") ? [{ now }] : [];
};

const pages = new Map<number, { png: Buffer; text: string }>();
const browser = await chromium.launch(); // Headless, its own.
try {
  for (const side of ["before", "after"]) {
    const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
    const { createHandler } = await import(root + "/server.ts");
    const { page } = await import(root + "/page.ts");
    const handler = createHandler({ page, path: statePath, events: statePath + ".events", hub: fakeHub(), ch: { queryJSON: async (sql: string) => answer(sql) },
      vendorSnapshot: async () => snapshot, handReading: async () => null, agyQuota: async () => null,
      m4: async () => ({ state: "missing", usage: null, fetched_at: null }), forecastScores: () => ({ scores: null, last: null }),
      origin: "https://dash.test", logins: ["fixture"], secret: "fixture", identityKey: null });
    const ask = (url: URL) => handler(new Request(url, { headers: { "Tailscale-User-Login": "fixture" } }));
    const json = async (path: string) => (await ask(new URL("https://dash.test" + path))).json();
    const lab = (l: any) => ({ id: l.id, used_pct: l.used_pct, stale: l.stale, source: l.source });
    const { labs } = await json("/api/usage");
    console.log(side, "/api/usage ", JSON.stringify([lab(labs[0]), lab(labs[2])]));
    console.log(side, "/api/agents", JSON.stringify((await json("/api/agents")).macs));
    for (const width of [1440, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "dark" });
      try {
        const tab = await context.newPage();
        await tab.clock.setFixedTime(new Date(now));
        await tab.route("**/*", async (route: any) => {
          const url = new URL(route.request().url());
          if (url.origin !== "https://dash.test") return route.abort();
          assert(!["/api/usage", "/api/agents"].includes(url.pathname), "a page reads one of BrainBar's routes");
          const res = await ask(url);
          await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
        });
        await tab.goto("https://dash.test/agents");
        await tab.locator("#macs").getByText("its last report failed").first().waitFor({ timeout: 8000 });
        await tab.evaluate(() => document.fonts.ready);
        const png = await tab.screenshot({ animations: "disabled", path: `${dir}/${width}-${side}.png` });
        const text = await tab.locator("#agents").innerText();
        if (side === "before") pages.set(width, { png, text });
        else assert.deepEqual([text, png.equals(pages.get(width)!.png)], [pages.get(width)!.text, true]);
      } finally { await context.close(); }
    }
  }
} finally { await browser.close(); }
for (const width of [1440, 390]) for (const fuzz of [0, 5]) {
  const base = `${dir}/${width}`;
  const r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%",
    base + "-before.png", base + "-after.png", `${base}-diff-${fuzz}.png`]);
  console.log(`${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
  assert.equal(r.exitCode, 0);
}
