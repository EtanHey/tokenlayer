// The Routing page when one line of the switch log is damaged, before and after, with the same invented accounts, traffic and
// log. Each side is its own real handler and page: main's answers /api/state with 503, this branch's leaves the line out.
// A third run, this branch with the damaged line taken out of the log, must look the same as "after" to the pixel.
// From the repo root, first unpack main's source into the git-ignored .local folder:
//   mkdir -p .local/base .local/home && git archive d72d054c3e3882d8fb167a34e1625ebe07f3525f src ratchet | tar -x -C .local/base
// then, with an empty HOME so that no live file can be read:
//   HOME=$PWD/.local/home PLAYWRIGHT_BROWSERS_PATH=<browsers> bun docs/proof/routing-damaged-log/capture.ts <installed playwright module>
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fakeHub, models, state } from "../../../tests/fable/fixtures";
import { labelHash } from "../../../src/lib/hash";

assert.equal(homedir(), resolve(".local/home"), "run with the empty HOME");
const { chromium } = await import(resolve(process.argv[2]!, "index.mjs"));
const dir = import.meta.dir, MIN = 60_000, H = 60 * MIN, now = Math.floor(Date.now() / MIN) * MIN;
const iso = (t: number) => new Date(t).toISOString(), ch = (t: number) => iso(t).slice(0, 19).replace("T", " ");

// Two accounts with the split on, and a hub that reports the models and priorities the split asks for.
const hub = { ...fakeHub(), reloadBindings: async () => {} }, saved = state();
saved.mode = saved.requested.mode = "partition";
hub.rules.a = models.slice(1);
for (const [i, a] of [{ email: "one@example.com", priority: 100 }, { email: "two@example.com", priority: 50 }].entries()) {
  Object.assign(hub.obs[i]!, a);
  saved.baseline[hub.obs[i]!.id]!.email = a.email;
}
await Bun.write(".local/proof/state.json", JSON.stringify(saved));

// The log: the split turned off and on again yesterday and today, and one line cut off half way between the good ones.
const op = (n: number) => `${String(n).repeat(8)}-aaaa-4aaa-8aaa-${String(n).repeat(12)}`;
const change = (n: number, stage: "off" | "partition", hours: number) => ["intent", "readback"].map((status, i) =>
  JSON.stringify({ op: op(n), stage, status, ...(stage === "off" && !i ? { id: "b" } : {}), at: iso(now - hours * H + i * 4000), who: "dashboard" }));
const good = [...change(1, "partition", 40), ...change(2, "off", 22), ...change(3, "partition", 19), ...change(4, "off", 6), ...change(5, "partition", 3)];
const damaged = JSON.stringify({ op: op(6), stage: "partition", status: "readback", at: iso(now - 12 * H) }).slice(0, 60);
assert.throws(() => JSON.parse(damaged));
await Bun.write(".local/proof/damaged.jsonl", [...good.slice(0, 6), damaged, ...good.slice(6)].join("\n") + "\n");
await Bun.write(".local/proof/clean.jsonl", good.join("\n") + "\n");

const traffic = Array.from({ length: 48 }, (_, i) => ch(Math.floor(now / H) * H - i * H)).flatMap((hour, i) => [
  { credential: labelHash("a"), model: "claude-fable-5-2", hour, requests: 40, tokens: (3 + (i * 7) % 5) * 1e6, errors429: 0 },
  { credential: labelHash("b"), model: "claude-opus-5-5", hour, requests: 90, tokens: (6 + (i * 5) % 9) * 1e6, errors429: 0 }]);
const queryJSON = async (sql: string) => (sql.includes("countIf(status_code=429)") ? traffic
  : sql.includes("AS first_at FROM") ? [{ last_at: ch(now), first_at: ch(now - 900 * H) }] : []);

