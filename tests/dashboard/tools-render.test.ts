// D2 render test: the real page and app.js in headless Chrome at 390 px (phone) and 1280 px, through CDP device
// emulation. Read-only: GETs only, nothing is clicked. Skips (and says so) when no Chrome/Chromium is installed;
// set CHROME_BIN to point at one. D2_SHOTS=<dir> also writes the screenshots there.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeHub, state } from "../fable/fixtures";
import { createHandler } from "../../src/dashboard/server";
import { page } from "../../src/dashboard/page";
import type { M4Snapshot } from "../../src/dashboard/tools";
import { labelHash } from "../../src/lib/hash";

const CANDIDATES = [
  process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  Bun.which("google-chrome"), Bun.which("google-chrome-stable"), Bun.which("chromium"), Bun.which("chromium-browser"),
];
const chrome = CANDIDATES.find((p): p is string => !!p && existsSync(p));
if (!chrome) console.log("[tokenlayer tests] SKIPPING dashboard render tests: no Chrome/Chromium (set CHROME_BIN). Skipped is not passed.");

const now = Date.now();
const usage = (ageMs: number) => JSON.parse(readFileSync(import.meta.dir + "/fixtures/all-tools/usage-fresh.json", "utf8")
  .replaceAll("__NOW__", new Date(now - ageMs).toISOString())
  .replaceAll("__IN_3H__", new Date(now + 3 * 3600_000).toISOString())
  .replaceAll("__IN_6D__", new Date(now + 6 * 86400_000).toISOString()));
const STATES: Record<string, M4Snapshot> = {
  fresh: { state: "fresh", usage: usage(30_000), fetched_at: now },
  asleep: { state: "asleep", usage: usage(50 * 60_000), fetched_at: now - 50 * 60_000 },
  missing: { state: "missing", usage: null, fetched_at: null },
};

const dirs: string[] = [];
const procs: ReturnType<typeof Bun.spawn>[] = [];
let socket: WebSocket | undefined;
afterAll(async () => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: 0, method: "Browser.close" }));
  for (const p of procs) {
    const timer = setTimeout(() => { if (p.exitCode === null) p.kill("SIGTERM"); }, 3000);
    try { await p.exited; } finally { clearTimeout(timer); }
  }
  socket?.close();
  for (const d of dirs) {
    for (let attempt = 0;; attempt++) {
      try { rmSync(d, { recursive: true, force: true }); break; }
      catch (error) {
        if (attempt >= 9 || !["ENOTEMPTY", "EBUSY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        await Bun.sleep(100);
      }
    }
  }
});

function serve(snap: M4Snapshot) {
  const dir = mkdtempSync(tmpdir() + "/dash-render-");
  dirs.push(dir);
  const handler = createHandler({
    vendors: async () => ({error:"Vendor snapshot unavailable"}),
    logins: ["render"], origin: "http://127.0.0.1", secret: "s", hub: fakeHub() as any,
    ch: { queryJSON: async () => [] as any }, path: dir + "/state.json", events: dir + "/events.jsonl",
    page, m4: async () => snap,
  });
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(r) {
    if (r.method !== "GET") return new Response("render test is read-only", { status: 405 });
    const h = new Headers(r.headers);
    h.set("Tailscale-User-Login", "render");
    return handler(new Request(r.url, { headers: h }));
  } });
}

