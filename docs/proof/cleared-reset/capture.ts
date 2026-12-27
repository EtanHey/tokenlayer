// Routing after a cleared early reset, before and after this change. Both sides get the same invented
// hub list and the same controller state, written by the real `reconcile`; only the source that serves the page differs.
// From the repo root, first unpack the base source into the git-ignored .local folder:
//   mkdir -p .local/proof-base .local/home && git archive e57eab9e1da7a0404cab4ca77a454e46ed37ba80 src ratchet package.json | tar -x -C .local/proof-base
//   HOME=$PWD/.local/home PLAYWRIGHT_BROWSERS_PATH=<browsers> bun docs/proof/cleared-reset/capture.ts <installed playwright module>
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { reconcile } from "../../../src/fable/recovery";
import type { Observation } from "../../../src/fable/core";
import { labelHash } from "../../../src/lib/hash";
import { models, observed, state } from "../../../tests/fable/fixtures";

const { chromium } = await import(resolve(process.argv[2] || "node_modules/playwright", "index.mjs"));
assert.equal(process.env.HOME, resolve(".local/home"));
const dir = import.meta.dir, now = Date.UTC(2026, 11, 27, 7, 5), H = 3_600_000;
Date.now = () => now;
const iso = (at: number) => new Date(at).toISOString();
const reset = Math.floor((now + 50 * H) / H) * H, FABLE = models[0]!;
const header = (window: string, used: number, at: number) => ({ observed_at: iso(at), signals: {
  [`Anthropic-Ratelimit-Unified-${window}-Utilization`]: String(used), [`Anthropic-Ratelimit-Unified-${window}-Reset`]: String(reset / 1000),
  [`Anthropic-Ratelimit-Unified-${window}-Status`]: used >= 1 ? "rejected" : "allowed" } });
const obs = ["a", "b"].map((id, i) => Object.assign(observed(id), { email: `someone@account-${id}.example`, provider: "claude", account_type: "oauth",
  priority: i ? 50 : 100, quota: header("7d", i ? 0.4 : 1, i ? now - 60_000 : now - 6 * H),
  model_quotas: { [FABLE]: header("7d_oi", i ? 0.3 : 1, i ? now - 60_000 : now - 6 * H) } })) as Observation[];
obs[0]!.cooldowns = [{ scope: "credential", reason: "quota", retry_at: iso(reset) }] as Observation["cooldowns"];

// One controller pass: account a's usage answer says 0% with no reset time, so the hold is cleared.
const s = { ...state(), mode: "off" as const, applied: "OFF" as const };
for (const c of obs) s.baseline[c.id]!.email = c.email!;
await reconcile(s, { observations: async () => structuredClone(obs), request: async (_: unknown, path: string, body: unknown) => {
  if (path === "/routing/cooldown/reset") { obs[0]!.cooldowns = []; return {}; }
  const mine = (body as { auth_index: string }).auth_index === "a";
  const limit = (kind: string, percent: number, scope?: unknown) => ({ kind, percent, resets_at: mine ? null : iso(reset), scope });
  return { status_code: 200, body: JSON.stringify({ five_hour: null, limits: [limit("weekly_all", mine ? 0 : 40),
    limit("weekly_scoped", mine ? 0 : 30, { model: { display_name: "Fable" } })] }) };
} } as any, () => {});
assert.equal(s.recovery!.a!.result, "cleared");
mkdirSync(resolve(".local"), { recursive: true });
const statePath = resolve(".local/proof-state.json");
writeFileSync(statePath, JSON.stringify(s));

const used = (id: string, at: number) => id === "a" ? Math.min(1, Math.max(0, 1 - (now - 6 * H - at) / (90 * H))) : Math.max(0, 0.4 - (now - at) / (400 * H));
const hours = [...Array(110).keys()].map(i => Math.floor(now / H) * H - (109 - i) * H);
const history = ["a", "b"].flatMap(id => hours.filter(at => id === "b" || at <= now - 6 * H).map(at => ({ credential: labelHash(id), hour: at,
  read_at: Math.min(now, at + H / 2), reset: reset / 1000, u: used(id, at), fu: used(id, at), requests: 3 })));
const ch = { queryJSON: async (sql: string) => sql.includes(" AS available") ? history.flatMap(r => ["weekly", "fable"].map(meter => ({
  credential: r.credential, meter, at: r.read_at, available: r.read_at, u: r.u, reset: r.reset })))
  : sql.includes("AS read_at") ? history
  : sql.includes("ARRAY JOIN") ? history.filter(r => r.read_at > now - 24 * H).map(r => ({ credential: r.credential, window: "weekly", at: r.read_at, u: r.u, reset: r.reset }))
  : sql.includes("AS now") ? [{ now: Date.now() }] : [] };

const browser = await chromium.launch(); // Headless, its own.
try {
  for (const side of ["before", "after"]) {
    const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
    const { createHandler } = await import(root + "/server.ts");
    const { page } = await import(root + "/page.ts");
    const handler = createHandler({ page, path: statePath, events: resolve(".local/no-events.jsonl"), ch, origin: "https://dash.test", logins: ["fixture"],
      secret: "fixture", identityKey: null, hub: { observations: async () => structuredClone(obs), catalog: async () => [...models] },
      m4: async () => ({ state: "missing", usage: null, fetched_at: null }), vendorSnapshot: async () => ({ error: "none" }),
      handReading: () => null, agyQuota: () => null, forecastScores: () => ({ error: "none" }), t3Threads: () => new Map(), m4Threads: () => null });
    // Resolve concurrent reads in a fixed order, then replay the same responses at both widths.
    const ask = (url: URL) => handler(new Request(url, { headers: { "Tailscale-User-Login": "fixture" } }));
    const answers = new Map<string, Response>();
    for (const path of ["state", "accounts", "sessions?window=3h", "metrics?window=48h"]) {
      const url = new URL("https://dash.test/api/" + path);
      const res = await ask(url);
      assert.equal(res.status, 200, path);
      answers.set(url.href, res);
    }
    for (const width of [1440, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "dark" });
      try {
        const tab = await context.newPage();
        await tab.clock.setFixedTime(new Date(now));
        const faults: string[] = [];
        tab.on("pageerror", (e: Error) => faults.push(e.message));
        await tab.route("**/*", async (route: any) => {
          const url = new URL(route.request().url());
          if (url.origin !== "https://dash.test") return route.abort();
          const res = answers.get(url.href)?.clone() ?? await ask(url);
          await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
        });
        await tab.goto("https://dash.test/routing");
        const lanes = tab.locator(".lane").first().locator("xpath=..");
        await lanes.waitFor({ timeout: 8000 });
        await tab.waitForLoadState("networkidle");
        await tab.evaluate(() => document.fonts.ready);
        assert.equal((await lanes.innerText()).includes("Nothing used yet"), side === "after");
        await tab.screenshot({ animations: "disabled", fullPage: true, path: `${dir}/routing-${width}-${side}.png` });
        assert.deepEqual(faults, []);
        assert(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      } finally { await context.close(); }
    }
  }
} finally { await browser.close(); }

for (const width of [1440, 390]) for (const fuzz of [0, 5]) {
  const base = `${dir}/routing-${width}`;
  const r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", base + "-before.png", base + "-after.png", `${base}-diff-${fuzz}.png`]);
  console.log(`${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
  assert.equal(r.exitCode, 1, "the meters must change");
}
