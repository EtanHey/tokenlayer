// The whole Routing page, before and after, while Fable's own limit keeps Fable off the first account: the state in which the
// page asks the controller's plan() whether an account is out of Fable. Each side uses its own plan(), handler and page, for
// the same invented accounts and traffic. That answer must stay "first account yes, second account no", so nothing may change
// to the pixel.
// From the repo root, first unpack main's source into the git-ignored .local folder:
//   mkdir -p .local/base .local/home && git archive ef4cc7a471cb31a04a2d4a848d738f2ebc3fd738 src ratchet | tar -x -C .local/base
// then, with an empty HOME so that no live file can be read:
//   HOME=$PWD/.local/home PLAYWRIGHT_BROWSERS_PATH=<browsers> bun docs/proof/fable-keep-last-model/capture.ts <installed playwright module>
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fakeHub, models, state } from "../../../tests/fable/fixtures";
import { labelHash } from "../../../src/lib/hash";

assert.equal(homedir(), resolve(".local/home"), "run with the empty HOME");
const { chromium } = await import(resolve(process.argv[2]!, "index.mjs"));
const dir = import.meta.dir, H = 3_600_000, now = Math.floor(Date.now() / 60_000) * 60_000, prefix = "Anthropic-Ratelimit-Unified-";
const ch = (t: number) => new Date(t).toISOString().slice(0, 19).replace("T", " ");
const EMAILS = { a: "one@north.example", b: "two@south.example" } as const;
const traffic = Array.from({ length: 48 }, (_, i) => ch(Math.floor(now / H) * H - i * H)).flatMap((hour, i) => [
  { credential: labelHash("a"), model: "claude-opus-5-5", hour, requests: 90, tokens: (6 + (i * 5) % 9) * 1e6, errors429: 0 },
  { credential: labelHash("b"), model: "claude-fable-5-2", hour, requests: 40, tokens: (3 + (i * 7) % 5) * 1e6, errors429: 0 }]);
const queryJSON = async (sql: string) => (sql.includes("countIf(status_code=429)") ? traffic
  : sql.includes("AS first_at FROM") ? [{ last_at: ch(now), first_at: ch(now - 900 * H) }] : []);

const seen = new Map<number, string>();
const browser = await chromium.launch(); // Headless, its own.
try {
  for (const side of ["before", "after"]) {
    const root = resolve(side === "before" ? ".local/base" : ".");
    const { createHandler } = await import(root + "/src/dashboard/server.ts"), { page } = await import(root + "/src/dashboard/page.ts"), { plan } = await import(root + "/src/fable/core.ts");
    // one@north.example goes first, its week resets first, and Anthropic refuses its Fable until then.
    const hub: any = { ...fakeHub(), reloadBindings: async () => {} }, saved = state();
    saved.mode = saved.requested.mode = "partition";
    hub.obs.forEach((c: any, i: number) => {
      c.email = saved.baseline[c.id]!.email = EMAILS[c.id as "a" | "b"];
      c.quota = structuredClone(c.quota);
      Object.assign(c.quota.signals, { [prefix + "7d-Utilization"]: i ? "0.12" : "0.61", [prefix + "7d-Reset"]: String((now + (i ? 118 : 45) * H) / 1000) },
        i ? {} : { [prefix + "7d_oi-Utilization"]: "1", [prefix + "7d_oi-Status"]: "rejected", [prefix + "7d_oi-Reset"]: String((now + 45 * H) / 1000) });
      c.model_quotas = { [models[0]!]: c.quota };
    });
    const { desired } = plan(saved, hub.obs, now);
    for (const id of ["a", "b"]) await hub.patch(id, desired[id]!);
    const path = resolve(`.local/proof/${side}.json`);
    await Bun.write(path, JSON.stringify(saved));
    const handler = createHandler({ page, path, events: resolve(".local/no-events.jsonl"), hub, ch: { queryJSON }, t3Threads: () => new Map(),
      vendors: async () => ({ error: "none" }), m4: async () => ({ state: "missing", usage: null, fetched_at: null }), handReading: async () => null,
      agyQuota: async () => null, origin: "https://dash.test", logins: ["fixture"], secret: "fixture", identityKey: null } as any);
    const ask = (url: string) => handler(new Request(url, { headers: { "Tailscale-User-Login": "fixture" } })) as Promise<Response>;
    // The changed lines' own answer, per account: is it out of Fable?
    const out = (await (await ask("https://dash.test/api/accounts")).json()).map((a: any) => a.order.fable);
    assert.deepEqual(out, [true, false]);
    console.log(`${side}: out of Fable ${JSON.stringify(out)}, plan ${JSON.stringify(desired)}`);
    for (const width of [1440, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "dark" });
      try {
        const tab = await context.newPage(), faults: string[] = [];
        tab.on("pageerror", (e: Error) => faults.push(e.message));
        await tab.clock.setFixedTime(new Date(now));
        await tab.route("**/*", async (route: any) => {
          const url = route.request().url();
          if (new URL(url).origin !== "https://dash.test") return route.abort();
          const res = await ask(url);
          await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
        });
        await tab.goto("https://dash.test/routing");
        await tab.locator("#lanes .lane").first().waitFor({ state: "attached", timeout: 8000 });
        await tab.locator("#traffic-rows [data-so-far]").first().waitFor({ state: "attached", timeout: 8000 });
        await tab.evaluate(() => document.fonts.ready);
        assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll");
        const text: string = await tab.locator("main").innerText();
        if (side === "before") seen.set(width, text); else assert.equal(text, seen.get(width));
        await tab.screenshot({ animations: "disabled", fullPage: true, path: `${dir}/fable-out-${width}-${side}.png` });
        if (width === 1440) console.log((await tab.locator("#split").innerText()).replace(/\s*\n\s*/g, " | "));
        assert.deepEqual(faults, []);
      } finally { await context.close(); }
    }
  }
} finally { await browser.close(); }

for (const width of [1440, 390]) for (const fuzz of [0, 5]) {
  const base = `${dir}/fable-out-${width}`;
  const r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", base + "-before.png", base + "-after.png", `${base}-diff-${fuzz}.png`]);
  console.log(`${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
  assert.equal(r.exitCode, 0, "the pictures are the same");
}