const LAUNCH_TIMEOUT_MS = 60_000;
let shared: Awaited<ReturnType<typeof launch>>;
// Startup has its own budget: a slow CI cold start must not consume a render test's timeout.
// Throw from the suite hook once, so launch failure blocks every render without a rejected-promise cascade.
beforeAll(async () => {
  if (!chrome) return;
  try {
    shared = await launch();
  } catch (cause) {
    throw new Error("Dashboard render tests: Chrome startup failed; all renders blocked", { cause });
  }
}, LAUNCH_TIMEOUT_MS + 5_000);
async function launch() {
  const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new Error(`Chrome did not become ready within ${LAUNCH_TIMEOUT_MS} ms`);
    if (p.exitCode !== null) throw new Error(`Chrome exited before startup (exit ${p.exitCode})`);
    return ms;
  };
  // Short profile name leaves room for Chrome's Linux singleton socket below TMPDIR.
  const dir = mkdtempSync(tmpdir() + "/c-");
  dirs.push(dir);
  const p = Bun.spawn([chrome!, "--headless=new", "--remote-debugging-port=0", "--user-data-dir=" + dir, "--no-first-run",
    "--no-default-browser-check", "--disable-gpu", "--disable-extensions", ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    "about:blank"], { env: { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir }, stdout: "ignore", stderr: "ignore" });
  procs.push(p);
  const portFile = join(dir, "DevToolsActivePort");
  while (!existsSync(portFile)) { remaining(); await Bun.sleep(50); }
  const port = readFileSync(portFile, "utf8").split("\n")[0];
  let targets: any[] = [];
  while (!targets.some((t) => t.type === "page")) {
    const signal = AbortSignal.timeout(remaining());
    targets = await fetch(`http://127.0.0.1:${port}/json/list`, { signal })
      .then(r => r.json()).catch(() => []);
    if (!targets.some((t) => t.type === "page")) await Bun.sleep(50);
  }
  const ws = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
  socket = ws;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Chrome CDP connection timed out")), remaining());
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error("Chrome CDP connection failed")); };
    ws.onclose = () => { clearTimeout(timer); reject(new Error("Chrome CDP closed during startup")); };
  });
  let id = 0;
  const pending = new Map<number, (v: any) => void>();
  ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); pending.get(m.id)?.(m.result); };
  const send = (method: string, params = {}) => new Promise<any>((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression: string) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;
  return { send, evaluate };
}

const MEASURE = `JSON.stringify({
  inner: innerWidth, scroll: document.documentElement.scrollWidth,
  rows: [...document.querySelectorAll('#tools li')].map(li => ({ mark: li.dataset.mark, text: li.innerText })),
  columns: getComputedStyle(document.querySelector('#tools li')).gridTemplateColumns.split(' ').length,
  wide: [...document.querySelectorAll('#all-tools *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1)
    .map(e => e.tagName + '.' + e.className),
  source: document.querySelector('#tools-source').textContent,
  top: document.querySelector('#all-tools').getBoundingClientRect().top,
})`;

for (const [name, snap] of Object.entries(STATES))
  for (const width of [390, 1280])
    test.skipIf(!chrome)(`renders the All tools panel at ${width} px (${name} M4)`, async () => {
      const server = serve(snap);
      const b = shared;
      try {
        await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: width < 600 ? 2 : 1, mobile: width < 600 });
        await b.send("Page.navigate", { url: `http://127.0.0.1:${server.port}/#controls` });
        let m: any;
        for (let i = 0; i < 100; i++) {
          m = JSON.parse((await b.evaluate(`document.querySelectorAll('#tools li').length ? ${MEASURE} : "{}"`)) ?? "{}");
          if (m.rows?.length) break;
          await Bun.sleep(100);
        }
        expect(m.rows.map((r: any) => r.text.split("\n")[0])).toEqual(["Claude · a", "Claude · b", "Codex", "Cursor", "Antigravity", "Kiro"]);
        expect(m.inner).toBe(width);
        expect(m.scroll).toBeLessThanOrEqual(width); // no sideways scroll on a phone
        expect(m.wide).toEqual([]);
        expect(m.columns).toBe(width < 760 ? 1 : 4);
        expect(m.top).toBeLessThan(900); // first panel of the Routing view (#controls), on screen without scrolling
        const by = Object.fromEntries(m.rows.map((r: any) => [r.text.split("\n")[0], r]));
        expect(by.Kiro.mark).toBe("UNKNOWN");
        expect(by.Kiro.text).toContain("UNKNOWN");
        expect(by["Claude · a"].text).toMatch(/\d+% of 7d/);
        if (name === "fresh") {
          expect(by.Codex.mark).toBe("OK");
          expect(by.Codex.text).toContain("100% of 7d");
          expect(by.Codex.text).toMatch(/Resets \w{3} \d+ \w{3}, \d\d:\d\d (IST|IDT) \(in 3 h\)/);
          expect(by.Codex.text).toContain("7 d: 948 sessions · 38.9K req · 143.7M tok");
          expect(by.Kiro.text).toContain("7 d: 1 session · 89 req · 9.2 credits");
          expect(by.Cursor.text).toContain("24 h / 7 d use: no data");
        }
        if (name === "asleep") {
          for (const t of ["Codex", "Cursor", "Antigravity"]) {
            expect(by[t].mark).toBe("STALE");
            expect(by[t].text).toContain("M4 asleep; reading 50 min old");
          }
          expect(m.source).toContain("M4 asleep");
        }
        if (name === "missing") for (const t of ["Codex", "Cursor", "Antigravity", "Kiro"]) {
          expect(by[t].mark).toBe("UNKNOWN");
          expect(by[t].text).toContain("M4 usage.json missing");
        }
        if (process.env.D2_SHOTS) {
          const h = await b.evaluate("document.documentElement.scrollHeight");
          await b.send("Emulation.setDeviceMetricsOverride", { width, height: Math.min(h, 6000), deviceScaleFactor: width < 600 ? 2 : 1, mobile: width < 600 });
          await Bun.sleep(300);
          const shot = await b.send("Page.captureScreenshot", { format: "png" });
          await Bun.write(join(process.env.D2_SHOTS, `fixture-${name}-${width}.png`), Buffer.from(shot.data, "base64"));
        }
      } finally {
        await b.send("Page.navigate", { url: "about:blank" });
        server.stop(true);
      }
    }, 30_000);

