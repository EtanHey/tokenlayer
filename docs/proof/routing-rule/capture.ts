// The Routing card and a Usage limits account card, before and after, for the same invented accounts. The controller's own
// plan() decides the routing on both sides; only the pages differ.
// From the repo root, first unpack the base source into the git-ignored .local folder:
//   mkdir -p .local/proof-base .local/home && git archive 13bcaabbcfb43c93168101f837b80a00b14c64bc src ratchet | tar -x -C .local/proof-base
// then, with an empty HOME so that no live file can be read:
//   HOME=$PWD/.local/home PLAYWRIGHT_BROWSERS_PATH=<browsers> bun docs/proof/routing-rule/capture.ts <installed playwright module>
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { plan, type State } from "../../../src/fable/core";
import { fakeHub, models, state } from "../../../tests/fable/fixtures";

assert.equal(homedir(), resolve(".local/home"), "run with the empty HOME");
const { chromium } = await import(resolve(process.argv[2]!, "index.mjs"));
const dir = import.meta.dir, H = 3_600_000, now = Math.floor(Date.now() / 1000) * 1000;
const EMAILS = { a: "someone@north.example", b: "someone@south.example" } as const, prefix = "Anthropic-Ratelimit-Unified-";

/** north.example is the Fable account and its week resets first; `moved` also uses up its Fable and holds a reload back. */
async function world(scene: "normal" | "moved" | "off") {
  const hub: any = { ...fakeHub(), reloadBindings: async () => {} };
  const s = { ...state(), mode: scene === "off" ? "off" : "partition", fableAccount: EMAILS.a } as State;
  hub.obs.forEach((c: any, i: number) => {
    const id = c.id as "a" | "b";
    c.email = s.baseline[id]!.email = EMAILS[id];
    c.quota = structuredClone(c.quota);
    Object.assign(c.quota.signals, { [prefix + "7d-Utilization"]: i ? "0.12" : "0.61", [prefix + "7d-Reset"]: String((now + (i ? 118 : 45) * H) / 1000) });
    c.model_quotas = { [models[0]!]: c.quota };
    if (scene === "moved" && !i) Object.assign(c.quota.signals, { [prefix + "7d_oi-Utilization"]: "1", [prefix + "7d_oi-Status"]: "rejected",
      [prefix + "7d_oi-Reset"]: String((now + 45 * H) / 1000) });
  });
  if (scene === "moved") s.reload = { from: "a", to: "b", retryAt: now + H, failures: 1, heldBack: "routing reload held back: a hub upgrade is unfinished" };
  const p = plan(s, hub.obs, now);
  for (const id of ["a", "b"]) await hub.patch(id, p.desired[id]!);
  console.log(scene, JSON.stringify(p.desired));
  const path = resolve(".local", `state-${scene}.json`);
  writeFileSync(path, JSON.stringify(s));
  return { hub, path };
}
const SHOTS = [
  { name: "normal", scene: "normal", url: "/routing", card: "#split" },
  { name: "moved", scene: "moved", url: "/routing", card: "#split" },
  { name: "dialog", scene: "off", url: "/routing", card: "#power-dialog", click: "#power-btn" },
  { name: "account-first", scene: "normal", url: "/", card: 'article[data-lab="claude"]', account: "north" },
  { name: "account-next", scene: "normal", url: "/", card: 'article[data-lab="claude"]', account: "south" },
] as const;

const browser = await chromium.launch(); // Headless, its own.
try {
  for (const side of ["before", "after"]) {
    const root = resolve(side === "before" ? ".local/proof-base" : ".", "src/dashboard");
    const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts");
    for (const shot of SHOTS) {
      const { hub, path } = await world(shot.scene);
      const handler = createHandler({ page, path, events: resolve(".local/no-events.jsonl"), hub, ch: { queryJSON: async () => [] },
        vendors: async () => ({ error: "none" }), m4: async () => ({ state: "missing", usage: null, fetched_at: null }), handReading: async () => null,
        agyQuota: async () => null, origin: "https://dash.test", logins: ["fixture"], secret: "fixture", identityKey: null });
      for (const width of [1440, 390]) {
        const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "dark" });
        try {
          const tab = await context.newPage();
          await tab.clock.setFixedTime(new Date(now));
          await tab.route("**/*", async (route: any) => {
            const url = new URL(route.request().url());
            if (url.origin !== "https://dash.test") return route.abort();
            const res = await handler(new Request(url, { headers: { "Tailscale-User-Login": "fixture" } }));
            let body = Buffer.from(await res.arrayBuffer());
            if (url.pathname === "/api/overview") body = Buffer.from(JSON.stringify({ ...JSON.parse(body.toString()), as_of: new Date(now).toISOString() }));
            await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body });
          });
          await tab.goto("https://dash.test" + shot.url);
          if ("click" in shot) await tab.locator(shot.click).click();
          if ("account" in shot) await tab.locator(".acct-switch").getByText(shot.account).click();
          const card = tab.locator(shot.card);
          await card.waitFor({ timeout: 8000 });
          if (shot.url === "/routing") await tab.locator("#lanes .lane").first().waitFor({ timeout: 8000, state: "attached" });
          await tab.evaluate(() => document.fonts.ready);
          assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll");
          mkdirSync(dir, { recursive: true });
          await card.screenshot({ animations: "disabled", path: `${dir}/${shot.name}-${width}-${side}.png` });
          if (width === 1440) console.log(`--- ${shot.name}, ${side}\n${(await card.innerText()).split("\n").slice(0, 14).join("\n")}`);
        } finally { await context.close(); }
      }
    }
  }
} finally { await browser.close(); }
// The text can change a card's height: both pictures get the taller one's canvas before they are compared.
for (const { name } of SHOTS) for (const width of [1440, 390]) {
  const base = `${dir}/${name}-${width}`, size = (f: string) => Bun.spawnSync(["magick", "identify", "-format", "%w %h", f]).stdout.toString().split(" ").map(Number);
  const [b, a] = [size(base + "-before.png"), size(base + "-after.png")];
  const canvas = `${Math.max(a[0]!, b[0]!)}x${Math.max(a[1]!, b[1]!)}`;
  for (const side of ["before", "after"]) assert.equal(Bun.spawnSync(["magick", `${base}-${side}.png`, "-background", "black", "-gravity", "northwest", "-extent", canvas, `${base}-${side}.png`]).exitCode, 0);
  for (const fuzz of [0, 5]) {
    const r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", base + "-before.png", base + "-after.png", `${base}-diff-${fuzz}.png`]);
    console.log(`${name} ${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
    assert(r.exitCode === 0 || r.exitCode === 1);
  }
}
