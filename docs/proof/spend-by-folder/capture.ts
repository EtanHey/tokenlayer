// The "Spend by project" page, live hub, before and after: the same invented rows, the same page, the same numbers.
// From the repo root, first unpack the base source into the git-ignored .local folder:
//   mkdir -p .local/proof-base && git archive 67f06c946748772ffe0a4e123a11778885af4f7a | tar -x -C .local/proof-base
// then: bun docs/proof/spend-by-folder/capture.ts <path of an installed playwright module>
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { startLocalClickHouse } from "../../../src/lib/local-clickhouse";
import { applySchema } from "../../../src/lib/schema";
import { FOLDERS_READY_SQL } from "../../../src/lib/session-folders";
import { fakeHub } from "../../../tests/fable/fixtures";

const { chromium } = await import(resolve(process.argv[2] || "node_modules/playwright", "index.mjs"));
const dir = import.meta.dir, now = Date.now(), H = 3_600_000, D = 24 * H;
const at = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
let serial = 0;
const event = (session_id: string, ms: number, project: string, cwd = project && "/work/" + project) => ({
  machine: "m1", harness: "claude", path: `/s/${session_id}.jsonl`, generation: "g", byte_offset: ++serial, content_hash: "h" + serial,
  line_bytes: 1, ts: at(ms), session_id, project, cwd, type: "assistant", role: "assistant", raw: "{}" });
const request = (session_id: string, ms: number, total_tokens: number, model = "claude-opus-5-6") => ({ ts: at(ms),
  execution_id: "e" + ++serial, request_id: "r" + serial, hub: "m1", credential: "c1", provider: "claude", model, session_id, total_tokens });

const ch = await startLocalClickHouse({ prepare: applySchema });
const pages = new Map<string, { png: Buffer; text: string }>(), spends = new Map<string, unknown>();
try {
  const day = now - 3 * D;
  await ch.client.insert("session_events", [
    event("one", day, "atlas"), event("two", day, "harbor"), event("three", day, "meadow"),
    event("moved", day, "atlas"), event("moved", day + 4 * H, "quarry"), // One session in two folders.
    event("elsewhere", day, "", "/tmp/elsewhere"), event("none", day, ""),
  ]);
  await ch.client.insert("proxy_usage", [
    request("one", day + H, 41_200_000), request("one", day + 2 * H, 12_600_000, "claude-fable-5-2"),
    request("two", day + H, 23_900_000), request("three", day + H, 8_300_000, "claude-sonnet-5-6"),
    request("moved", day + 3 * H, 6_100_000), request("moved", day + 5 * H, 17_400_000, "claude-fable-5-2"),
    request("elsewhere", day + H, 3_500_000), request("none", day + H, 5_200_000),
    request("two", now - 60_000, 2_700_000), // A recent one, so the page does not warn that records stopped.
  ]);
  // The new read must answer from the small table here, not from its fallback.
  assert.equal(Number((await ch.client.exec(`SELECT ${FOLDERS_READY_SQL}`)).trim()), 1);
  const browser = await chromium.launch(); // Headless, its own.
  try {
    for (const side of ["before", "after"]) {
      const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
      const { createHandler } = await import(root + "/server.ts");
      const { page } = await import(root + "/page.ts");
      const { spendSpanSQL, SPEND_SPANS } = await import(root + "/overview.ts");
      assert.equal(spendSpanSQL("30d").includes("session_folder_days"), side === "after");
      const handler = createHandler({ page, path: resolve(".local/no-state.json"), hub: fakeHub(), ch: ch.client,
        origin: "https://dash.test", logins: ["fixture"], secret: "fixture", identityKey: null });
      const ask = (url: URL) => handler(new Request(url, { headers: { "Tailscale-User-Login": "fixture" } }));
      for (const span of SPEND_SPANS) {
        const { spend } = await (await ask(new URL("https://dash.test/api/overview?spend=" + span))).json();
        assert(!spend.error, span);
        if (side === "before") spends.set(span, spend); else assert.deepEqual(spend, spends.get(span), span);
      }
      for (const width of [1440, 390]) {
        const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "dark" });
        try {
          const tab = await context.newPage();
          await tab.clock.setFixedTime(new Date(now));
          await tab.route("**/*", async (route: any) => {
            const url = new URL(route.request().url());
            if (url.origin !== "https://dash.test") return route.abort();
            const res = await ask(url);
            let body: string | Buffer = Buffer.from(await res.arrayBuffer());
            // The page prints the time of the read ("read 12:34"): the same one on both sides.
            if (url.pathname === "/api/overview") body = JSON.stringify({ ...JSON.parse(body.toString()), as_of: new Date(now).toISOString() });
            await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body });
          });
          await tab.goto("https://dash.test/spend?source=hub&span=30d");
          await tab.locator("#spend-rows").getByText("quarry").waitFor({ timeout: 8000 });
          await tab.evaluate(() => document.fonts.ready);
          const png = await tab.screenshot({ animations: "disabled", path: `${dir}/${width}-${side}.png` });
          const text = await tab.locator("#spend").innerText();
          for (const name of ["atlas", "harbor", "meadow", "quarry", "Other folders", "No folder recorded"]) assert(text.includes(name), name);
          const key = String(width);
          if (side === "before") { pages.set(key, { png, text }); if (width === 1440) console.log(text); }
          else assert.equal(text, pages.get(key)!.text);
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
  assert(r.exitCode === 0 || r.exitCode === 1);
}