// W1: the Usage limits view from fixtures: lab tabs with counts, one merged card per lab, the account list,
// stale words, the one-line chart tooltip with the 24 h pace, and no sideways scroll. GETs only; nothing is clicked
// except tabs and the chart hover, which never write.
function serveOverview() {
  const dir = mkdtempSync(tmpdir() + "/dash-ov-");
  dirs.push(dir);
  writeFileSync(dir + "/state.json", JSON.stringify({ ...state(), mode: "partition", fableAccount: "a" }));
  const hub = fakeHub();
  const reset = (h: number) => String(Math.floor((now + h * 3600_000) / 1000));
  for (const c of hub.obs) c.quota!.observed_at = new Date(now - 60_000).toISOString(); // read a minute before the fixture clock
  Object.assign(hub.obs[0]!.quota!.signals!, { "Anthropic-Ratelimit-Unified-7d-Utilization": "0.8",
    "Anthropic-Ratelimit-Unified-7d-Reset": reset(100), "Anthropic-Ratelimit-Unified-7d_oi-Reset": reset(100) });
  Object.assign(hub.obs[1]!.quota!.signals!, { "Anthropic-Ratelimit-Unified-7d-Utilization": "0.14",
    "Anthropic-Ratelimit-Unified-7d-Reset": reset(130) });
  const pace = (id: string, u0: number) => Array.from({ length: 12 }, (_, i) => ({ credential: labelHash(id), window: "weekly",
    at: now - (110 - i * 10) * 60_000, u: u0 + i * 0.002, reset: reset(id === "a" ? 100 : 130) }));
  const hist = ["a", "b"].flatMap((c) => Array.from({ length: 48 }, (_, i) => {
    const hour = Math.floor(now / 3600_000) * 3600_000 - (47 - i) * 3600_000;
    return { credential: labelHash(c), hour, reset: reset(c === "a" ? 100 : 130), u: (c === "a" ? 0.5 : 0.02) + i * 0.003,
      fu: c === "a" ? 0.3 + i * 0.002 : null, read_at: Math.min(now - 60_000, hour + 1800_000) };
  }));
  const handler = createHandler({
    vendors: async () => ({error:"Vendor snapshot unavailable"}),
    logins: ["render"], origin: "http://127.0.0.1", secret: "s", hub: hub as any,
    ch: { queryJSON: async (sql: string) => {
      if (sql.includes("ARRAY JOIN")) return [...pace("a", 0.778), ...pace("b", 0.118)] as any;
      if (sql.includes("AS read_at")) return hist as any;
      if (sql.includes("ship_heartbeat")) return [{ machine: "m4", last_beat: now - 20_000, result: "ok", error_class: "", now }] as any;
      if (sql.includes("running_now")) return [{ machine: "m1", running_now: 3, last_hour: 9, last_day: 40, last_event: now },
        { machine: "m4", running_now: 5, last_hour: 11, last_day: 60, last_event: now }] as any;
      if (sql.includes("AS agents")) return [{ machine: "m4", hour: Math.floor(now / 3600_000) * 3600, agents: 7 }] as any;
      if (sql.includes("AS now")) return [{ now }] as any;
      if (sql.includes("AS folder")) return [{ project: "brainlayer", requests: 10, tokens: 9e8, fable_tokens: 0, newest: now - 60_000 },
        { project: "orchestrator", requests: 5, tokens: 4e8, fable_tokens: 3e8, newest: now - 60_000 },
        { project: "(no folder recorded)", requests: 1, tokens: 1e6, fable_tokens: 0, newest: now - 60_000 }] as any;
      return [];
    } }, path: dir + "/state.json", events: dir + "/events.jsonl", page, m4: async () => STATES.fresh!,
  });
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(r) {
    if (r.method !== "GET") return new Response("render test is read-only", { status: 405 });
    // R-236 #5: the 6 h window fails, so the page must keep its 3 h label and say the refresh failed.
    if (r.url.includes("/api/overview?window=6h")) return new Response("{}", { status: 500 });
    const h = new Headers(r.headers);
    h.set("Tailscale-User-Login", "render");
    return handler(new Request(r.url, { headers: h }));
  } });
}
const OVERVIEW = `JSON.stringify({
  inner: innerWidth, scroll: document.documentElement.scrollWidth, title: document.title,
  tabs: [...document.querySelectorAll('#provider-tabs .tab')].map(t => t.innerText.replace(/\\s+/g, ' ').trim()),
  labs: [...document.querySelectorAll('#limits article.lab')].map(a => ({ lab: a.dataset.lab, text: a.innerText, hidden: a.hidden })),
  groups: [...document.querySelectorAll('#acct-groups article.group')].map(g => g.innerText + [...g.querySelectorAll('[data-label]')].map(c => ' ' + c.dataset.label).join('')),
  agents: document.querySelector('#macs').innerText, spend: document.querySelector('#spend-rows').innerText,
  controlsHidden: document.querySelector('#controls').hidden,
  font: getComputedStyle(document.querySelector('#limits .big')).fontFamily,
  wide: [...document.querySelectorAll('main *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1 && !e.closest('svg'))
    .map(e => e.tagName + '.' + e.className).slice(0, 12),
  // Nothing may cross its card's content edge either: inside the page width is not enough if it runs into the padding.
  spill: [...document.querySelectorAll('main .card')].filter(c => c.offsetParent).flatMap(c => {
    const edge = c.getBoundingClientRect().right - parseFloat(getComputedStyle(c).paddingRight) + 1;
    return [...c.querySelectorAll('*')].filter(e => !e.closest('svg') && !e.closest('.tip') && e.getBoundingClientRect().right > edge)
      .map(e => (c.dataset.lab || c.id || c.className) + ' ' + e.tagName + '.' + e.className);
  }).slice(0, 12),
})`;
// Round 3: CI's Linux Chrome falls back to a wider font than macOS's SF Pro and overflowed 1440 px by 24 px. The "wide"
// run forces a wide face with extra tracking on every element, so the layout must hold whatever font the machine has.
// A constructed sheet, adopted after load: the page keeps its real CSP (style-src 'self'), which refuses an inline <style>.
const WIDE_FONT = `(() => { if (!document.querySelector('#limits .big')) return false;
  if (!window.__wide) { window.__wide = new CSSStyleSheet();
    window.__wide.replaceSync('* { font-family: "DejaVu Sans", "Verdana", sans-serif !important; letter-spacing: .02em !important; }');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, window.__wide]; }
  return true; })()`;
