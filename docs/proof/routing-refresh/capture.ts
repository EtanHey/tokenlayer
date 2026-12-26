// Two states of the Routing page, before and after, for the same invented accounts and threads: Top threads right after a
// copy the browser refused, and Tokens per hour three hours after its last good read, with the other reads still working.
// From the repo root, first unpack the base source into the git-ignored .local folder:
//   mkdir -p .local/base .local/home && git archive 54b001af2c3968fe1bdb4d2c4d5811d21a32ac5c src ratchet | tar -x -C .local/base
// then, with an empty HOME so that no live file can be read:
//   HOME=$PWD/.local/home PLAYWRIGHT_BROWSERS_PATH=<browsers> bun docs/proof/routing-refresh/capture.ts <installed playwright module>
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fakeHub } from "../../../tests/fable/fixtures";
import { labelHash } from "../../../src/lib/hash";

assert.equal(homedir(), resolve(".local/home"), "run with the empty HOME");
const { chromium } = await import(resolve(process.argv[2]!, "index.mjs"));
const dir = import.meta.dir, H = 3_600_000, now = Math.floor(Date.now() / 60_000) * 60_000;
const ch = (t: number) => new Date(t).toISOString().slice(0, 19).replace("T", " ");
const ids = ["1", "2", "3", "4"].map((n) => `${n.repeat(8)}-aaaa-4aaa-8aaa-${n.repeat(12)}`);
const titles = ["Invented thread: weekly report", "Invented thread: a longer title about the release notes", "Invented thread: page copy", "Invented thread: test run"];
const sessions = ids.map((session_id, i) => ({ session_id, requests: 310 - i * 60, tokens: (21 - i * 5) * 1e6, output_tokens: 1e6, fable_tokens: 0,
  family_fable_tokens: i % 2 ? 0 : 6e6, opus_tokens: (21 - i * 5 - (i % 2 ? 0 : 6)) * 1e6, credentials: [], first_at: ch(now - 2.5 * H), last_at: ch(now - (i + 1) * 60_000),
  fable_pct: 0, cwd: "", machine: "m1", harness: "t3", project: "example" }));
const traffic = Array.from({ length: 48 }, (_, i) => ch(Math.floor(now / H) * H - i * H)).flatMap((hour, i) => [
  { credential: labelHash("a"), model: "claude-fable-5-2", hour, requests: 40, tokens: (3 + (i * 7) % 5) * 1e6, errors429: 0 },
  { credential: labelHash("b"), model: "claude-opus-5-5", hour, requests: 90, tokens: (6 + (i * 5) % 9) * 1e6, errors429: 0 }]);

