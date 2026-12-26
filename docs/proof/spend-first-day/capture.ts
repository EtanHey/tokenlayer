// The Spend page, before and after: the same invented history in one throwaway ClickHouse, read by each side's own query.
// Codex is recorded from Monday. Claude starts on Tuesday through T3's stamped client and the Agent SDK, and the plain
// Claude Code client only joins on Thursday.
// From the repo root, first unpack the base source into the git-ignored .local folder:
//   mkdir -p .local/proof-base && git archive 13bcaabbcfb43c93168101f837b80a00b14c64bc src ratchet | tar -x -C .local/proof-base
// then: bun docs/proof/spend-first-day/capture.ts <path of an installed playwright module>
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { startLocalClickHouse } from "../../../src/lib/local-clickhouse";
import { applySchema } from "../../../src/lib/schema";
import { fakeHub } from "../../../tests/fable/fixtures";

const { chromium } = await import(resolve(process.argv[2] || "node_modules/playwright", "index.mjs"));
const dir = import.meta.dir, now = Date.now(), M = 1_000_000;
const row = (day: string, client: string, harness: string, project: string, model: string, tokens: number) => ({
  day, machine: "m1", harness, client, project, model, sessions: 1, messages: 10, input_tokens: tokens * 0.02,
  output_tokens: tokens * 0.03, cache_read_tokens: tokens * 0.95, cache_creation_tokens: 0, reasoning_tokens: 0,
  source: "backfill", source_paths: 1, updated_at: new Date(now - 300_000).toISOString().replace("T", " ").replace("Z", "") });

const ch = await startLocalClickHouse({ prepare: applySchema });
const totals = new Map<string, unknown>();
try {
  const { addDays, spendDays, spendMetaSQL } = await import("../../../src/dashboard/spend");
  const [clock] = await ch.client.queryJSON<{ today: string }>(spendMetaSQL);
  const { from } = spendDays("lastweek", clock!.today, null);
  await ch.client.insert("usage_daily", Array.from({ length: 7 }, (_, i) => {
    const day = addDays(from, i);
    return [
      row(day, "codex-cli", "codex", "atlas", "gpt-6.1-sol", (30 + 4 * i) * M),
      ...(i >= 1 ? [row(day, "t3-stamped", "t3", "harbor", "claude-opus-5-6", (22 + 3 * i) * M)] : []),
      ...(i >= 2 ? [row(day, "agent-sdk", "claude", "meadow", "claude-sonnet-5-6", 9 * M)] : []),
      ...(i >= 3 ? [row(day, "claude-code", "claude", "harbor", "claude-opus-5-6", 14 * M)] : []),
    ];
  }).flat());
  const browser = await chromium.launch(); // Headless, its own.
  try {
    for (const side of ["before", "after"]) {
      const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
      const { createHandler } = await import(root + "/server.ts");
      const { page } = await import(root + "/page.ts");
      const handler = createHandler({ page, path: resolve(".local/no-state.json"), hub: fakeHub(), ch: ch.client,
        origin: "https://dash.test", logins: ["fixture"], secret: "fixture", identityKey: null });
      for (const width of [1440, 390]) {
        const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "dark" });
        try {
          const tab = await context.newPage();
          await tab.clock.setFixedTime(new Date(now));
          await tab.route(/./, async (route: any) => {
            const url = new URL(route.request().url());
            if (url.origin !== "https://dash.test") return route.abort();
            const res = await handler(new Request(url, { headers: { "Tailscale-User-Login": "fixture" } }));
            await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
          });
          await tab.goto("https://dash.test/spend?span=lastweek");
          await tab.locator("#spend-rows").getByText("harbor").waitFor({ timeout: 8000 });
          await tab.evaluate(() => document.fonts.ready);
          await tab.screenshot({ animations: "disabled", path: `${dir}/${width}-${side}.png` });
          const text: string = await tab.locator("#spend").innerText();
          const underlined = await tab.locator(".strip .col").evaluateAll((cols: any[]) => cols.map(c => c.classList.contains("uncovered")));
          const words = /No Claude records before \w+ \d+ \w+/i.exec(text)?.[0];
          console.log(`${side} ${width} px: "${words}", underlined bars Mon to Sun: ${underlined.map((u: boolean) => u ? "yes" : "no").join(" ")}`);
          assert.deepEqual(underlined, [0, 1, 2, 3, 4, 5, 6].map(i => i < (side === "before" ? 3 : 1)));
          // Nothing else on the page changes: the same words once the date is taken out.
          const rest = text.replace(words!, "");
          if (side === "before") totals.set(String(width), rest); else assert.equal(rest, totals.get(String(width)));
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
} finally { await ch.stop(); }
for (const width of [1440, 390]) for (const fuzz of [0, 5]) {
  const base = `${dir}/${width}`;
  const r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%",
    base + "-before.png", base + "-after.png", `${base}-diff-${fuzz}.png`]);
  console.log(`${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
  assert.equal(r.exitCode, 1); // 1 = the pictures differ.
}