for (const font of ["system", "wide"] as const)
for (const width of [390, 1181, 1440]) // 1181: the narrowest two-column band, where the spend rows once overflowed
  test.skipIf(!chrome)(`renders the Usage limits view from fixtures at ${width} px${font === "wide" ? " (wide fallback font)" : ""}`, async () => {
    const server = serveOverview();
    const b = shared;
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.send("Page.navigate", { url: `http://127.0.0.1:${server.port}/` });
      let m: any;
      for (let i = 0; i < 100; i++) {
        m = JSON.parse((await b.evaluate(`document.querySelector('#acct-groups article.group') && document.querySelector('#limits article.lab[data-lab=claude] svg.chart path') && ${font === "wide" ? WIDE_FONT : "true"} ? ${OVERVIEW} : "{}"`)) ?? "{}");
        if (m.labs?.length && m.groups?.length) break;
        await Bun.sleep(100);
      }
      expect(m.title).toBe("Tokenlayer");
      if (font === "wide") expect(m.font).toContain("DejaVu Sans"); // the wide face really applied, or this run proves nothing
      expect(m.controlsHidden).toBe(true);
      expect(m.tabs).toEqual(["All 6", "Claude 2", "Codex 1", "Cursor 1", "Gemini 1", "Kiro 1"]);
      expect(m.labs.map((l: any) => l.lab)).toEqual(["claude", "codex", "cursor", "antigravity", "kiro"]);
      const claude = m.labs[0].text;
      expect(claude).toContain("2 accounts");
      expect(claude).toContain("106%"); // 80% and 14% used: 20 + 86 left
      expect(claude).toContain("of 200%");
      for (const label of ["Pool empty", "First empty", "Next reset", "Burn, last 3 h"]) expect(claude).toContain(label);
      expect(m.labs[1].text).toContain("1 account");
      expect(m.labs[1].text).toContain("0%"); // Codex fixture: 100% used
      expect(m.labs[4].text).toContain("No reading");
      expect(m.labs[4].text).toContain("No usage reading available"); // Kiro: stale said in words
      expect(m.groups[0]).toContain("7-day Fable");
      expect(m.groups[0]).toContain("Serves Fable only");
      expect(m.groups[0]).toContain("Not reported"); // no 5-hour signal from the hub
      expect(m.agents).toContain("M1 Mac");
      expect(m.agents).toContain("The M1's sender sent no status check in the last day, but its sessions are arriving (newest just now)");
      expect(m.agents + m.labs.map((l: any) => l.text).join(" ")).not.toMatch(/ship|heartbeat|credential|\bhub\b|lane|partition/i);
      expect(m.spend).toContain("No folder recorded");
      if (process.env.D2_SHOTS) { // the Claude card as rendered, before any tab or hover changes it
        const r = JSON.parse(await b.evaluate(`JSON.stringify(document.querySelector('#limits article.lab[data-lab=claude]').getBoundingClientRect())`));
        const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
          clip: { x: 0, y: r.y, width, height: r.height, scale: 1 } });
        await Bun.write(join(process.env.D2_SHOTS, `overview-${width}${font === "wide" ? "-wide" : ""}-claude.png`), Buffer.from(shot.data, "base64"));
      }
      expect(m.inner).toBe(width);
      expect({ scroll: m.scroll, wide: m.wide, spill: m.spill }).toEqual({ scroll: Math.min(m.scroll, width), wide: [], spill: [] });
      // Hover a projected point (desktop: the phone emulation has no mouse): one line of text, "· projected",
      // plus the same number at the 24 h pace.
      if (width >= 600) {
      const box = JSON.parse(await b.evaluate(`JSON.stringify(document.querySelector('#limits article.lab[data-lab=claude] svg.chart').getBoundingClientRect())`));
      await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + box.width * 0.8, y: box.y + box.height / 2 });
      await Bun.sleep(150);
      const tip = await b.evaluate(`document.querySelector('#limits article.lab[data-lab=claude] .tip').textContent`);
      expect(tip).toMatch(/^\w{3} \d\d:\d\d · \d+% left · projected · \d+% at the 24 h pace$/);
      }
      // orc #8: a lab without history is a compact card with one plain line and no chart.
      expect(m.labs[1].text).toContain("No chart: tokenlayer keeps no Codex history yet, only this reading.");
      expect(await b.evaluate(`document.querySelectorAll('#limits article.lab[data-lab=codex] svg.chart').length`)).toBe(0);
      // R-236 #5: pick 6 h; its request fails. The card keeps "Burn, last 3 h", the 3h button stays pressed, the banner says so.
      await b.evaluate(`document.querySelector('#burn-window button[data-window="6h"]').click()`);
      let failed: any = {};
      for (let i = 0; i < 50 && !failed.banner; i++) {
        failed = JSON.parse(await b.evaluate(`JSON.stringify({ banner: document.querySelector('#load-status').hidden ? '' : document.querySelector('#load-status').innerText,
          card: document.querySelector('#limits article.lab[data-lab=claude]').innerText,
          pressed: document.querySelector('#burn-window [aria-pressed=true]').dataset.window })`));
        if (!failed.banner) await Bun.sleep(100);
      }
      expect(failed.banner).toMatch(/^Last successful read \d\d:\d\d; refresh failed at \d\d:\d\d \(the 6 h burn window; still showing 3 h\)$/);
      expect(failed.card).toContain("Burn, last 3 h");
      expect(failed.card).not.toContain("Burn, last 6 h");
      expect(failed.pressed).toBe("3h");
      // A lab tab shows only that lab's card and group.
      await b.evaluate(`document.querySelector('.tab[data-lab=kiro]').click()`);
      const shown = JSON.parse(await b.evaluate(`JSON.stringify([...document.querySelectorAll('#limits article.lab, #acct-groups article.group')].filter(a => !a.hidden).map(a => a.dataset.lab))`));
      expect(shown).toEqual(["kiro", "kiro"]);
      if (process.env.D2_SHOTS) {
        const shot = await b.send("Page.captureScreenshot", { format: "png" });
        await Bun.write(join(process.env.D2_SHOTS, `overview-${width}${font === "wide" ? "-wide" : ""}.png`), Buffer.from(shot.data, "base64"));
      }
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);