const browser = await chromium.launch(); // Headless, its own.
try {
  for (const side of ["before", "after"]) {
    const root = resolve(side === "before" ? ".local/base" : ".", "src/dashboard");
    const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts");
    const handler = createHandler({ page, path: resolve(".local/no-state.json"), events: resolve(".local/no-events.jsonl"), hub: { ...fakeHub(), reloadBindings: async () => {} },
      ch: { queryJSON: async (sql: string) => (sql.includes("groupUniqArray(credential)") ? sessions : sql.includes("countIf(status_code=429)") ? traffic
        : sql.includes("AS first_at FROM") ? [{ last_at: ch(now), first_at: ch(now - 900 * H) }] : []) },
      t3Threads: () => new Map(ids.map((id, i) => [id, { threadId: "thread:invented-" + id.slice(0, 13), title: titles[i]! }])),
      vendors: async () => ({ error: "none" }), m4: async () => ({ state: "missing", usage: null, fetched_at: null }), handReading: async () => null,
      agyQuota: async () => null, origin: "https://dash.test", logins: ["fixture"], secret: "fixture", identityKey: null } as any);
    for (const width of [1440, 390]) {
      const looks = { viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "dark" };
      const serve = async (route: any) => {
        const url = new URL(route.request().url());
        if (url.origin !== "https://dash.test") return route.abort();
        const res = await handler(new Request(url, { headers: { "Tailscale-User-Login": "fixture" } }));
        await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
      };
      const late = await browser.newContext(looks);
      try {
        const tab = await late.newPage();
        await tab.clock.install({ time: new Date(now + 30_000) });
        await tab.route("**/*", serve);
        await tab.goto("https://dash.test/routing");
        await tab.locator("#traffic-rows [data-so-far]").first().waitFor({ state: "attached", timeout: 8000 });
        await tab.route("**/api/metrics*", (route: any) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Could not read (test)" }) }));
        const clock = await tab.locator("#updated").textContent();
        await tab.clock.fastForward(3 * H);
        await tab.waitForFunction((was: string) => document.querySelector("#updated")!.textContent !== was && document.querySelector("#traffic-feedback [role=status]")!.textContent !== "", clock, { polling: 50, timeout: 8000 });
        await tab.evaluate(() => document.fonts.ready);
        assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll");
        await tab.locator("#traffic").screenshot({ animations: "disabled", path: `${dir}/late-chart-${width}-${side}.png` });
        console.log(`${side} ${width}: ${await tab.locator("#updated").textContent()}; the chart ends "${(await tab.locator("#traffic-rows .axis text").allTextContents()).slice(-2).join(" ").trim()}", legend "${await tab.locator("#lg-sofar").textContent()}"`);
      } finally { await late.close(); }
      const context = await browser.newContext(looks);
      try {
        const tab = await context.newPage();
        await tab.clock.setFixedTime(new Date(now));
        await tab.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new DOMException("Write permission denied.", "NotAllowedError")) } }));
        await tab.route("**/*", serve);
        await tab.goto("https://dash.test/routing");
        const copy = tab.locator("#threads-rows [data-copy]").nth(1), card = tab.locator("#threads");
        // The recording: the row at rest, the refused copy, then a copy that works.
        const frame = async (n: number) => { if (side === "after" && width === 1440) await card.screenshot({ path: `.local/frame-${n}.png` }); };
        await copy.waitFor({ timeout: 8000 });
        await tab.evaluate(() => document.fonts.ready);
        await frame(1);
        await copy.click({ timeout: 8000 });
        await tab.mouse.move(0, 0);
        await frame(2);
        await tab.evaluate(() => document.fonts.ready);
        assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll");
        await card.screenshot({ animations: "disabled", path: `${dir}/copy-refused-${width}-${side}.png` });
        console.log(`${side} ${width}: button says "${await copy.getAttribute("title")}", icon ${await copy.locator("use").getAttribute("href")}, selected "${await tab.evaluate(() => String(getSelection()))}"`);
        await tab.evaluate(() => { navigator.clipboard.writeText = async () => {}; });
        await copy.click();
        await tab.mouse.move(0, 0);
        await frame(3);
      } finally { await context.close(); }
    }
  }
} finally { await browser.close(); }
const frames = [1, 2, 3].map((n) => `.local/frame-${n}.png`);
assert.equal(Bun.spawnSync(["magick", "-delay", "150", ...frames, "-background", "black", "-gravity", "northwest", "-extent", "1128x410", "-loop", "0", `${dir}/copy-refused.gif`]).exitCode, 0);
// The message can change the card's height: both pictures get the taller one's canvas before they are compared.
for (const name of ["copy-refused", "late-chart"]) for (const width of [1440, 390]) {
  const base = `${dir}/${name}-${width}`, size = (f: string) => Bun.spawnSync(["magick", "identify", "-format", "%w %h", f]).stdout.toString().split(" ").map(Number);
  const [b, a] = [size(base + "-before.png"), size(base + "-after.png")];
  const canvas = `${Math.max(a[0]!, b[0]!)}x${Math.max(a[1]!, b[1]!)}`;
  for (const side of ["before", "after"]) assert.equal(Bun.spawnSync(["magick", `${base}-${side}.png`, "-background", "black", "-gravity", "northwest", "-extent", canvas, `${base}-${side}.png`]).exitCode, 0);
  for (const fuzz of [0, 5]) {
    const r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", base + "-before.png", base + "-after.png", `${base}-diff-${fuzz}.png`]);
    console.log(`${name} ${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ, canvas ${canvas}`);
    assert(r.exitCode === 0 || r.exitCode === 1);
  }
}