const SIDES = [
  { side: "before", root: ".local/base", log: "damaged", status: 503, file: (w: number) => `${dir}/state-${w}-before.png` },
  { side: "after", root: ".", log: "damaged", status: 200, file: (w: number) => `${dir}/state-${w}-after.png` },
  { side: "normal", root: ".", log: "clean", status: 200, file: (w: number) => `.local/proof/normal-${w}.png` },
];
const browser = await chromium.launch(); // Headless, its own.
try {
  await Promise.all(SIDES.map(async ({ side, root, log, status, file }) => {
    const { createHandler } = await import(resolve(root, "src/dashboard/server.ts")), { page } = await import(resolve(root, "src/dashboard/page.ts"));
    const handler = createHandler({ page, path: resolve(".local/proof/state.json"), events: resolve(`.local/proof/${log}.jsonl`), hub, ch: { queryJSON },
      t3Threads: () => new Map(), vendors: async () => ({ error: "none" }), m4: async () => ({ state: "missing", usage: null, fetched_at: null }),
      handReading: async () => null, agyQuota: async () => null, origin: "https://dash.test", logins: ["fixture"], secret: "fixture", identityKey: null } as any);
    await Promise.all([1440, 390].map(async (width) => {
      const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "dark" });
      try {
        const tab = await context.newPage(), faults: string[] = [], states: number[] = [];
        tab.on("pageerror", (e: Error) => faults.push(e.message));
        await tab.clock.setFixedTime(new Date(now));
        await tab.route("**/*", async (route: any) => {
          const url = new URL(route.request().url());
          if (url.origin !== "https://dash.test") return route.abort();
          const res = await handler(new Request(url, { headers: { "Tailscale-User-Login": "fixture" } }));
          if (url.pathname === "/api/state") states.push(res.status);
          await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
        });
        await tab.goto("https://dash.test/routing");
        await tab.waitForFunction(() => document.querySelector("#split-state")!.textContent!.trim() !== "Reading…", null, { polling: 50, timeout: 8000 });
        await tab.locator("#traffic-rows [data-so-far]").first().waitFor({ state: "attached", timeout: 8000 });
        await tab.evaluate(() => document.fonts.ready);
        assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll");
        assert(states.length > 0 && states.every((s) => s === status), `/api/state answered ${states}`);
        await tab.screenshot({ animations: "disabled", fullPage: true, path: file(width) });
        if (status === 200) assert.equal((await tab.locator("#split-state").innerText()).trim(), "On");
        const text = async (s: string) => (await tab.locator(s).innerText()).replace(/\s+/g, " ").trim();
        console.log(`${side} ${width}: /api/state ${states}; split "${await text("#split-state")}", "${await text("#split-confirmed")}"; log: ${await text("#log-list")}`);
        assert.deepEqual(faults, []);
      } finally { await context.close(); }
    }));
  }));
} finally { await browser.close(); }

const magick = (...args: string[]) => { const r = Bun.spawnSync(["magick", ...args]); return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString().trim() }; };
for (const width of [1440, 390]) {
  const base = `${dir}/state-${width}`, height = (f: string) => Number(magick("identify", "-format", "%h", f).out);
  const same = magick("compare", "-metric", "AE", `${base}-after.png`, `.local/proof/normal-${width}.png`, "null:");
  console.log(`${width} px, after against the same page with an undamaged log: ${same.err} pixels differ`);
  assert.equal(same.code, 0, "the after page is the normal page");
  // The failed page is shorter: both pictures get the taller one's canvas before they are compared.
  const canvas = `${width}x${Math.max(height(base + "-before.png"), height(base + "-after.png"))}`;
  for (const side of ["before", "after"]) assert.equal(magick(`${base}-${side}.png`, "-background", "black", "-gravity", "northwest", "-extent", canvas, `${base}-${side}.png`).code, 0);
  for (const fuzz of [0, 5]) {
    const r = magick("compare", "-metric", "AE", "-fuzz", fuzz + "%", base + "-before.png", base + "-after.png", `${base}-diff-${fuzz}.png`);
    console.log(`${width} px, ${fuzz}%: ${r.err} pixels differ, canvas ${canvas}`);
    assert.equal(r.code, 1, "the pictures differ");
  }
}
