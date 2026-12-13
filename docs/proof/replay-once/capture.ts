// From the PR root, extract "git archive 5cb1cd9" into docs.local/w41 first.
// Start agent-browser, then run bun docs/proof/replay-once/capture.ts <playwright module path>.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { startLocalClickHouse } from "../../../src/lib/local-clickhouse";
import { applySchema } from "../../../src/lib/schema";
import { labelHash } from "../../../src/lib/hash";
import { fakeHub, state } from "../../../tests/fable/fixtures";

const { chromium } = await import(resolve(process.argv[2] || "node_modules/playwright", "index.mjs"));
const dir = import.meta.dir;
const now = Date.now(), hour = 3600000, credential = labelHash("a");
const hub = fakeHub();
hub.obs.splice(1);
const q = hub.obs[0]!.quota!;
q.observed_at = new Date(now - 3 * hour).toISOString();
for (const window of ["7d", "7d_oi"])
  q.signals![`Anthropic-Ratelimit-Unified-${window}-Reset`] = String(Math.floor((now + 120 * hour) / 1000));
const path = resolve("docs.local/w41/proof-state.json");
await Bun.write(path, JSON.stringify(state()));
const request = { credential, ts: new Date(now - 5000).toISOString().replace("T", " ").replace("Z", ""),
  provider: "claude", model: "claude-fable-5", execution_id: "first", session_id: "bound" };
const ch = await startLocalClickHouse({ prepare: applySchema });
const panels = new Map<number, Buffer>();
try {
  await ch.client.exec("SYSTEM STOP MERGES tokenlayer.proxy_usage");
  await ch.client.insert("proxy_usage", [request, { ...request, execution_id: "second", model: "claude-opus", session_id: "" }], "batch");
  await ch.client.insert("proxy_usage", [request], "replay");
  const [raw] = await ch.client.queryJSON<{ n: string }>("SELECT count() AS n FROM tokenlayer.proxy_usage");
  assert.equal(Number(raw?.n), 3);
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9333");
  try {
    for (const side of ["before", "after"]) {
      const root = resolve(side === "before" ? "docs.local/w41" : ".", "src/dashboard");
      const { createHandler } = await import(root + "/server.ts");
      const { page } = await import(root + "/page.ts");
      const { historySQL, clockSQL } = await import(root + "/overview.ts");
      const counts: number[] = [];
      const handler = createHandler({ page, path, hub, events: path + ".events", forecastScores: () => ({ scores: null, last: null }),
        origin: "https://dash.test", logins: ["fixture"], secret: "fixture", identityKey: null,
        ch: { async queryJSON(sql: string) {
          if (sql === clockSQL) return [{ now }];
          const rows = await ch.client.queryJSON<any>(sql);
          if (sql.includes("AS weekly_requests")) [counts[0], counts[1]] = [+rows[0].weekly_requests, +rows[0].fable_requests];
          if (sql === historySQL) counts[2] = +rows[0].requests;
          return rows;
        }} });
      for (const width of [1440, 390]) {
        const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "dark" });
        try {
          const tab = await context.newPage();
          await tab.clock.setFixedTime(new Date(now));
          await tab.route("**/*", async (route: any) => {
            const url = new URL(route.request().url());
            if (url.origin !== "https://dash.test" || (url.pathname.startsWith("/api/") && url.pathname !== "/api/overview"))
              return route.fulfill({ json: { vendors: {} } });
            const res = await handler(new Request(url, { headers: { "Tailscale-User-Login": "fixture" } }));
            if (url.pathname === "/api/overview") assert.equal(res.status, 200);
            await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
          });
          await tab.goto("https://dash.test/");
          const panel = tab.locator('article[data-lab="claude"]');
          await panel.getByText("a", { exact: true }).first().click({ timeout: 4000 });
          await tab.mouse.move(0, 0);
          const png = await panel.screenshot({ animations: "disabled", timeout: 6000 });
          console.log(side, width, counts, (await panel.innerText()).slice(0, 110));
          assert.match(await panel.innerText(), /1 account/);
          assert.deepEqual(counts, side === "before" ? [3, 2, 3] : [2, 1, 2]);
          if (side === "before") panels.set(width, png);
          else assert(png.equals(panels.get(width)), "Unexpected change in dashboard pixels");
          // Keep the SQL evidence outside the unmodified dashboard screenshot.
          await tab.goto("about:blank");
          await tab.setContent(`<style>body{display:inline-block;margin:0;width:max-content;font:14px system-ui;color:#16304a}
            img{display:block}section{padding:14px;background:#e8f2fa}div{display:flex;justify-content:space-between;margin-top:8px}
            b{font:600 22px monospace;margin-left:6px}</style>
            <img src="data:image/png;base64,${png.toString("base64")}">
            <section>Test only · ClickHouse request counts<div>${["Weekly","Fable","Hourly"].map((name,i) =>
              `<span>${name}<b>${counts[i]}</b></span>`).join("")}</div></section>`);
          await tab.locator("body").screenshot({ path: dir + "/" + width + "-" + side + ".png" });
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
} finally { await ch.stop(); }
for (const width of [1440, 390]) for (const fuzz of [0, 5]) {
  const base = dir + "/" + width;
  const result = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%",
    base + "-before.png", base + "-after.png", base + "-diff-" + fuzz + ".png"]);
  console.log(width, fuzz, result.stderr.toString());
  assert.equal(result.exitCode, 1);
}
