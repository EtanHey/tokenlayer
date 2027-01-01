import { overviewSource } from "../../src/dashboard/overview-source";
// Render tests: the real pages and their scripts in headless Chrome at phone and desktop widths, through CDP device
// emulation. The Routing fixture records every POST and passes it to the real handler with fake services.
// Skips (and says so) when no Chrome/Chromium is installed;
// set CHROME_BIN to point at one. D2_SHOTS=<dir> also writes the screenshots there.
import { expect, beforeAll, afterAll, setSystemTime } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeHub, state } from "../fable/fixtures";
import { createHandler } from "../../src/dashboard/server";
import { page } from "./fixtures/old-usage-page"; // "/", "/agents" and "/routing" are drawn by their scripts of before here; the pages of today: serveAgents, serveLimits and serveRoute, at the end
import { readHandReading } from "../../src/dashboard/hand-reading";
import { macNote, vendorCollector } from "../../src/dashboard/vendor-history";
import { readVendorSnapshot } from "../../src/dashboard/vendors";
import { envelope } from "../../src/usage/vendor-transfer";
import type { M4Snapshot } from "../../src/dashboard/tools";
import { labelHash } from "../../src/lib/hash";
import { israelDay, israelDayStartUtcMs } from "../../src/usage-daily/types";
import { addDays as spendAddDays, mondayOf as spendMonday } from "../../src/dashboard/spend";
import { spendApps } from "./fixtures/spend-apps";
import { spendSegments, claudeFirstDay, LONG_GPT } from "./fixtures/spend-segments";
import { offGapEvents, offGapNow } from "./fixtures/routing-off-gap";
import { meter as seasonalMeter } from "../forecast/fixtures";
import { limitsDashboard, SATURDAY, type SceneName } from "./fixtures/limits";
import { agentsDashboard, type SceneName as AgentScene } from "./fixtures/agents";
import { routingDashboard, SCENES as ROUTE_SCENES, type SceneName as RouteScene } from "./fixtures/routing";
import { creditsSource } from "../../src/dashboard/credits-source";
import { keyEnds } from "../../src/usage/api-credits";
import { LONG_NAME, spendDashboard, type SceneName as SpendScene } from "./fixtures/spend";
import { matchedCodexRefresh } from "./fixtures/vendor-mac-refresh";
import { leavePage, serve, test, until } from "./fixtures/wait";
import { replay as replayRecordedClaude } from "../forecast/recorded-claude";

const CANDIDATES = [
  process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  Bun.which("google-chrome"), Bun.which("google-chrome-stable"), Bun.which("chromium"), Bun.which("chromium-browser"),
];
const chrome = CANDIDATES.find((p): p is string => !!p && existsSync(p));
if (!chrome) console.log("[tokenlayer tests] SKIPPING dashboard render tests: no Chrome/Chromium (set CHROME_BIN). Skipped is not passed.");

const now = process.env.IDENTITY_CLOCK ? Number(process.env.IDENTITY_CLOCK) : Date.now();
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
}, 20_000); // a busy machine's Chrome can need more than Bun's 5 s to leave, 3 s of it before SIGTERM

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
  const pending = new Map<number, { method: string; resolve: (v: any) => void; reject: (e: Error) => void }>();
  const listeners = new Set<(method: string, params: any) => void>();
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id === undefined) { for (const l of listeners) l(m.method, m.params); return; }
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    // CDP answers a failed command with { error } and no result (e.g. "Execution context was destroyed" when the page
    // navigates mid-read). Say that, instead of letting the caller hit a TypeError on a missing result.
    if (m.error) p.reject(new Error(`CDP ${p.method} failed: ${m.error.message} (${m.error.code})`));
    else p.resolve(m.result);
  };
  const send = (method: string, params = {}) => new Promise<any>((resolve, reject) => {
    pending.set(++id, { method, resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression: string) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`page threw: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  };
  /** Open url and wait until the main frame has committed a document at finalPath and that document has loaded.
   * Page.navigate returns when the FIRST document commits; a page that moves on by itself (an old /#anchor link that
   * shell.js replaces with its own page) would otherwise be read while it is being torn down. */
  const goto = async (url: string, finalPath = new URL(url).pathname) => {
    let committed = "", loaded = () => {};
    const settled = new Promise<void>((resolve) => { loaded = resolve; });
    // Listen before navigating: the events of a fast page can arrive before Page.navigate's own answer.
    const on = (method: string, params: any) => {
      if (method === "Page.frameNavigated" && !params.frame.parentId) committed = new URL(params.frame.url).pathname;
      else if (method === "Page.loadEventFired" && committed === finalPath) loaded();
    };
    listeners.add(on);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const nav = await send("Page.navigate", { url });
      if (nav.errorText) throw new Error(`Page.navigate ${url}: ${nav.errorText}`);
      await Promise.race([settled, new Promise<never>((_, reject) => { timer = setTimeout(() =>
        reject(new Error(`${url} did not settle on ${finalPath} within 15 s (last committed: ${committed || "none"})`)), 15_000); })]);
    } finally { clearTimeout(timer); listeners.delete(on); }
  };
  await send("Page.enable");
  return { send, evaluate, goto };
}

// The Routing page from fixtures. The server records every POST so tests can check whether a write was requested.
// The "other-out" scene puts b at its weekly cap and lifts a's exclusions, so the other models spill over to a.
const HOUR_MS = 3600_000;
const OPUS = "claude-opus-5-5", SONNET = "claude-sonnet-5-5";
type Posted = { path: string; body: any; csrf: string | null };
// `mixed`: account a also serves Opus and Haiku every hour and Sonnet in hour 45; b serves an unknown model in hour 44.
// `ghost`: b also logs an unknown model in hour 43 with no tokens, one request and one 429.
// `unknown`: the hub also lists these unknown model ids (V13: the lane family drawn grey), served only by b, or by both
// accounts with `both`.
function serveRouting(opts: { on?: boolean; now?: number; events?: object[]; scene?: "normal" | "other-out" | "fable-out" | "opus-cool" | "off-pending"; mixed?: boolean; ghost?: boolean; unknown?: { ids: readonly string[]; both?: boolean };
  overview?: ReturnType<typeof overviewHandler> } = {}) {
  const now = opts.now ?? Date.now();
  // "off-pending": OFF was asked for (state mode off) but the hub still reads back the split, so status() is UNKNOWN.
  const on = opts.scene === "off-pending" ? false : opts.on ?? true;
  const dir = mkdtempSync(tmpdir() + "/dash-rt-");
  dirs.push(dir);
  const base = state();
  writeFileSync(dir + "/state.json", JSON.stringify({ ...base, mode: on ? "partition" : "off", fableAccount: "a",
    requested: { ...base.requested, mode: on ? "partition" : "off", fableAccount: "a" },
    // a: today's shape (no kind, no check time yet); b: V9's state contract (kind, expiry, the automatic check time).
    resets: { a: { left: 2, confirmedByEtan: true }, b: { left: 1, kind: "fable", expiresAt: new Date(now + 90 * 24 * HOUR_MS).toISOString(),
      confirmedByEtan: true, checkedAt: new Date(now - 2 * 60_000).toISOString(), source: "etan" } } }));
  const at = (h: number) => new Date(now - h * HOUR_MS).toISOString();
  const events = [
    { op: "op-off", id: "a", stage: "off", status: "intent", fields: { excluded_models: null, priority: null }, at: at(30), who: "render" },
    { op: "op-off", id: "b", stage: "off", status: "intent", fields: { excluded_models: null, priority: null }, at: at(30), who: "render" },
    { op: "op-off", stage: "off", status: "readback", at: at(29.99), who: "render" },
    { op: "op-fail", id: "a", stage: "restrict", status: "intent", fields: { excluded_models: [OPUS, SONNET], priority: 100 }, at: at(20.5), who: "render" },
    { op: "op-on", id: "a", stage: "restrict", status: "intent", fields: { excluded_models: [OPUS, SONNET], priority: 100 }, at: at(20), who: "render" },
    { op: "op-on", id: "a", stage: "restrict", status: "readback", catalog: ["claude-fable-5-2"], priority: 100, at: at(19.99), who: "render" },
    { op: "op-prio", id: "b", stage: "priority", status: "intent", fields: { priority: 50 }, at: at(8) },
    { op: "op-prio", id: "b", stage: "priority", status: "readback", catalog: ["claude-fable-5-2", OPUS, SONNET], priority: 50, at: at(7.99) },
    { op: "op-reset", account: "a", stage: "reset-consumed", count: 2, at: at(3), who: "render" },
    { op: "op-reset", account: "a", stage: "reset-recovery", recovery: "recovered", hint: "", at: at(2.99), who: "render" },
    { account: "b", stage: "resets-set", left: 1, status: "idempotent-set", at: at(1), who: "render" },
    { op: "op-used", account: "a", stage: "reset-used", kind: "fable", left: 1, source: "detected", at: at(0.5) },
  ];
  writeFileSync(dir + "/events.jsonl", (opts.events ?? events).map((e) => JSON.stringify(e)).join("\n") + "\n");
  const hub = { ...fakeHub(), reloadBindings: async () => {} };
  if (on || opts.scene === "off-pending") {
    hub.rules.a = [OPUS, SONNET];
    hub.obs[0]!.priority = 100;
    hub.obs[1]!.priority = 50;
  }
  if (opts.scene === "other-out") {
    const b = hub.obs[1]! as any;
    b.quota = structuredClone(b.quota);
    b.quota.signals["Anthropic-Ratelimit-Unified-7d-Utilization"] = "1";
    b.quota.signals["Anthropic-Ratelimit-Unified-7d-Status"] = "rejected";
    b.quota.signals["Anthropic-Ratelimit-Unified-7d-Reset"] = String(Math.floor((now + 30 * HOUR_MS) / 1000));
    hub.rules.a = [];
  }
  if (opts.scene === "fable-out") {
    // a used up its Fable: b is first for Fable (the hub reads back a at priority 50, b at 100).
    const a = hub.obs[0]! as any;
    a.quota = structuredClone(a.quota);
    a.quota.signals["Anthropic-Ratelimit-Unified-7d_oi-Utilization"] = "1";
    a.quota.signals["Anthropic-Ratelimit-Unified-7d_oi-Status"] = "rejected";
    a.quota.signals["Anthropic-Ratelimit-Unified-7d_oi-Reset"] = String(Math.floor((now + 50 * HOUR_MS) / 1000));
    a.model_quotas = { "claude-fable-5-2": a.quota };
    hub.obs[0]!.priority = 50;
    hub.obs[1]!.priority = 100;
  }
  if (opts.scene === "opus-cool") {
    // R-255 #2: an Opus-only cooldown on b. The real planner lifts only Opus from a's exclusions; Sonnet stays on b.
    (hub.obs[1]! as any).cooldowns = [{ scope: "model", model_key: OPUS, retry_at: new Date(Math.floor((now + 2 * HOUR_MS) / 1000) * 1000).toISOString() }];
    hub.rules.a = [SONNET];
  }
  if (opts.unknown) {
    const { registry, catalog } = hub, { ids, both } = opts.unknown;
    hub.registry = async () => [...(await registry()), ...ids];
    hub.catalog = async (id: string) => [...(await catalog(id)), ...(id === "b" || both ? ids : [])];
  }
  const ch = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
  const top = Math.floor(now / HOUR_MS) * HOUR_MS;
  const metrics = Array.from({ length: 48 }, (_, i) => top - (47 - i) * HOUR_MS).flatMap((h, i) => [
    { credential: labelHash("a"), model: "claude-fable-5-2", hour: ch(h), requests: 40, tokens: 4e6 + (i % 7) * 1e6, errors429: 0 },
    { credential: labelHash("b"), model: OPUS, hour: ch(h), requests: 90, tokens: 12e6 + (i % 5) * 3e6, errors429: i === 40 ? 7 : 0 },
    ...(opts.mixed ? [
      { credential: labelHash("a"), model: OPUS, hour: ch(h), requests: 30, tokens: 6e6, errors429: 0 },
      { credential: labelHash("a"), model: "claude-haiku-5-5", hour: ch(h), requests: 20, tokens: 2e6, errors429: 0 },
      ...(i === 45 ? [{ credential: labelHash("a"), model: SONNET, hour: ch(h), requests: 5, tokens: 5e5, errors429: 0 }] : []),
      ...(i === 44 ? [{ credential: labelHash("b"), model: "mystery-model-1", hour: ch(h), requests: 3, tokens: 1e6, errors429: 0 }] : []),
    ] : []),
    ...(opts.ghost && i === 43 ? [{ credential: labelHash("b"), model: "mystery-model-2", hour: ch(h), requests: 1, tokens: 0, errors429: 1 }] : []),
  ]);
  const session = (id: string, tokens: number, fable: number, creds: string[], extra: object) => ({ session_id: id, requests: 120,
    tokens, output_tokens: tokens / 10, fable_tokens: fable, credentials: creds.map(labelHash), first_at: ch(now - 2.5 * HOUR_MS),
    last_at: ch(now - 60_000), fable_pct: Math.round((1000 * fable) / tokens) / 10, cwd: "", ...extra });
  const sessions = [
    session("11111111-aaaa-4aaa-8aaa-111111111111", 21e6, 13e6, ["a", "b"], { machine: "m1", harness: "t3", project: "tokenlayer",
      family_fable_tokens: 13e6, opus_tokens: 4e6, sonnet_tokens: 2e6, haiku_tokens: 1e6, other_tokens: 1e6 }),
    session("22222222-bbbb-4bbb-8bbb-222222222222", 15e6, 0, ["b"], { machine: "m1", harness: "t3", project: "tokenlayer" }),
    session("33333333-cccc-4ccc-8ccc-333333333333", 9e6, 9e6, ["a"], { machine: "m4", harness: "t3", project: "orchestrator" }),
    session("44444444-dddd-4ddd-8ddd-444444444444", 5e6, 0, ["b"], { machine: "m4", harness: "claude", project: "voicelayer" }),
    session("55555555-eeee-4eee-8eee-555555555555", 1e6, 0, ["b"], { machine: null, harness: null, project: null }),
  ];
  const t3 = new Map([
    ["11111111-aaaa-4aaa-8aaa-111111111111", { threadId: "thread:fixture-lead", title: "Tokenlayer lead: dashboard v2" }],
    ["22222222-bbbb-4bbb-8bbb-222222222222", { threadId: "thread:fixture-long", title: "A very long thread title that keeps going well past the width of its column so it has to be cut short" }],
  ]);
  const m4Titles = new Map([
    ["33333333-cccc-4ccc-8ccc-333333333333", { threadId: "thread:fixture-m4", title: "Mountain sample" }],
  ]);
  const posted: Posted[] = [];
  // R-255 #4: a test can make one read path fail (503) from the next refresh on.
  const fail = new Set<string>();
  const server = serve(async (r) => {
    const path = new URL(r.url).pathname;
    // The navigation case needs both fixtures on the same browser origin.
    if (opts.overview && r.method === "GET" && !["/routing", "/api/state", "/api/accounts", "/api/metrics", "/api/sessions"].includes(path)) {
      return opts.overview(r);
    }
    if (r.method === "POST") {
      posted.push({ path, body: await r.clone().json(), csrf: r.headers.get("X-CSRF-Token") });
    }
    if (fail.has(path)) return Response.json({ error: "Hub unavailable (render test)" }, { status: 503 });
    const h = new Headers(r.headers);
    h.set("Tailscale-User-Login", "render");
    return handler(new Request(r, { headers: h }));
  });
  const handler = createHandler({
    m4Threads: () => ({ threads: m4Titles }),
    vendors: async () => ({ error: "Vendor snapshot unavailable" }),
    logins: ["render"], origin: server.url.origin, secret: "s", hub: hub as any,
    ch: { queryJSON: async (sql: string) => {
      if (sql.includes("toStartOfHour(ts) AS hour")) return metrics as any;
      if (sql.includes("groupUniqArray(credential)")) return sessions as any;
      if (sql.includes("max(ts) AS last_at")) return [{ last_at: ch(now) }] as any;
      return [];
    } }, path: dir + "/state.json", events: dir + "/events.jsonl", page, m4: async () => STATES.fresh!, t3Threads: () => t3,
  });
  return { server, posted, hub, fail };
}

for (const width of [390, 1440])
  test.skipIf(!chrome)(`Routing: confirm each Fable split change at ${width} px`, async () => {
    const { server, posted, fail } = serveRouting();
    const b = shared;
    const click = (id: string) => b.evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
    const paint = `JSON.stringify({ chip: document.querySelector('#split-state').innerText.trim(),
      action: document.getElementById('power-btn')?.textContent, who: document.getElementById('split-confirmed').textContent })`;
    async function screenshot(name: string) {
      const dir = process.env.ROUTING_TOGGLE_SHOTS;
      if (!dir) return;
      const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      await Bun.write(join(dir, `${name}-${width}.png`), Buffer.from(shot.data, "base64"));
    }
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/routing`);
      const on = await until(b, paint, x => x.chip === "On");
      expect(on.action).toBe("Turn off");
      await screenshot("on");
      await click("power-btn");
      const confirmation = () => b.evaluate(`document.querySelector('dialog[open]').innerText`);
      expect(await confirmation()).toContain("Every model will use both accounts at normal priority.");
      expect(await b.evaluate("document.activeElement.textContent")).toBe("Cancel");
      expect(posted).toEqual([]);
      await screenshot("confirm-off");
      await click("power-cancel");
      expect(await b.evaluate("document.querySelector('dialog').open")).toBe(false);
      expect(posted).toEqual([]);

      await click("power-btn");
      await click("power-go");
      const off = await until(b, paint, x => x.chip === "Off");
      expect(off).toMatchObject({ action: "Turn on", who: expect.stringContaining("you, from this page") });
      await until(b, `JSON.stringify({ now: document.getElementById('now').textContent })`, x => x.now.startsWith("Now: the split is off"));
      await screenshot("off");
      await click("power-btn");
      expect(await confirmation()).toContain("Everything will go to the account whose week resets first.");
      expect(posted).toHaveLength(1);
      await screenshot("confirm-on");
      await click("power-go");
      expect(await until(b, paint, x => x.chip === "On")).toMatchObject({ action: "Turn off" });
      expect(posted.map(p => [p.path, p.body, !!p.csrf])).toEqual([
        ["/api/fable-split", { mode: "off" }, true],
        ["/api/fable-split", { mode: "partition" }, true],
      ]);

      fail.add("/api/fable-split");
      await click("power-btn");
      await click("power-go");
      await until(b, `JSON.stringify({ error: document.getElementById('power-error').textContent })`, x => !!x.error);
      expect(JSON.parse(await b.evaluate(paint)).chip).toBe("On");
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);
const ROUTING = `JSON.stringify({
  inner: innerWidth, scroll: document.documentElement.scrollWidth, title: document.title,
  current: document.querySelector('.nav a[aria-current=page]').getAttribute('href'),
  chip: document.querySelector('#split-state').innerText.trim(),
  controls: [...document.querySelectorAll('#split button, #split select, #split input, #split [role=button], .pop')].map(e => e.textContent.trim()),
  rule: document.querySelector('#rule').textContent, now: document.querySelector('#now').textContent,
  lanes: [...document.querySelectorAll('#lanes .lane')].map(l => [...l.children].map(c => c.innerText.replace(/\\s+/g, ' ').trim())),
  wires: [...document.querySelectorAll('#lanes .lane .wire')].map(w => [...w.querySelectorAll('i')].map(i => i.className)),
  traffic: [...document.querySelectorAll('#traffic-rows .traffic-row .t-label')].map(t => t.innerText.replace(/\\s+/g, ' ')),
  bars: document.querySelectorAll('#traffic-rows .fam-seg').length,
  segs: [...document.querySelectorAll('#traffic-rows .traffic-row svg')].map(s => [...s.querySelectorAll('.fam-seg')].map(e => e.getAttribute('class')).sort()
    .reduce((n, c) => (n[c.replace('fam-seg m-', '')] = (n[c.replace('fam-seg m-', '')] ?? 0) + 1, n), {})),
  legend: [...document.querySelectorAll('#traffic .legend > span')].filter(e => !e.hidden).map(e => e.textContent.trim()),
  bands: document.querySelectorAll('#traffic-rows .off-band').length, marks: document.querySelectorAll('#traffic-rows .m-429').length,
  axis: [...document.querySelectorAll('#traffic-rows .axis text')].map(t => t.textContent),
  threads: [...document.querySelectorAll('#threads-rows .th-row')].map(r => ({ title: r.querySelector('.tx b').textContent,
    where: r.querySelector('.where').textContent, hover: r.querySelector('.tx').title,
    copy: r.querySelector('[data-copy]') && [r.querySelector('[data-copy]').dataset.copy, r.querySelector('[data-copy]').getAttribute('aria-label')],
    acc: [r.querySelector('.acc').textContent, r.querySelector('.acc').title], when: r.querySelector('.when').textContent,
    cut: r.querySelector('.tx b').scrollWidth > r.querySelector('.tx b').clientWidth })),
  log: [...document.querySelectorAll('#log-list .entry')].map(e => ({ time: e.querySelector('.e-time').textContent, kind: e.querySelector('.kind').textContent,
    sum: e.querySelector('.e-sum').textContent, result: e.querySelector('.result').textContent.trim(), who: e.querySelector('.who').textContent })),
  tabs: [...document.querySelectorAll('#log-tabs .tab')].map(t => t.innerText.replace(/\\s+/g, ' ').trim()),
  // The CSP refuses inline style attributes: the bars must take their widths through the CSSOM, or they all look alike.
  meter: (() => { const i = document.querySelector('#lanes .bar i'); return i.getBoundingClientRect().width / i.parentElement.getBoundingClientRect().width; })(),
  families: [...document.querySelector('#threads-rows .track').querySelectorAll('i')].map(i => i.className),
  familyTitle: document.querySelector('#threads-rows .tok')?.title,
  tracks: [...document.querySelectorAll('#threads-rows .track')].map(t => [...t.children].reduce((n, i) => n + i.getBoundingClientRect().width, 0)),
  copyCaption: [...document.querySelectorAll('[data-copy]')].map(b => getComputedStyle(b, '::before').content).filter(c => c !== 'none'),
  wide: [...document.querySelectorAll('main *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1 && !e.closest('svg') && !e.closest('.pop'))
    .map(e => e.tagName + '.' + e.className).slice(0, 12),
  spillOut: [...document.querySelectorAll('main .card')].flatMap(c => {
    const edge = c.getBoundingClientRect().right - parseFloat(getComputedStyle(c).paddingRight) + 1;
    // The log's scroll box bleeds 8 px into the padding on purpose (the row hover reaches the edge); its rows may not.
    return [...c.querySelectorAll('*')].filter(e => !e.closest('svg') && !e.closest('.tip') && e.offsetParent && !e.matches('.log')
      && e.getBoundingClientRect().right > edge + (e.closest('.log') ? 8 : 0))
      .map(e => c.id + ' ' + e.tagName + '.' + e.className);
  }).slice(0, 12),
})`;
const READY = `document.querySelector('#lanes .lane') && document.querySelector('#traffic-rows .axis') && document.querySelector('#threads-rows .th-row') && document.querySelector('#log-list .entry')`;
for (const width of [390, 1440])
  test.skipIf(!chrome)(`Routing: off gap is unshaded at ${width} px`, async () => {
    const b = shared;
    const { server } = serveRouting({ on: false, now: offGapNow, events: offGapEvents });
    const { identifier } = await b.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `if (location.pathname === "/routing") Date.now = () => ${offGapNow};`,
    });
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/routing`);
      const bands = await until(b, `${READY} ? JSON.stringify([...document.querySelectorAll('#traffic .off-band')]
        .map(band => {
          const base = band.ownerSVGElement.querySelector('line.base');
          const left = Number(base.getAttribute("x1")), right = Number(base.getAttribute("x2"));
          return (Number(band.getAttribute("x")) - left) / (right - left);
        })) : "[]"`,
      (positions) => positions.length > 0);
      if (process.env.D2_SHOTS) {
        const clip = await b.evaluate(`(() => {
          const { x, y, width, height } = document.querySelector('#traffic').getBoundingClientRect();
          return { x, y: y + scrollY, width, height, scale: 1 };
        })()`);
        const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip });
        await Bun.write(join(process.env.D2_SHOTS, `off-gap-${width}.png`), Buffer.from(shot.data, "base64"));
      }
      expect(bands).toHaveLength(2);
      const start = (Math.floor(offGapNow / HOUR_MS) - 47) * HOUR_MS;
      const off = (Date.parse(offGapEvents.at(-1)!.at) - start) / (48 * HOUR_MS);
      for (const leftEdge of bands) expect(leftEdge).toBeCloseTo(off, 4);
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
      await b.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  }, 30_000);

for (const width of [390, 1440])
  test.skipIf(!chrome)(`renders the Routing page from fixtures at ${width} px`, async () => {
    const { server } = serveRouting();
    const b = shared;
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/routing`);
      const m = await until(b, `${READY} ? ${ROUTING} : "{}"`, (x) => x.log?.length > 0);
      expect(m.title).toBe("Claude routing – Tokenlayer");
      expect(m.current).toBe("/routing");
      expect(m.families).toEqual(["opus", "sonnet", "haiku", "other", "fable"]);
      expect(m.familyTitle).toContain("Sonnet");
      expect(m.controls).toEqual(["Turn off"]);
      expect(m.rule).toBe("Automatic: everything goes to the account whose week resets first. When it runs out, the other takes over.");
      expect(m.now).toBe("Now: no reset time is known, so Fable is on a and everything else on b."); // these fixtures carry no reset
      // The two lanes: Fable → its account; the other models → the other account, with the readings beside them.
      expect(m.lanes.map((l: string[]) => [l[0], l[2]])).toEqual([["Fable", "a"], ["Opus, Sonnet", "b"]]);
      expect(m.wires).toEqual([["fable"], ["mixed"]]); // V13: a mixed group's arrow is neutral, not the unknown-model grey
      expect(m.lanes[0].join(" ")).toContain("80%"); // 20% used → 80% left
      // Resets as facts: today's shape (no kind, never checked) and V9's (kind, expiry, checked 2 min ago).
      expect(m.lanes[0][5]).toBe("2 resets (kind unknown) Watched automatically · not checked yet");
      expect(m.lanes[1][5]).toMatch(/^1 Fable reset · until \d{1,2} \w{3} Watched automatically · checked 2 min ago$/); // the probe folds no-break spaces
      expect(m.lanes[1].join(" ")).toContain("Not used here");
      // Tokens per hour: one row per account, stacked columns, the split-off band and the rate-limited mark.
      expect(m.traffic[0]).toMatch(/^a \d+ M tokens Fable 100% Peak \d+ M · [A-Z][a-z]{2} \d\d:00$/); // DB1: each account's peak, under its total
      expect(m.traffic[1]).toMatch(/^b \d+ M tokens, 7 rate-limited Opus 100% Peak \d+ M · [A-Z][a-z]{2} \d\d:00$/);
      expect(m.bars).toBe(96);
      expect(m.segs).toEqual([{ fable: 48 }, { opus: 48 }]);
      // The legend names each family top of the stack first; "Unknown models" only when an unknown model served traffic.
      expect(m.legend).toEqual(["Fable", "Haiku", "Sonnet", "Opus", "Rate-limited", "Fable routing off", "Current hour so far"]);
      expect(m.bands).toBe(2); // one band per account row, from the off at -30 h to the on at -20 h
      expect(m.marks).toBe(1);
      expect(m.axis.at(-2)).toBe("Now");
      expect(m.axis.at(-1)).toMatch(/^\d\d:\d\d$/);
      expect(m.axis.filter((t: string) => /^\d\d:00$/.test(t)).length).toBeGreaterThanOrEqual(width < 600 ? 2 : 6);
      expect(m.axis.some((t: string) => /^\w{3} \d{1,2} \w{3}$/.test(t))).toBe(true); // the day under midnight
      // Top threads show titles and copy targets from both Macs and explain unmatched sessions.
      expect(m.threads.map((t: any) => t.title)).toEqual(["Tokenlayer lead: dashboard v2",
        "A very long thread title that keeps going well past the width of its column so it has to be cut short",
        "Mountain sample", "M4 · voicelayer", "Claude session 55555555"]);
      expect(m.threads[0].where).toBe("tokenlayer, on the M1");
      expect(m.threads[0].copy).toEqual(["thread:fixture-lead", "Copy the T3 thread id"]);
      expect(m.threads[0].hover).toBe("T3 thread thread:fixture-lead\nSession 11111111-aaaa-4aaa-8aaa-111111111111");
      expect(m.threads[0].acc).toEqual(["Both", "a and b"]);
      expect(m.threads[0].when).toMatch(/^(\w{3} )?\d\d:\d\d – (\w{3} )?\d\d:\d\d$/); // the weekday only on an end that is not today
      expect(m.meter).toBeCloseTo(0.8, 1);
      expect(m.tracks[0]).toBeGreaterThan(m.tracks[1]); // ranked: each bar shorter than the one above
      expect(m.tracks[1]).toBeGreaterThan(m.tracks[2]);
      expect(m.tracks[3]).toBeGreaterThan(m.tracks[4]);
      expect(m.copyCaption).toEqual([]); // icon-only copy buttons, no caption text on a phone
      expect(m.threads[1].cut).toBe(true); // the long title is cut with an ellipsis, not wrapped or spilled
      expect(m.threads[2].where).toBe("orchestrator, on the M4");
      expect(m.threads[2].copy).toEqual(["thread:fixture-m4", "Copy the T3 thread id"]);
      expect(m.threads[3].where).toBe("on the M4, no recent title in the M4 snapshot");
      expect(m.threads[3].copy).toEqual(["44444444-dddd-4ddd-8ddd-444444444444", "Copy the session id"]);
      // Event log: newest first, one line per operation, plain words for who acted.
      expect(m.tabs).toEqual(["All 7", "Split 4", "Resets 3"]);
      expect(m.log.map((e: any) => e.sum)).toEqual(["A Fable reset was used on a; detected from the meters",
        "b reset count set to 1", "Recorded the reset you pressed on a: 2 left",
        "b goes first", "Turned the split on: a serves Fable only",
        "Turning the split on did not stick: a serves Fable only", "Turned the split off: every model on both accounts"]);
      expect(m.log.map((e: any) => e.result)).toEqual(["Detected", "Saved", "Confirmed", "Confirmed", "Confirmed", "Not confirmed", "Confirmed"]);
      const times = m.log.map((e: any) => e.time);
      expect(times.every((t: string) => /^\d\d:\d\d:\d\d$/.test(t))).toBe(true); // to the second
      if (width >= 1440) expect(m.log.map((e: any) => e.who)).toEqual(["the controller", "you, from this page", "you, from this page", "the controller",
        "you, from this page", "you, from this page", "you, from this page"]);
      expect({ scroll: m.scroll, wide: m.wide, spill: m.spillOut }).toEqual({ scroll: Math.min(m.scroll, width), wide: [], spill: [] });
      if (process.env.D2_SHOTS) {
        const h = await b.evaluate("document.documentElement.scrollHeight");
        await b.send("Emulation.setDeviceMetricsOverride", { width, height: Math.min(h, 6000), deviceScaleFactor: 1, mobile: width < 600 });
        await Bun.sleep(300);
        const shot = await b.send("Page.captureScreenshot", { format: "png" });
        await Bun.write(join(process.env.D2_SHOTS, `routing-${width}.png`), Buffer.from(shot.data, "base64"));
      }
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);

// V11: every model family gets its own segment, tooltip line and legend entry; the keyboard reads the same tooltip.
test.skipIf(!chrome)("Routing: the hourly bars stack Opus, Sonnet, Haiku, Fable and Other apart, by pointer and keyboard", async () => {
  const { server } = serveRouting({ mixed: true });
  const b = shared;
  const key = async (k: string, code: number) => {
    await b.send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k, windowsVirtualKeyCode: code });
    await b.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: code });
  };
  const rtTip = `JSON.stringify({ on: document.querySelector('#traffic-tip').classList.contains('on'), text: document.querySelector('#traffic-tip').innerText,
    zero: [...document.querySelectorAll('#traffic-tip .r.zero')].map(r => r.dataset.family) })`;
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.goto(`http://127.0.0.1:${server.port}/routing`);
    const m = await until(b, `${READY} ? ${ROUTING} : "{}"`, (x) => x.log?.length > 0);
    // a: Fable and Opus and Haiku every hour, Sonnet once; b: Opus every hour, the unknown model once.
    expect(m.segs).toEqual([{ fable: 48, haiku: 48, opus: 48, sonnet: 1 }, { opus: 48, other: 1 }]);
    expect(m.legend).toEqual(["Fable", "Haiku", "Sonnet", "Opus", "Unknown models", "Rate-limited", "Fable routing off", "Current hour so far"]);
    expect(m.traffic[0]).toMatch(/^a \d+ M tokens Fable \d+%, Opus \d+%, Haiku \d+%, Sonnet <1% Peak \d+ M · [A-Z][a-z]{2} \d\d:00$/); // DB1: each account's peak, under its total
    expect(m.traffic[1]).toMatch(/^b \d+ M tokens, 7 rate-limited Opus >99%, Unknown models <1% Peak \d+ M · [A-Z][a-z]{2} \d\d:00$/); // shares sum to 100%: never "100%" beside a sliver
    // Baseline up in one bar: Opus, then Sonnet, Haiku, Fable, each segment above the one before it.
    const order = JSON.parse(await b.evaluate(`JSON.stringify((() => {
      const svg = document.querySelectorAll('#traffic-rows .traffic-row svg')[0];
      const segs = [...svg.querySelectorAll('.fam-seg')].map(e => ({ c: e.getAttribute('class').replace('fam-seg m-', ''), r: e.getBoundingClientRect() }));
      const x = segs.find(s => s.c === 'sonnet').r.x;
      return segs.filter(s => Math.abs(s.r.x - x) < 0.5).sort((p, q) => q.r.bottom - p.r.bottom).map(s => s.c);
    })())`));
    expect(order).toEqual(["opus", "sonnet", "haiku", "fable"]);
    // Geometry, as drawn (page CSS included): no segment hangs below its row's baseline, and in a's hours Opus (6 M) is
    // three times Haiku (2 M) tall, whatever else the stylesheet says about the class names.
    const geom = JSON.parse(await b.evaluate(`JSON.stringify([...document.querySelectorAll('#traffic-rows .traffic-row svg')].map(svg => {
      const base = svg.querySelector('line.base').getBoundingClientRect().bottom;
      const segs = [...svg.querySelectorAll('.fam-seg')];
      const h = (c) => segs.filter(e => e.classList.contains('m-' + c)).map(e => e.getBoundingClientRect().height);
      return { below: segs.filter(e => e.getBoundingClientRect().bottom > base + 1).length, opus: h('opus')[0], haiku: h('haiku')[0] };
    }))`));
    expect(geom.map((g: any) => g.below)).toEqual([0, 0]);
    expect(geom[0].opus / geom[0].haiku).toBeCloseTo(3, 0);
    // R-256-codex: each whole bar, gaps included, stands in proportion to its hour's total, so a taller bar always means
    // more tokens; and a's 500 k Sonnet hour keeps a visible Sonnet sliver.
    const spans = JSON.parse(await b.evaluate(`JSON.stringify([...document.querySelectorAll('#traffic-rows .traffic-row svg')].map(svg => {
      const base = svg.querySelector('line.base').getBoundingClientRect().bottom, left = svg.getBoundingClientRect().x;
      const slot = (svg.getBoundingClientRect().width - 40) / 48, out = {};
      for (const e of svg.querySelectorAll('.fam-seg')) {
        const r = e.getBoundingClientRect(), i = Math.floor((r.x + r.width / 2 - left - 40) / slot);
        out[i] = Math.max(out[i] ?? 0, base - r.top);
      }
      return { out, sonnet: svg.querySelector('.m-sonnet')?.getBoundingClientRect().height ?? null };
    }))`));
    const totals = [(i: number) => 4e6 + (i % 7) * 1e6 + 8e6 + (i === 45 ? 5e5 : 0), (i: number) => 12e6 + (i % 5) * 3e6 + (i === 44 ? 1e6 : 0)];
    spans.forEach((sp: any, row: number) => {
      expect(Object.keys(sp.out).length).toBe(48);
      const k = sp.out[47] / totals[row](47);
      for (let i = 0; i < 48; i++) expect(Math.abs(sp.out[i] - k * totals[row](i))).toBeLessThan(0.3);
    });
    expect(spans[0].sonnet).toBeGreaterThanOrEqual(1);
    // The colours are the families', one each, none a lab's.
    const fills = JSON.parse(await b.evaluate(`JSON.stringify(Object.fromEntries(['opus','sonnet','haiku','fable','other'].map(k =>
      [k, getComputedStyle(document.querySelector('#traffic-rows .m-' + k)).fill])))`));
    expect(fills).toEqual({ opus: "rgb(12, 123, 96)", sonnet: "rgb(244, 77, 171)", haiku: "rgb(125, 177, 56)", fable: "rgb(152, 135, 239)", other: "rgb(189, 189, 189)" });
    // Keyboard: focus a's chart, step back to hour 45 (Sonnet's hour). Every family is listed, top of the stack first;
    // a family with nothing that hour stays listed but dimmed, so the rows never jump while reading across hours.
    await b.evaluate(`document.querySelectorAll('#traffic-rows .traffic-row svg')[0].focus()`);
    for (let i = 0; i < 2; i++) await key("ArrowLeft", 37);
    const t45 = await until(b, rtTip, (x) => x.on && x.text.includes("Sonnet\n500 k"));
    expect(t45.text).toMatch(/^a, \w{3} \d\d:00 to \d\d:\d\d\nFable\n\d+ M\nUnknown models\n0\nHaiku\n2 M\nSonnet\n500 k\nOpus\n6 M\nRequests\n95$/);
    expect(t45.zero).toEqual(["other"]);
    await key("ArrowRight", 39);
    const t46 = await until(b, rtTip, (x) => x.text !== t45.text);
    expect(t46.zero).toEqual(["other", "sonnet"]);
    expect(await b.evaluate(`document.querySelector('#traffic .off-band + .band-label')?.textContent`)).toBe("Fable routing off");
    for (let i = 0; i < 24; i++) await key("ArrowLeft", 37);
    expect((await b.evaluate(`document.querySelector('#traffic-tip .t').textContent`)).endsWith(", Fable routing off")).toBe(true);
    // Pointer on b's hour 44: the unknown model shows on its own line.
    await b.evaluate(`document.activeElement.blur()`);
    // DB1 gave the legend its own row, so b's chart can start below a 900 px fold where a wider (Linux) font wraps the
    // subtitle; bring it into view first, as a reader would, so the pointer lands on the page.
    await b.evaluate(`document.querySelectorAll('#traffic-rows .traffic-row svg')[1].scrollIntoView({ block: 'center' }); true`);
    const box = JSON.parse(await b.evaluate(`JSON.stringify(document.querySelectorAll('#traffic-rows .traffic-row svg')[1].getBoundingClientRect())`));
    const slot = (box.width - 40) / 48;
    await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + 40 + slot * 44.5, y: box.y + box.height / 2 });
    const t44 = await until(b, rtTip, (x) => x.on && x.text.startsWith("b,") && x.text.includes("Unknown models\n1 M"));
    expect(t44.text).toMatch(/\nFable\n0\nUnknown models\n1 M\nHaiku\n0\nSonnet\n0\nOpus\n\d+ M\nRequests\n93$/);
    expect(t44.zero).toEqual(["fable", "haiku", "sonnet"]);
    if (process.env.D2_SHOTS) {
      await Bun.sleep(150);
      const shot = await b.send("Page.captureScreenshot", { format: "png" });
      await Bun.write(join(process.env.D2_SHOTS, `routing-hover-1440.png`), Buffer.from(shot.data, "base64"));
    }
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
  // R-256-codex: an unknown model logged with no tokens (one request, one 429) still earns "Unknown models" in the legend and
  // a tooltip line naming its request, while its hour draws only the rate-limited mark above b's Opus.
  const ghost = serveRouting({ ghost: true });
  try {
    await b.goto(`http://127.0.0.1:${ghost.server.port}/routing`);
    const m = await until(b, `${READY} ? ${ROUTING} : "{}"`, (x) => x.log?.length > 0);
    expect(m.legend).toEqual(["Fable", "Haiku", "Sonnet", "Opus", "Unknown models", "Rate-limited", "Fable routing off", "Current hour so far"]);
    expect(m.segs).toEqual([{ fable: 48 }, { opus: 48 }]);
    expect(m.marks).toBe(2);
    expect(m.traffic[1]).toMatch(/^b \d+ M tokens, 8 rate-limited Opus 100% Peak \d+ M · [A-Z][a-z]{2} \d\d:00$/);
    const box = JSON.parse(await b.evaluate(`JSON.stringify(document.querySelectorAll('#traffic-rows .traffic-row svg')[1].getBoundingClientRect())`));
    const slot = (box.width - 40) / 48;
    await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + 40 + slot * 43.5, y: box.y + box.height / 2 });
    const t43 = await until(b, rtTip, (x) => x.on && x.text.startsWith("b,") && x.text.includes("Unknown models"));
    expect(t43.text).toMatch(/\nFable\n0\nUnknown models\n1 request\n0\nHaiku\n0\nSonnet\n0\nOpus\n\d+ M\nRequests\n91\nRate-limited\n1$/);
    expect(t43.zero).toEqual(["fable", "haiku", "sonnet"]);
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    ghost.server.stop(true);
  }
}, 30_000);

test.skipIf(!chrome)("Routing: the chart hover, the log lines and filter, and nothing on the page writes", async () => {
  const { server, posted } = serveRouting();
  const b = shared;
  const click = (sel: string) => b.evaluate(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const q = (expr: string) => b.evaluate(expr);
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.goto(`http://127.0.0.1:${server.port}/routing`);
    await until(b, `${READY} ? '{"ok":1}' : "{}"`, (x) => x.ok);
    const csrf = await q(`document.querySelector('meta[name="csrf-token"]').content`);
    // Hover the rate-limited hour on b's row: the hover line names the hour and the 429 count.
    await q(`document.querySelectorAll('#traffic-rows .traffic-row')[1].scrollIntoView({ block: 'center' })`);
    const box = JSON.parse(await q(`JSON.stringify(document.querySelectorAll('#traffic-rows .traffic-row svg')[1].getBoundingClientRect())`));
    const slot = (box.width - 40) / 48;
    await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + 40 + slot * 40.5, y: box.y + box.height / 2 });
    const { tip } = await until(b, `JSON.stringify({ tip: document.querySelector('#traffic-tip').classList.contains('on') && document.querySelector('#traffic-tip').innerText })`, (x) => !!x.tip);
    expect(tip).toMatch(/^b, \w{3} \d\d:00 to \d\d:\d\d\nFable\s*0\nHaiku\s*0\nSonnet\s*0\nOpus\s*\d+ M\nRequests\s*90\nRate-limited\s*7$/);
    // Open a log line (the unconfirmed one, sixth): its steps show, with the operation id to copy. The Resets tab keeps only resets.
    await q(`document.querySelectorAll('#log-list .entry')[5].querySelector('button').click()`);
    const opened = JSON.parse(await q(`JSON.stringify({ open: document.querySelectorAll('#log-list .entry')[5].dataset.open,
      steps: document.querySelectorAll('#log-list .entry')[5].querySelector('.steps').innerText })`));
    expect(opened.open).toBe("true");
    expect(opened.steps).toContain("Asked");
    expect(opened.steps).toContain("a serves Fable only");
    expect(opened.steps).toContain("No matching readback");
    expect(opened.steps).toContain("Operation op-fail");
    await click('#log-tabs .tab[data-kind="Reset"]');
    expect(await q(`[...document.querySelectorAll('#log-list .kind')].map(k => k.textContent).join(',')`)).toBe("Reset,Reset,Reset");
    // The controller's detected reset, opened: its one step in plain words.
    await q(`document.querySelector('#log-list .entry').querySelector('button').click()`);
    expect(await q(`document.querySelector('#log-list .entry .steps').innerText`)).toContain("a resets left → 1");
    // The copy button swaps to a check for a moment, once the clipboard has answered.
    // Headless Chrome refuses the real one; routing-refresh.test.ts has the refused copy.
    await q(`Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} } }); true`);
    await click("#threads-rows [data-copy]");
    expect((await until(b, `JSON.stringify({ icon: document.querySelector('#threads-rows [data-copy] use').getAttribute('href') })`, (x) => x.icon === "#i-check")).icon).toBe("#i-check");
    // Refresh only re-reads; a full minute of the page's own timers sends no write either.
    await click("#refresh-now");
    await until(b, `JSON.stringify({ idle: !document.querySelector('#refresh-now').hasAttribute('aria-busy') })`, (x) => x.idle);
    expect(posted).toEqual([]);
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);

// V10: a spill is drawn where traffic goes now. b is at its weekly cap, so the other models' group moves to a's row with a
// dashed arrow and says where it came from; b's row serves nothing first, and the "now" line says why and until when.
for (const width of [390, 1440])
  test.skipIf(!chrome)(`Routing: the other models spill over to a when b is out, at ${width} px`, async () => {
    const { server, posted } = serveRouting({ scene: "other-out" });
    const b = shared;
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/routing`);
      const m = await until(b, `${READY} ? ${ROUTING} : "{}"`, (x) => x.log?.length > 0);
      expect(m.controls).toEqual(["Turn off"]);
      expect(m.now).toMatch(/^Now: b is out until (\w{3} \d\d:\d\d|\d\d:\d\d today), so everything is on a\.$/);
      expect(m.lanes.map((l: string[]) => [l[0], l[2]])).toEqual([["Every model spilled from b", "a"], ["Nothing first right now", "b"]]);
      expect(m.wires).toEqual([["mixed moved"], ["idle"]]);
      expect(m.lanes[1][3]).toBe("0%"); // b's weekly meter shows why
      expect({ scroll: m.scroll, wide: m.wide, spill: m.spillOut }).toEqual({ scroll: Math.min(m.scroll, width), wide: [], spill: [] });
      if (width >= 1440) {
        // The arrow meets its group's label line, not the "spilled from" line under it.
        const gap = JSON.parse(await b.evaluate(`JSON.stringify((() => {
          const lane = document.querySelector('#lanes .lane'), mid = (r) => r.top + r.height / 2;
          // The label's own line: a range over its first text node, not the block that also holds "spilled from".
          const labels = [...lane.querySelectorAll('.models .grp > span')].map((s) => { const g = document.createRange(); g.selectNodeContents(s.firstChild); return mid(g.getBoundingClientRect()); });
          return [...lane.querySelectorAll('.wire i')].map((i, k) => Math.abs(mid(i.getBoundingClientRect()) - labels[k]));
        })())`));
        expect(gap.length).toBe(1);
        expect(gap.every((d: number) => d <= 3)).toBe(true);
      }
      expect(posted).toEqual([]);
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);

// V13: the card's lanes wear the chart's family colours. Every lane swatch paints exactly the chart legend's swatch for
// its family (Opus green, Sonnet pink, Fable purple), so "Opus, Sonnet" reads green + pink; grey is only the unknown
// model, the chart's "Unknown models". A one-family arrow takes its family's colour; a mixed group's arrow is a neutral
// ink, never the unknown-model grey. A spill keeps its dashed arrow and "spilled from" line.
// R-258: `long` is a 75-character hyphenated unknown id, which must wrap inside its mark at both widths; `lookalike` ids
// are unknown models however they read (the chart's prefix keys, not a substring); `two-off` puts two unknown ids on both
// accounts with the hub off, where each "Every model" row shows one grey swatch for both.
const LONG_ID = "mystery-model-with-several-long-words-and-many-hyphen-separated-segments-1";
const VARIANTS = { unknown: { ids: ["mystery-model-1"] }, long: { ids: [LONG_ID] }, lookalike: { ids: ["vendor-opus-preview", "vendor-fable-preview"] },
  "two-off": { ids: ["mystery-model-1", "mystery-model-2"], both: true } } as const;
for (const [scene, variant, width] of [["normal", null, 1440], ["normal", null, 390], ["normal", "unknown", 1440], ["other-out", null, 1440], ["other-out", null, 390], ["off", null, 1440],
  ["normal", "long", 1440], ["normal", "long", 390], ["normal", "lookalike", 1440], ["off", "two-off", 1440]] as const)
  test.skipIf(!chrome)(`Routing: the lanes use the chart's family colours (${scene}${variant ? ", " + variant : ""}, ${width} px)`, async () => {
    const unknown = variant ? VARIANTS[variant] : undefined;
    const { server, posted } = serveRouting(scene === "off" ? { on: false, unknown } : { scene, unknown });
    const b = shared;
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/routing`);
      await until(b, `${READY} ? ${ROUTING} : "{}"`, (x) => x.log?.length > 0);
      // The card's still, taken before the checks so the same run on the base gives the "before" still.
      if (process.env.D2_SHOTS) {
        const r = JSON.parse(await b.evaluate(`JSON.stringify((() => { const e = document.querySelector('#split'); e.scrollIntoView(); const r = e.getBoundingClientRect(); return { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height }; })())`));
        await Bun.sleep(200);
        const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: r.x, y: r.y, width: r.w, height: r.h, scale: 2 } });
        await Bun.write(join(process.env.D2_SHOTS, `v13-lanes-${scene}${variant ? "-" + variant : ""}-${width}.png`), Buffer.from(shot.data, "base64"));
      }
      const c = JSON.parse(await b.evaluate(`JSON.stringify((() => {
        const bg = (e) => getComputedStyle(e).backgroundColor;
        const legend = Object.fromEntries([...document.querySelectorAll('.legend .sw')].map((s) => [s.classList[1], bg(s)]));
        return { legend,
          lanes: [...document.querySelectorAll('#lanes .lane')].map((l) => [...l.querySelectorAll('.grp:not(.idle)')].map((g) => ({
            fams: [...g.querySelectorAll('.fam')].map((f) => [f.dataset.family, f.textContent.trim().replace(/,$/, ''), bg(f.querySelector('.sw'))]),
            small: g.querySelector('small')?.textContent ?? null })),
          ),
          wires: [...document.querySelectorAll('#lanes .lane .wire i:not(.idle)')].map((i) => [i.className, getComputedStyle(i).color]),
          rgb: (() => { const p = document.createElement('i'); p.style.color = getComputedStyle(document.body).getPropertyValue('--ink-3'); document.body.append(p);
            const v = getComputedStyle(p).color; p.remove(); return v; })() };
      })())`));
      // The legend itself: the chart's family colours (the other-models swatch is hidden but still painted grey).
      expect(c.legend).toEqual({ fable: "rgb(152, 135, 239)", haiku: "rgb(125, 177, 56)", sonnet: "rgb(244, 77, 171)", opus: "rgb(12, 123, 96)", other: "rgb(189, 189, 189)" });
      const flat = c.lanes.flat().flatMap((g: any) => g.fams).filter(([key]: string[]) => key); // "Every model": checked swatch by swatch below
      for (const [key, , colour] of flat) expect([key, colour]).toEqual([key, c.legend[key]]);
      const keys = (l: any[]) => l.map((g) => g.fams.map((f: string[]) => f[0] + ":" + f[1]));
      if (variant === "lookalike") {
        // R-258b: like the controller (only `claude-fable-…` is Fable), "vendor-fable-preview" is a non-Fable model, so b
        // serving it is its normal place: no "spilled from", no dashed arrow. Both lookalikes are grey and named as written.
        expect(c.lanes.map(keys)).toEqual([[["fable:Fable"]],
          [["opus:Opus", "sonnet:Sonnet", "other:vendor-opus-preview", "other:vendor-fable-preview"]]]);
        expect(c.lanes.flat().map((g: any) => g.small).filter(Boolean)).toEqual([]);
        expect(c.wires).toEqual([["fable", "rgb(152, 135, 239)"], ["mixed", c.rgb]]);
      } else if (scene === "normal") {
        expect(c.lanes.map(keys)).toEqual([[["fable:Fable"]], [["opus:Opus", "sonnet:Sonnet", ...(unknown ? ["other:" + unknown.ids[0]] : [])]]]);
        expect(c.wires).toEqual([["fable", "rgb(152, 135, 239)"], ["mixed", c.rgb]]);
      } else if (scene === "off") {
        // The hub off: "Every model" on both accounts, with its families' swatches before the text and a neutral arrow.
        expect(c.lanes.map((l: any[]) => l.map((g) => g.fams.map((f: string[]) => f[1])))).toEqual([[["Every model"]], [["Every model"]]]);
        expect(JSON.parse(await b.evaluate(`JSON.stringify([...document.querySelectorAll('#lanes .grp .fam')].map((f) =>
          [...f.querySelectorAll('.sw')].map((s) => s.classList[1] + " " + (getComputedStyle(s).backgroundColor === ${JSON.stringify(c.legend)}[s.classList[1]]))))`)))
          .toEqual(Array(2).fill(["opus true", "sonnet true", ...(unknown ? ["other true"] : []), "fable true"]));
        expect(c.wires).toEqual([["mixed", c.rgb], ["mixed", c.rgb]]);
      } else {
        // b goes first by its reset but is out: every model is on a, under one dashed neutral arrow that says where from.
        expect(c.lanes.map((l: any[]) => l.map((g) => [g.fams.map((f: string[]) => f[1]), g.small]))).toEqual([
          [[["Every model"], "spilled from b"]], []]);
        expect(c.wires).toEqual([["mixed moved", c.rgb]]);
      }
      // Only a group of unknown models alone wears the grey arrow.
      expect(c.wires.every(([cls, colour]: string[]) => colour !== c.legend.other || cls.split(" ")[0] === "other")).toBe(true);
      // No lane label overflows its column, and the page stays the viewport's width, at either width (R-258 #1: a long id
      // once widened the 390 px page to 605 px). A long id wraps within its own mark and is shown whole.
      const fit = JSON.parse(await b.evaluate(`JSON.stringify({
        over: [...document.querySelectorAll('#lanes .models, #lanes .fam')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.className),
        doc: document.documentElement.scrollWidth, view: document.documentElement.clientWidth,
        long: [...document.querySelectorAll('#lanes .fam')].filter((f) => f.textContent.includes(${JSON.stringify(LONG_ID)})).map((f) => {
          const m = f.closest('.models').getBoundingClientRect(), r = f.getBoundingClientRect();
          return { whole: f.textContent.trim() === ${JSON.stringify(LONG_ID)}, inside: r.left >= m.left - 1 && r.right <= m.right + 1, lines: Math.round(r.height / 20) };
        }) })`));
      expect(fit.over).toEqual([]);
      expect(fit.doc).toBeLessThanOrEqual(fit.view);
      if (variant === "long") {
        expect(fit.long.map((x: any) => [x.whole, x.inside])).toEqual([[true, true]]);
        expect(fit.long[0].lines).toBeGreaterThan(1); // it wrapped, rather than being cut
      }
      expect(posted).toEqual([]);
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);

// V10: Fable spills to b when a is out of Fable. The spilled group is the FIRST of two on b's row, and each arrow still
// meets its own label (a two-line "spilled from" once pushed the second arrow off its label).
test.skipIf(!chrome)("Routing: Fable spills over to b when a is out of Fable, and both arrows meet their labels", async () => {
  const { server, posted } = serveRouting({ scene: "fable-out" });
  const b = shared;
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.goto(`http://127.0.0.1:${server.port}/routing`);
    const m = await until(b, `${READY} ? ${ROUTING} : "{}"`, (x) => x.log?.length > 0);
    expect(m.now).toMatch(/^Now: no reset time is known, so Fable goes to a first and everything else to b first\. a is out of Fable until (\w{3} \d\d:\d\d|\d\d:\d\d today), so Fable is on b\.$/);
    expect(m.lanes.map((l: string[]) => [l[0], l[2]])).toEqual([["Nothing first right now", "a"], ["Fable spilled from a Opus, Sonnet", "b"]]);
    expect(m.wires).toEqual([["idle"], ["fable moved", "mixed"]]);
    expect(m.lanes[0][4]).toBe("0%"); // a's Fable meter shows why
    const gap = JSON.parse(await b.evaluate(`JSON.stringify((() => {
      const lane = document.querySelectorAll('#lanes .lane')[1], mid = (r) => r.top + r.height / 2;
      const labels = [...lane.querySelectorAll('.models .grp > span')].map((s) => { const g = document.createRange(); g.selectNodeContents(s.firstChild); return mid(g.getBoundingClientRect()); });
      return [...lane.querySelectorAll('.wire i')].map((i, k) => Math.abs(mid(i.getBoundingClientRect()) - labels[k]));
    })())`));
    expect(gap.length).toBe(2);
    expect(gap.every((d: number) => d <= 3)).toBe(true);
    expect(posted).toEqual([]);
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);

// R-255 #2: an Opus-only cooldown on b sends Opus to a while Sonnet stays on b (the real planner and status(), confirmed
// ON). The lanes show the mix, model by model, and the now line names only Opus.
for (const width of [390, 1440])
  test.skipIf(!chrome)(`Routing: an Opus-only spill moves only Opus, at ${width} px`, async () => {
    const { server, posted } = serveRouting({ scene: "opus-cool" });
    const b = shared;
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/routing`);
      const m = await until(b, `${READY} ? ${ROUTING} : "{}"`, (x) => x.log?.length > 0);
      expect(m.chip).toBe("On");
      expect(m.now).toMatch(/^Now: no reset time is known, so Fable goes to a first and everything else to b first\. b is out for Opus until (\w{3} \d\d:\d\d|\d\d:\d\d today), so Opus is on a; Sonnet stays on b\.$/);
      expect(m.lanes.map((l: string[]) => [l[0], l[2]])).toEqual([["Fable Opus spilled from b", "a"], ["Sonnet", "b"]]);
      expect(m.wires).toEqual([["fable", "opus moved"], ["sonnet"]]); // V13: one family, its own colour
      expect({ scroll: m.scroll, wide: m.wide, spill: m.spillOut }).toEqual({ scroll: Math.min(m.scroll, width), wide: [], spill: [] });
      if (process.env.D2_SHOTS) {
        const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
        await Bun.write(join(process.env.D2_SHOTS, `routing-opus-cool-${width}.png`), Buffer.from(shot.data, "base64"));
      }
      expect(posted).toEqual([]);
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);

// R-255 #1: OFF asked for, but the hub still reads back the split (status() is UNKNOWN). The page never says the hub is
// off: it says it is turning off, unconfirmed, and draws the catalogs it actually reads (Fable on a, the rest on b).
test.skipIf(!chrome)("Routing: a requested OFF the hub has not confirmed is said as unconfirmed, with the lanes it reads", async () => {
  const { server, posted } = serveRouting({ scene: "off-pending" });
  const b = shared;
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.goto(`http://127.0.0.1:${server.port}/routing`);
    const m = await until(b, `${READY} ? ${ROUTING} : "{}"`, (x) => x.log?.length > 0);
    expect(m.chip).toBe("Not confirmed");
    expect(m.now).toBe("Now: turning off, but the hub hasn't confirmed it yet. The lanes show the routing it still reads back.");
    expect(m.now).not.toContain("the split is off");
    expect(m.lanes.map((l: string[]) => [l[0], l[2]])).toEqual([["Fable", "a"], ["Opus, Sonnet", "b"]]);
    if (process.env.D2_SHOTS) {
      const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      await Bun.write(join(process.env.D2_SHOTS, "routing-off-pending-1440.png"), Buffer.from(shot.data, "base64"));
    }
    expect(posted).toEqual([]);
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);

// R-255 #4: after a normal read, the controller spills (b at its weekly cap, a's exclusions lifted) and the next
// /api/accounts fails while /api/state answers ON for the new plan. The page keeps the old lanes, greyed and labelled as
// last read, and never says "Now: normal" or claims the new route from old catalogs.
for (const width of [390, 1440])
  test.skipIf(!chrome)(`Routing: a failed accounts read keeps the lanes as last read and claims no route, at ${width} px`, async () => {
    const { server, posted, hub, fail } = serveRouting();
    const b = shared;
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/routing`);
      const first = await until(b, `${READY} ? ${ROUTING} : "{}"`, (x) => x.log?.length > 0);
      expect(first.now).toBe("Now: no reset time is known, so Fable is on a and everything else on b.");
      const before = JSON.parse(await b.evaluate(`JSON.stringify({ stale: document.querySelector('#lanes').hasAttribute('data-stale'), read: document.querySelector('#updated').textContent })`));
      expect(before.stale).toBe(false);
      const bq = hub.obs[1]! as any;
      bq.quota = structuredClone(bq.quota);
      bq.quota.signals["Anthropic-Ratelimit-Unified-7d-Utilization"] = "1";
      bq.quota.signals["Anthropic-Ratelimit-Unified-7d-Status"] = "rejected";
      hub.rules.a = [];
      fail.add("/api/accounts");
      await b.evaluate(`document.querySelector('#refresh-now').click()`);
      const m = await until(b, `JSON.stringify((() => { const r = ${ROUTING.replace(/^JSON\.stringify\(/, "(").replace(/\)$/, ")")};
        return { ...r, stale: document.querySelector('#lanes').hasAttribute('data-stale'), label: document.querySelector('#lanes').getAttribute('aria-label'),
          status: document.querySelector('#load-status').textContent, read: document.querySelector('#updated').textContent }; })())`,
        (x) => /^Now: not confirmed/.test(x.now ?? ""));
      expect(m.now).toMatch(/^Now: not confirmed\. Could not read the accounts at \d\d:\d\d; the lanes below are as last read at \d\d:\d\d\.$/);
      expect(m.lanes.map((l: string[]) => [l[0], l[2]])).toEqual([["Fable", "a"], ["Opus, Sonnet", "b"]]);
      expect(m.stale).toBe(true);
      expect(m.label).toMatch(/^Where each model went, as last read at \d\d:\d\d$/);
      expect(m.status).toMatch(/^Last full read \d\d:\d\d; could not read accounts at \d\d:\d\d$/);
      expect(m.read).toBe(before.read); // the read clock did not move on a partial read
      if (process.env.D2_SHOTS) {
        const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
        await Bun.write(join(process.env.D2_SHOTS, `routing-read-failed-${width}.png`), Buffer.from(shot.data, "base64"));
      }
      // The next full read confirms the new route.
      fail.clear();
      await b.evaluate(`document.querySelector('#refresh-now').click()`);
      const after = await until(b, `JSON.stringify({ now: document.querySelector('#now').textContent, stale: document.querySelector('#lanes').hasAttribute('data-stale') })`,
        (x) => !/^Now: not confirmed/.test(x.now ?? ""));
      expect(after.now).toMatch(/^Now: no reset time is known, so .+ first\. b is out( until .+)?, so everything is on a\.$/);
      expect(after.stale).toBe(false);
      expect(posted).toEqual([]);
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);

// CI #246: the fresh run above opens the old /#controls link, shell.js replaces it with /routing, and a read sent while
// that happened came back as a CDP error that the harness turned into a TypeError. The harness now waits for the page a
// navigation ends on, and a refused command or a throwing page says so by name.
test.skipIf(!chrome)("the harness reads an old anchor link only once its own page has loaded, and names CDP errors", async () => {
  const { server } = serveRouting();
  const b = shared;
  try {
    // A slow renderer (like CI's 2-core runner) keeps the redirect in flight after Page.navigate has answered.
    await b.send("Emulation.setCPUThrottlingRate", { rate: 20 });
    await b.goto(`http://127.0.0.1:${server.port}/#controls`, "/routing");
    // No polling: the first read already sees the final page, fully loaded.
    expect(await b.evaluate("location.pathname + ' ' + document.readyState")).toBe("/routing complete");
    await expect(b.send("Runtime.evaluate", { expression: "1", contextId: 987654 }))
      .rejects.toThrow(/^CDP Runtime\.evaluate failed: Cannot find context with specified id/);
    await expect(b.evaluate("null.x")).rejects.toThrow(/^page threw: TypeError/);
  } finally {
    await b.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);

// W1: the Usage limits view from fixtures: lab tabs with counts, one merged card per lab, the account list,
// stale words, the one-line chart tooltip with the 24 h pace, and no sideways scroll. GETs only; nothing is clicked
// except tabs and the chart hover, which never write.
const spendFixture = spendApps(israelDay(now), now);
function overviewHandler(withVendorHistory = false, antigravity?: object, vendorFailure: () => "throw" | "snapshot" | null = () => null,
  handReading?: NonNullable<Awaited<ReturnType<typeof readHandReading>>>, agyQuota: object | null = null,
  vendorRows: Record<string, object> = {}, opts: { idleStart?: boolean; backlog?: boolean; noSeasonal?: boolean; slow?: Promise<unknown>; removed?: () => string[];
    inject?: (body: any) => void; identity?: boolean; agents?: object[]; spend?: (sql: string) => unknown;
    /** The recent pace's raw readings for one lookback's query (default: the same two hours for every lookback). */
    paceRows?: (sql: string) => object[] | null } = {}) {
  const dir = mkdtempSync(tmpdir() + "/dash-ov-");
  dirs.push(dir);
  writeFileSync(dir + "/state.json", JSON.stringify({ ...state(), mode: "partition", fableAccount: "a" }));
  const hub = fakeHub();
  // `removed` drops accounts from the hub between refreshes (an account that disappears while selected).
  if (opts.identity) for (const c of hub.obs) c.email = `${c.id}@${c.id}.invalid`;
  const getObservations = hub.observations;
  hub.observations = async () => (await getObservations()).filter(a => !opts.removed?.().includes(a.id));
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
    return { credential: labelHash(c), hour, requests: 1, reset: reset(c === "a" ? 100 : 130), u: (c === "a" ? 0.5 : 0.02) + i * 0.003,
      fu: c === "a" ? 0.3 + i * 0.002 : null, read_at: Math.min(now - 60_000, hour + 1800_000) };
  }));
  // Cut D: 30 days of readings per Claude account (a synthetic weekly rhythm), so the usual-week line has two earlier
  // weeks to learn from. `noSeasonal` gives account b five days only: its line and the pooled line abstain. Readings
  // every 20 min up to 5 min before the fixture clock, each ingested a minute later. The current week is lifted so its
  // latest reading is the hub's (a: 80% weekly, 20% Fable; b: 14% weekly), as the drained rows would be.
  const seasonal = ["a", "b"].flatMap(c => {
    const rows = seasonalMeter({ from: now - (c === "b" && opts.noSeasonal ? 5 : 30) * 24 * 3600_000 + 3600_000 - 5 * 60_000,
      to: now - 5 * 60_000, everyMin: 20, firstReset: now + (c === "a" ? 100 : 130) * 3600_000 });
    const last = rows.at(-1)!;
    const at = (target: number) => rows.map(r => r.reset === last.reset ? { ...r, pct: Math.min(100, r.pct + target - last.pct) } : r);
    const as = (m: string, list: typeof rows) => list.map(r => ({ credential: labelHash(c), meter: m, u: r.pct / 100,
      reset: String(r.reset! / 1000), at: r.at, available: r.at + 60_000 }));
    return c === "a" ? [...as("weekly", at(80)), ...as("fable", at(80).map(r => ({ ...r, pct: r.pct / 4 })))] : as("weekly", at(14));
  });
  const vendorFixture = {observed_at:new Date(now).toISOString(), vendors:Object.fromEntries(["codex","cursor","antigravity"].map(id => [id, {
    ...(opts.identity && id !== "antigravity" ? {account_handle:(id === "codex" ? "a" : "b").repeat(32)} : {}),
    name:id, pct:id==="codex"||id==="cursor" ? 36 : null, observed_at:new Date(now).toISOString(),
    resets_at:new Date(now+48*3600000).toISOString(),window:"7d",stale:false,
    history:id==="codex"||id==="cursor" ? Array.from({length:14*24},(_,i)=>{
      const at=new Date(now-(14*24-i)*3600000).toISOString();
      return {hour:at,read_at:at,pct:i%100,window:"7d",reset_at:null};
    }) : [],
    // What the server sends for a series with under two weeks of readings: a line per window that abstains, and says why.
    forecasts:Object.fromEntries(["7d","5h","monthly","other"].map(w => [w, {method:"hour-of-week", points:null,
      reason:"needs two earlier weeks of readings; has 13.9 days", history_days:13.9,
      measured:{scored_at:null, reason:"this meter was not in the last weekly check"}}]))
  }]))};
  if (antigravity) Object.assign(vendorFixture.vendors.antigravity!, antigravity);
  for (const [id, row] of Object.entries(vendorRows)) Object.assign(vendorFixture.vendors[id]!, row);
  const file = join(dir, "hand-readings.json");
  if (handReading) writeFileSync(file, JSON.stringify({ antigravity: handReading }), { mode: 0o600 });
  // Account a was scored by a weekly check (its own numbers); b was not. The pooled total has none of its own.
  const h = (n: number, mae: number) => ({ eligible: n + 10, targets: n + 5, predicted: n + 2, n, mae, target_coverage: 0.9, prediction_coverage: 0.95,
    paired: n, paired_mae: mae, pace1_mae: mae + 2, pace3_mae: mae + 1, pace6_mae: mae + 1.5, pace_mae: mae + 1, completed_cycles: 3 });
  const forecastScores = () => ({ last: { at: new Date(now - 4 * 24 * 3600_000).toISOString(), ok: true },
    scores: { version: 2 as const, method: "hour-of-week" as const, scored_at: new Date(now - 4 * 24 * 3600_000).toISOString(),
      cutoff: new Date(now - 4 * 24 * 3600_000).toISOString(), window_days: 30,
      series: { [`claude/weekly/${labelHash("a")}`]: { qualified: true, observations: 700,
        horizons: { "6h": h(120, 1.8), "24h": h(12, 4.1), reset: h(40, 6.3) } } } } });
  const handler = createHandler({
    forecastScores,
    vendorIdentity: opts.identity ? async provider => `${provider}@generated.invalid` : undefined,
    handReading: () => readHandReading(file),
    agyQuota: async () => agyQuota as any,
    vendors: async () => {
      const failure = vendorFailure();
      if (failure === "throw") throw Error("fixture vendor refresh failure");
      return withVendorHistory && !failure ? vendorFixture as any : {error:"Vendor snapshot unavailable"};
    },
    logins: ["render"], origin: "http://127.0.0.1", secret: "s", hub: hub as any,
    ch: { queryJSON: async (sql: string) => {
      const spend = (opts.spend ?? spendFixture)(sql);
      if (spend) return spend as any;
      if (sql.includes("tokenlayer.proxy_usage") && sql.includes(" AS available")) return seasonal as any;
      if (sql.includes("ARRAY JOIN")) return (opts.paceRows?.(sql) ?? [...pace("a", 0.778), ...pace("b", 0.118)]) as any;
      if (sql.includes("AS read_at") && opts.backlog) return hist.filter(r => {
        const ago = Math.floor((now - r.hour) / 3600_000);
        return ago >= 4 && (r.credential !== labelHash("a") || (ago <= 16 && ago !== 9));
      }) as any;
      if (sql.includes("AS read_at")) return (opts.idleStart
        ? hist.filter(r => r.credential !== labelHash("a") || r.hour >= now - 12 * 3600_000) : hist) as any;
      if (sql.includes("ship_heartbeat")) return [{ machine: "m4", last_beat: now - 20_000, result: "ok", error_class: "", now }] as any;
      if (sql.includes("running_now")) return [{ machine: "m1", running_now: 3, last_hour: 9, last_day: 40, last_event: now },
        { machine: "m4", running_now: 5, last_hour: 11, last_day: 60, last_event: now }] as any;
      if (sql.includes("AS agents")) return (opts.agents ?? [{ machine: "m4", hour: Math.floor(now / 3600_000) * 3600, agents: 7 }]) as any;
      if (sql.includes("AS now")) return [{ now }] as any;
      if (sql.includes("AS folder")) return [{ project: "brainlayer", requests: 10, tokens: 9e8, fable_tokens: 0, newest: now - 60_000,
          family_fable_tokens: 0, opus_tokens: 5e8, sonnet_tokens: 3e8, haiku_tokens: 1e8, other_tokens: 0 },
        { project: "orchestrator", requests: 5, tokens: 4e8, fable_tokens: 3e8, newest: now - 60_000 },
        { project: "(no folder recorded)", requests: 1, tokens: 1e6, fable_tokens: 0, newest: now - 60_000 }] as any;
      return [];
    } }, path: dir + "/state.json", events: dir + "/events.jsonl", page,
    m4: async () => vendorFailure() === "snapshot" ? STATES.asleep! : STATES.fresh!,
  });
  return async (r: Request) => {
    if (r.method !== "GET" && !(opts.identity && new URL(r.url).pathname === "/api/identity"))
      return new Response("render test is read-only", { status: 405 });
    // U2_BASE=<dir>: serve main's browser files (base-overview.js, base-app.css) for the PR's "before" captures.
    if ((process.env.U2_BASE || process.env.W10_BASE) && ["/overview.js", "/app.css"].includes(new URL(r.url).pathname)) {
      const name = new URL(r.url).pathname === "/overview.js" ? "base-overview.js" : "base-app.css";
      const base = (process.env.U2_BASE || process.env.W10_BASE)!;
      return new Response(name.endsWith(".css") ? Bun.file(join(base, name)) : overviewSource(await Bun.file(join(base, name)).text()), {headers:{"Content-Type":name.endsWith(".css") ? "text/css" : "text/javascript"}});
    }
    if (opts.identity && process.env.IDENTITY_BASE && ["/overview.js", "/app.css"].includes(new URL(r.url).pathname)) {
      const name = new URL(r.url).pathname === "/overview.js" ? "base-overview.js" : "base-app.css";
      return new Response(name.endsWith(".css") ? Bun.file("docs.local/identity/" + name) : overviewSource(await Bun.file("docs.local/identity/" + name).text()), {headers:{"Content-Type":name.endsWith(".css") ? "text/css" : "text/javascript"}});
    }
    // Cut D: a slow 1 h reply, released by the test, proves a late reply never overwrites a newer choice.
    if (opts.slow && r.url.includes("/api/overview?window=1h")) await opts.slow;
    // R-236 #5: the 6 h window fails, so the page must keep its 3 h label and say the refresh failed.
    if (r.url.includes("/api/overview?window=6h")) return new Response("{}", { status: 500 });
    const h = new Headers(r.headers);
    h.set("Tailscale-User-Login", "render");
    if (opts.identity && r.method === "POST") h.set("Origin", "http://127.0.0.1");
    if (opts.inject) h.delete("accept-encoding");
    if (opts.removed?.().length) h.set("X-Tokenlayer-Refresh", "1");
    const result = await handler(new Request(r, { headers: h }));
    // `inject` edits the served overview body (a forecast the fixture data cannot produce directly).
    if (!opts.inject || !result.ok || !r.url.includes("/api/overview?")) return result;
    const body = await result.json();
    opts.inject(body);
    return Response.json(body, { headers: result.headers });
  };
}
function serveOverview(...args: Parameters<typeof overviewHandler>) {
  return serve(overviewHandler(...args));
}
test.skipIf(!chrome)("390 px reading gaps keep open state and keyboard focus through automatic refresh", async () => {
  const fetch = overviewHandler();
  const iso = (at: number) => new Date(at).toISOString();
  const history = [6, 2, 1].map(h => {
    const at = iso(now - h * HOUR_MS);
    return { hour: at, read_at: at, pct: 30, window: "7d", reset_at: null };
  });
  let requests = 0;
  const server = serve((r) => {
    if (new URL(r.url).pathname !== "/api/vendors") return fetch(r);
    const meter = { pct: 31 + requests++, observed_at: iso(now), resets_at: iso(now + HOUR_MS),
      window: "7d", stale: false, history };
    return Response.json({ vendors: { cursor: { name: "Cursor", ...meter }, codex: { name: "Codex", ...meter } } });
  });
  const b = shared;
  const { identifier } = await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    const schedule = window.setInterval.bind(window);
    window.setInterval = (fn, delay, ...args) => {
      if (delay === 60000) window.tickUsageRefresh = fn;
      return schedule(fn, delay, ...args);
    };
  ` });
  const cursor = '#limits [data-lab="cursor"] .chart-gaps';
  const codex = '#limits [data-lab="codex"] .chart-gaps';
  const summary = `document.querySelector('${cursor} summary')`;
  const status = `JSON.stringify({
    open: document.querySelector('${cursor}')?.open,
    otherOpen: document.querySelector('${codex}')?.open,
    focused: document.activeElement === ${summary},
    outside: document.activeElement.id === 'acct-search'
  })`;
  const refresh = async () => {
    await b.evaluate(`window.previousSummary = ${summary}; window.tickUsageRefresh(); true`);
    expect(await until(b, `JSON.stringify({updated: !window.previousSummary.isConnected && !!${summary}})`, m => m.updated))
      .toEqual({ updated: true });
  };
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await b.goto(`http://127.0.0.1:${server.port}/`);
    expect(await until(b, status, m => m.open === false)).toMatchObject({ open: false, otherOpen: false });
    await b.evaluate(`${summary}.focus(); ${summary}.click(); true`);
    expect(JSON.parse(await b.evaluate(status))).toMatchObject({ open: true, focused: true });
    await refresh();
    expect(JSON.parse(await b.evaluate(status))).toMatchObject({ open: true, otherOpen: false, focused: true });
    await b.evaluate("document.querySelector('#acct-search').focus(); true");
    await refresh();
    expect(JSON.parse(await b.evaluate(status))).toMatchObject({ open: true, otherOpen: false, focused: false, outside: true });
    expect(requests).toBe(3);
  } finally {
    await b.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    server.stop();
  }
});
const OVERVIEW = `JSON.stringify({
  inner: innerWidth, scroll: document.documentElement.scrollWidth, title: document.title,
  tabs: [...document.querySelectorAll('#provider-tabs .tab')].map(t => t.innerText.replace(/\\s+/g, ' ').trim()),
  labs: [...document.querySelectorAll('#limits article.lab')].map(a => ({ lab: a.dataset.lab, text: a.innerText, hidden: a.hidden })),
  // Cut D: every provider's limits are tiles inside its card; Claude adds the in-place account switch.
  tiles: Object.fromEntries([...document.querySelectorAll('#limits article.lab')].map(a => [a.dataset.lab,
    [...a.querySelectorAll('.agy-meter .agy-label')].map(e => e.textContent)])),
  chips: [...document.querySelectorAll('#limits [data-lab=claude] .acct-switch .chip')].map(c => [c.textContent, c.getAttribute('aria-pressed')]),
  accuracy: [...document.querySelectorAll('#limits .accuracy')].map(e => e.textContent),
  tableGone: !document.querySelector('#acct-groups, #accounts-list'),
  marks: [...document.querySelectorAll('#provider-tabs .tab')].map(t => { const m = t.querySelector('svg.lab-mark, svg.mark'), cs = m && getComputedStyle(m);
    return m ? [m.getBoundingClientRect().height, cs.backgroundColor, cs.paddingLeft, cs.color] : null; }),
  // What each tab's mark actually paints: every shape's resolved fill, and for a gradient, its stops' resolved colours.
  paint: [...document.querySelectorAll('#provider-tabs .tab svg.lab-mark:not(.all)')].map(m => [...m.querySelectorAll('rect, path')]
    .filter(e => !e.closest('clipPath')).map(e => { const f = getComputedStyle(e).fill, g = f.startsWith('url(') && f.split('#')[1].replace(/[")]/g, '');
      return g ? [...document.getElementById(g).querySelectorAll('stop')].map(st => { const c = getComputedStyle(st);
        return c.stopOpacity === '1' ? c.stopColor : c.stopColor + ' at ' + c.stopOpacity; }).join(' > ') : f; })),
  // Grok Build's own card (key cursor): its mark and every coloured line of its chart and legend, resolved.
  cursor: (c => c && { mark: getComputedStyle(c.querySelector('svg.lab-mark')).color,
    lines: [...new Set([...c.querySelectorAll('svg.chart path[stroke], .legend line')].map(e => getComputedStyle(e).stroke))],
    compact: c.classList.contains('compact') })(document.querySelector('#limits article.lab[data-lab=cursor]')),
  // Cut B: what a person reads on the page (cards, tabs, tables), the limit columns per provider group and where Runway sits.
  mainText: document.querySelector('main').innerText,
  // Where each tile's number sits: tiles that share a row read across at one height.
  valueY: Object.fromEntries([...document.querySelectorAll('#limits article.lab')].map(a => [a.dataset.lab,
    [...a.querySelectorAll('.agy-meter .big')].map(e => Math.round(e.getBoundingClientRect().top))])),
  pageOnly: !document.querySelector('#macs') && !document.querySelector('#spend-rows') && !document.querySelector('#controls'),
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
      await b.goto(`http://127.0.0.1:${server.port}/`);
      const m = await until(b, `document.querySelector('#limits article.lab[data-lab=claude] svg.chart path') && ${font === "wide" ? WIDE_FONT : "true"} ? ${OVERVIEW} : "{}"`, (m) => m.labs?.length > 0);
      expect(m.title).toBe("Tokenlayer");
      if (font === "wide") expect(m.font).toContain("DejaVu Sans"); // the wide face really applied, or this run proves nothing
      expect(m.pageOnly).toBe(true); // agents, spend and routing live on their own pages now
      // Every lab tab carries its mark at the label's size, in its lab colour, with nothing behind it (a clash with the
      // Routing badge's .mark class once drew a padded amber square instead).
      const clear = "rgba(0, 0, 0, 0)";
      expect(m.marks.map((x: any) => x.slice(0, 3))).toEqual([[13, clear, "0px"], ...Array(4).fill([14, clear, "0px"])]);
      // Round 3: BrainBar's marks and colours. Claude, Codex and Grok Build in BrainBar's dark harness colours (Grok Build is
      // silver #E3E4E8, brainlayer#1925: its cube is grey-white); Antigravity in its logo colours (blue base, green, red and
      // yellow lobes fading out). Kiro has no quota tab any more (cut B, 4 Dec).
      const silver = "rgb(227, 228, 232)";
      expect(m.marks.slice(1).map((x: any) => x[3])).toEqual(["rgb(232, 135, 106)", "rgb(124, 141, 255)", silver, "rgb(79, 195, 232)"]);
      expect(m.paint).toEqual([["rgb(232, 135, 106)"], ["rgb(124, 141, 255)"], [silver],
        ["rgb(90, 155, 255) > rgb(49, 134, 255)", "rgb(0, 185, 92) > rgb(0, 185, 92) at 0", "rgb(252, 65, 61) > rgb(252, 65, 61) at 0", "rgb(251, 188, 4) > rgb(251, 188, 4) at 0"]]);
      expect(m.tabs).toEqual(["All 5", "Claude 2", "Codex 1", "Grok Build 1", "Antigravity 1"]);
      expect(m.labs.map((l: any) => l.lab)).toEqual(["claude", "codex", "cursor", "antigravity"]);
      // One visible name: no "Cursor" and no "Kiro" anywhere a person reads on the Usage limits page.
      expect(m.mainText).not.toMatch(/Cursor|Kiro/);
      // Cut D: the account table is gone; each provider's card carries one tile per limit it reports, longest period
      // first: Claude's pooled weekly; Codex its weekly and 5-hour (the 5-hour a genuine 0% used, so 100% left); Grok Build
      // its three monthly pools, named by what T3 Code says each covers; Antigravity's T3 reading its one weekly pool.
      expect(m.tableGone).toBe(true);
      expect(m.tiles).toEqual({ claude: ["Weekly limit, both accounts", "Fable weekly limit, both accounts"], codex: ["Weekly limit", "5-hour limit"],
        cursor: ["Monthly limit, all models", "Monthly limit, Grok, Composer & Auto", "Monthly limit, other models"], antigravity: ["Weekly limit"] });
      for (const id of ["codex", "cursor", "antigravity"]) expect(m.tiles[id].join(" ")).not.toMatch(/Fable/);
      // Tiles that share a row read across at one height (at 390 px they stack one per row).
      if (width >= 760) expect(new Set(m.valueY.cursor.slice(0, 2)).size).toBe(1);
      expect(m.labs[1].text).toContain("100%");
      expect(m.labs[2].text).toContain("46%"); // 54% used of the month overall
      expect(m.labs[2].text).toContain("left");
      // Claude defaults to both accounts together; each account is a pressable chip by its nickname.
      expect(m.chips).toEqual([["Both accounts", "true"], ["a", "false"], ["b", "false"]]);
      // The same silver on Grok Build's card: its mark, and its chart line and legend when it has a chart.
      expect(m.cursor.mark).toBe(silver);
      expect(m.cursor.lines).toEqual(m.cursor.compact ? [] : [silver]);
      const claude = m.labs[0].text;
      expect(claude).toContain("2 accounts");
      expect(claude).toContain("106%"); // 80% and 14% used: 20 + 86 left
      expect(claude).toContain("left of 200%");
      expect(claude).toMatch(/a resets first, \w{3} \d{1,2} \w{3}, \d\d:\d\d · in 4 d/);
      // Pooled Fable through the real handler: each account's own Fable left (20% used on both), out of 100% each.
      expect(claude).toContain("160%\nleft of 200%");
      expect(claude).toMatch(/a\n80% left\nresets \w{3} \d{1,2} \w{3}, \d\d:\d\d · in 4 d[^\n]*\nb\n80% left\nreset time unknown/);
      // The usual week is the default view: its line and what it learned from. No recent-pace stat (#309 B1).
      for (const label of ["Rough estimate", "Next reset", "Based on", "Rough estimate from recent readings"]) expect(claude).toContain(label);
      expect(claude).not.toContain("Recent pace");
      expect(claude).not.toContain("Pool empty");
      // The pooled total has no accuracy of its own; no other meter's error is lent to it.
      expect(claude).toContain("The rough estimate is not scored by the weekly check.");
      expect(m.labs[1].text).toContain("1 account");
      expect(m.labs[1].text).toContain("0%"); // Codex fixture: 100% used
      expect(m.labs.map((l: any) => l.text).join(" ")).not.toMatch(/ship|heartbeat|credential|\bhub\b|lane|partition/i);
      if (process.env.D2_SHOTS) { // each card as rendered, before any tab or hover changes it
        for (const id of ["claude", "codex", "cursor", "antigravity"]) {
          const box = JSON.parse(await b.evaluate(`JSON.stringify(document.querySelector('#limits article.lab[data-lab=${id}]').getBoundingClientRect())`));
          const pic = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
            clip: { x: 0, y: box.y + (await b.evaluate("scrollY")), width, height: box.height, scale: 1 } });
          await Bun.write(join(process.env.D2_SHOTS, `overview-${width}${font === "wide" ? "-wide" : ""}-${id}.png`), Buffer.from(pic.data, "base64"));
        }
      }
      expect(m.inner).toBe(width);
      expect({ scroll: m.scroll, wide: m.wide, spill: m.spill }).toEqual({ scroll: Math.min(m.scroll, width), wide: [], spill: [] });
      // Hover a predicted point (desktop: the phone emulation has no mouse): one line of text saying it is the usual week.
      if (width >= 600) {
      // The pooled Fable tile makes the Claude card taller: bring the chart into the 900 px viewport before hovering it.
      const box = JSON.parse(await b.evaluate(`(() => { const c = document.querySelector('#limits article.lab[data-lab=claude] svg.chart');
        c.scrollIntoView({ block: "center" }); return JSON.stringify(c.getBoundingClientRect()); })()`));
      await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + box.width * 0.8, y: box.y + box.height / 2 });
      const { tip } = await until(b, `JSON.stringify({ tip: document.querySelector('#limits article.lab[data-lab=claude] .tip.on')?.textContent })`, (m) => !!m.tip);
      expect(tip).toMatch(/^\w{3} \d\d:\d\d · \d+(\.\d)?% left · rough estimate$/);
      }
      // orc #8: a lab without history is a compact card with one plain line and no chart.
      expect(m.labs[1].text).toContain("No chart: tokenlayer keeps no Codex history yet, only this reading.");
      expect(await b.evaluate(`document.querySelectorAll('#limits article.lab[data-lab=codex] svg.chart').length`)).toBe(0);
      // The usual week shows no lookback picker; the recent pace (the same 3 h answer, no read) shows it.
      expect(await b.evaluate(`document.querySelector('#burn-group').hidden`)).toBe(true);
      await b.evaluate(`document.querySelector('#forecast-view [data-view=pace]').click()`);
      expect(await b.evaluate(`document.querySelector('#burn-group').hidden`)).toBe(false);
      // R-236 #5: when 6 h fails the cards keep the 3 h data and the picker offers a way back.
      await b.evaluate(`document.querySelector('#burn-window button[data-window="6h"]').click()`);
      const failed = await until(b, `JSON.stringify({ status: document.querySelector('#burn-feedback [role=status]').textContent,
        card: document.querySelector('#limits article.lab[data-lab=claude]').innerText,
        pressed: document.querySelector('#burn-window [aria-pressed=true]').dataset.window })`, (m) => m.status.startsWith("Could not"));
      expect(failed.status).toBe("Could not load 6 h pace.");
      expect(failed.card).toContain("Recent pace, last 3 h");
      expect(failed.card).not.toContain("last 6 h");
      expect(failed.pressed).toBe("6h");
      await b.evaluate(`document.querySelector('#burn-feedback button').click()`);
      expect(await b.evaluate(`document.querySelector('#burn-window [aria-pressed=true]').dataset.window`)).toBe("3h");
      await b.evaluate(`document.querySelector('#forecast-view [data-view=usual]').click()`);
      expect(await b.evaluate(`JSON.stringify([document.querySelector('#burn-group').hidden, location.search])`)).toBe(JSON.stringify([true, ""]));
      // A lab tab shows only that lab's card.
      await b.evaluate(`document.querySelector('.tab[data-lab=cursor]').click()`);
      const shown = JSON.parse(await b.evaluate(`JSON.stringify([...document.querySelectorAll('#limits article.lab')].filter(a => !a.hidden).map(a => a.dataset.lab))`));
      expect(shown).toEqual(["cursor"]);
      if (process.env.D2_SHOTS) {
        const shot = await b.send("Page.captureScreenshot", { format: "png" });
        await Bun.write(join(process.env.D2_SHOTS, `overview-${width}${font === "wide" ? "-wide" : ""}.png`), Buffer.from(shot.data, "base64"));
      }
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);

// V2-NAV: Agents per Mac and Spend by project are their own pages, from the same fixtures. GETs only.
const AGENTS = `JSON.stringify({ inner: innerWidth, scroll: document.documentElement.scrollWidth, path: location.pathname,
  macs: [...document.querySelectorAll('#macs article.mac')].map(a => a.innerText),
  bars: document.querySelectorAll('#macs svg.bars rect.col-bar').length,
  current: document.querySelector('.nav a[aria-current=page]').getAttribute('href'),
  wide: [...document.querySelectorAll('main *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1 && !e.closest('svg')).map(e => e.tagName + '.' + e.className).slice(0, 12) })`;
const SPEND = `JSON.stringify({ inner: innerWidth, scroll: document.documentElement.scrollWidth, rows: document.querySelector('#spend-rows').innerText,
  current: document.querySelector('.nav a[aria-current=page]').getAttribute('href'),
  families: [...document.querySelector('#spend-rows .row').querySelectorAll('.track i')].map(i => i.className),
  legend: document.querySelector('.spend-legend').textContent,
  familyTitle: document.querySelector('#spend-rows .row').title,
  wide: [...document.querySelectorAll('main *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1).map(e => e.tagName + '.' + e.className).slice(0, 12) })`;
const SPEND_APPS = `JSON.stringify({ inner: innerWidth, scroll: document.documentElement.scrollWidth, search: location.search,
  rows: document.querySelector('#spend-rows').innerText, heading: document.querySelector('#spend-sub').textContent,
  pressed: ['#spend-span', '#spend-source', '#spend-by'].map(g => document.querySelector(g + ' button[aria-pressed=true]').textContent),
  disabled: [...document.querySelectorAll('#spend-span button:disabled')].map(x => x.textContent),
  byHidden: document.querySelector('#spend-by').hidden,
  totals: [...document.querySelectorAll('.spend-totals .tot .n')].map(x => x.textContent),
  marks: document.querySelectorAll('.spend-totals .tot svg').length,
  attribution: document.querySelector('#spend-strip .spend-note')?.textContent,
  copy: document.querySelector('#spend-view').innerText,
  cols: document.querySelectorAll('.strip .col').length,
  head: [...document.querySelectorAll('.spend-head.apps span')].map(x => x.textContent),
  first: document.querySelector('#spend-rows .row.apps')?.innerText.replace(/\\s+/g, ' '),
  firstParts: [...(document.querySelector('#spend-rows .row.apps')?.querySelectorAll('.track i') ?? [])].map(i => i.className),
  more: document.querySelector('#spend-more')?.innerText.replace(/\\s+/g, ' '),
  projects: [...document.querySelectorAll('#spend-rows .row.apps:not(.more) .p')].map(x => x.textContent),
  stars: [...document.querySelectorAll('#spend-rows .row.apps')].filter(r => r.querySelector('.star')).map(r => r.querySelector('.p').textContent),
  controls: [...document.querySelectorAll('#spend-view .controls .seg')].map(g => g.id),
  stacks: [...document.querySelectorAll('.strip .col')].map(c => ({ h: Math.round(c.querySelector('.stack').getBoundingClientRect().height),
    title: c.dataset.tip, part: c.classList.contains('so-far') || c.classList.contains('clipped'), sofar: c.classList.contains('so-far'),
    clipped: c.classList.contains('clipped'), fade: getComputedStyle(c.querySelector('.stack i') || c).opacity,
    frame: getComputedStyle(c.querySelector('.stack')).outlineStyle,
    lab: c.querySelector('.col-lab').innerText.replace(/\\s+/g, ' '),
    clear: Math.round(c.querySelector('.col-lab').getBoundingClientRect().top - c.querySelector('.stack').getBoundingClientRect().bottom) })),
  cap: document.querySelector('.strip-cap')?.textContent,
  dashes: [...document.querySelectorAll('.strip .stack i, #spend-rows .track i')].filter(i => /repeating/.test(getComputedStyle(i).backgroundImage) && Math.min(i.getBoundingClientRect().width, i.getBoundingClientRect().height) < 4).length,
  buttons: [...document.querySelectorAll('#spend-view .seg button')].map(x => Math.round(x.getBoundingClientRect().height)),
  notes: [...document.querySelectorAll('#spend-rows .spend-note')].map(x => x.textContent).join(' '),
  wide: [...document.querySelectorAll('main *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1).map(e => e.tagName + '.' + e.className).slice(0, 12) })`;
// Cut B round 2 (cards since cut D): the limits' quiet states. Codex read a minute ago, its 5-hour window past its reset and its weekly current;
// Grok Build has an expired allowance and stale measurements. Expired windows show full, explicitly inferred.
for (const width of [390, 1440])
  test.skipIf(!chrome)(`Usage limits cards: a window past its reset and a reading not current, at ${width} px`, async () => {
    const at = (ms: number) => new Date(now + ms).toISOString(), H = 3600_000;
    const server = serveOverview(true, undefined, () => null, undefined, null, {
      codex: { name: "Codex", pct: 30, window: "7d", kind: "weekly", resets_at: at(3 * 24 * H), observed_at: at(-60_000), stale: false, stale_reason: null,
        windows: [{ id: "primary", kind: "session", window: "5h", pct: 92, resets_at: at(-10 * 60_000) },
          { id: "secondary", kind: "weekly", window: "7d", pct: 30, resets_at: at(3 * 24 * H) }] },
      cursor: { name: "Grok Build", pct: 54, window: "30d", kind: "monthly", resets_at: at(6 * 24 * H), observed_at: at(-3 * H), stale: true,
        stale_reason: "No reading for 3 h (limit 10 min)",
        windows: ["totalPercentUsed", "autoPercentUsed", "apiPercentUsed"].map((id, i) => ({ id, kind: "monthly", window: "30d", pct: [54, 31.5, 0][i], resets_at: at(i === 1 ? -31 * 24 * H : 6 * 24 * H) })) },
    });
    const b = shared;
    const { identifier: clockScript } = await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `Date.now = () => ${now};` });
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/`);
      const m = await until(b, `document.querySelector('#limits article.lab[data-lab=cursor] .agy-meter') ? JSON.stringify(Object.fromEntries(
        ['codex','cursor'].map(id => { const g = document.querySelector('#limits article.lab[data-lab=' + id + ']');
          return [id, { cells: [...g.querySelectorAll('.agy-meter')].map(c => c.innerText.replace(/\\s+/g, ' ').trim()),
            rect: g.getBoundingClientRect().toJSON() }]; }))) : "{}"`, (x) => !!x.cursor);
      if (process.env.D2_SHOTS) for (const id of ["codex", "cursor"]) {
        const r = m[id].rect, y = r.y + (await b.evaluate("scrollY"));
        const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y, width, height: r.height, scale: 1 } });
        await Bun.write(join(process.env.D2_SHOTS, `states-${width}-${id}-card.png`), Buffer.from(shot.data, "base64"));
        if (id === "cursor" && !process.env.U2_BASE) {
          await b.evaluate("document.querySelector('#limits article.lab[data-lab=cursor] details.allowances').open = true; true");
          await until(b, "JSON.stringify({open:document.querySelector('#limits article.lab[data-lab=cursor] details.allowances').open})", x => x.open);
          const rect = JSON.parse(await b.evaluate("JSON.stringify(document.querySelector('#limits article.lab[data-lab=cursor]').getBoundingClientRect())"));
          const opened = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
            clip: { x: 0, y: rect.y + await b.evaluate("scrollY"), width, height: rect.height, scale: 1 } });
          await Bun.write(join(process.env.D2_SHOTS, `states-${width}-${id}-open.png`), Buffer.from(opened.data, "base64"));
        }
      }
      // The expired window refills even when its last measurement is old. Other stale windows stay unavailable.
      expect(m.codex.cells).toEqual([expect.stringMatching(/^Weekly limit 70% left resets/),
        expect.stringMatching(/^5-hour limit 100% left inferred from reset; resets/)]);
      expect(m.cursor.cells).toEqual(["Monthly limit, all models Not current",
        expect.stringMatching(/^Monthly limit, Grok, Composer & Auto 100% left inferred from reset; resets/),
        "Monthly limit, other models Not current"]);
      expect(await b.evaluate("document.documentElement.scrollWidth")).toBeLessThanOrEqual(width);
    } finally {
      await b.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: clockScript });
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);
test.skipIf(!chrome)("Usage limits cards: matched Codex refreshes keep both Mac labels quiet until the M4 is stale", async () => {
  const { ticks, sample } = matchedCodexRefresh(now);
  let snapshot = await sample(ticks[0]!);
  const fetchOverview = overviewHandler();
  const server = serve((request) => {
    if (new URL(request.url).pathname !== "/api/vendors") return fetchOverview(request);
    return Response.json(snapshot, { headers: { "Cache-Control": "no-store" } });
  });
  const b = shared;
  const card = "document.querySelector('#limits article[data-lab=codex]')";
  const status = `(card => {
    if (!card) return "{}";
    const body = card.querySelector(".lab-body"), summary = card.querySelector(".lab-summary");
    return JSON.stringify({ expanded: !body.hidden, collapsed: !summary.hidden,
      summary: summary.textContent, visibleSummary: summary.hidden ? null : summary.innerText,
      note: body.hidden ? null : card.querySelector(".mac-note")?.innerText ?? null });
  })(${card})`;
  const toggle = () => b.evaluate(`${card}.querySelector(".collapse").click(); true`);
  const { identifier } = await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    window.usageClock = ${ticks[0]!.now};
    Date.now = () => window.usageClock;
    const schedule = window.setInterval.bind(window);
    window.setInterval = (fn, delay, ...args) => {
      if (delay === 60000) { window.tickUsageRefresh = fn; return 0; }
      return schedule(fn, delay, ...args);
    };
  ` });
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await b.goto(`http://127.0.0.1:${server.port}/`);
    const labels = [];
    const leftByTick = [80, 79, 78, 77, 76, 74];
    for (const [index, tick] of ticks.entries()) {
      if (index > 0) {
        snapshot = await sample(tick);
        await b.evaluate(`window.usageClock = ${tick.now}; window.tickUsageRefresh(); true`);
      }
      // A different percentage on every tick confirms the new response was rendered before we read either label.
      const left = `${leftByTick[index]}% left`;
      const refreshed = await until(b, status, (m) => m.summary?.startsWith(left));
      expect(refreshed.summary).toStartWith(left);
      expect(refreshed.collapsed).toBe(index > 0);
      if (refreshed.collapsed) await toggle();
      const expanded = JSON.parse(await b.evaluate(status));
      expect(expanded.expanded).toBe(true);
      await toggle();
      const collapsed = JSON.parse(await b.evaluate(status));
      expect(collapsed.collapsed).toBe(true);
      expect(collapsed.visibleSummary).toStartWith(left);
      labels.push({ tick: tick.name, note: expanded.note, summaryLabel: collapsed.visibleSummary.includes("read on the M1") });
    }
    expect(labels).toEqual([
      { tick: "fresh M4 newer", note: null, summaryLabel: false },
      { tick: "fresh M1 newer", note: null, summaryLabel: false },
      { tick: "fresh M4 newer again", note: null, summaryLabel: false },
      { tick: "fresh M1 newer again", note: null, summaryLabel: false },
      { tick: "M4 stale", note: "Read on the M1 while the M4 is not reporting.", summaryLabel: true },
      { tick: "M4 recovered", note: null, summaryLabel: false },
    ]);
  } finally {
    await b.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);

// PR #323: the M4's transfer is 40 min old while the M1's own cache is fresh. The branch shows the M1 reading and says which
// Mac took it: Codex is the same account (confirmed), Grok Build's account is not confirmed, so its line is the M1's own.
// The "before" run (U2_BASE) serves main's browser files with what main served: the stale M4 transfer only.
for (const width of [390, 1440])
  test.skipIf(!chrome)(`Usage limits cards: a stale M4 transfer with a fresh M1 cache names the Mac, at ${width} px`, async () => {
    const at = (ms: number) => new Date(now + ms).toISOString(), H = 3600_000, MIN = 60_000;
    const m4At = now - 40 * MIN, handle = (c: string) => c.repeat(32);
    const remote = () => readVendorSnapshot(async () => ({ mtimeMs: m4At, text: JSON.stringify(envelope({
      codex: { pct: 12, window: "7d", observed_at: new Date(m4At).toISOString(), resets_at: at(3 * 24 * H), stale: false, account_handle: handle("a") },
      cursor: { pct: 54, window: "30d", observed_at: new Date(m4At).toISOString(), resets_at: at(6 * 24 * H), stale: false, account_handle: handle("c") },
    }, m4At)) }), now);
    const local = async () => ({
      codex: { pct: 30, window: "7d", observed_at: at(-MIN), resets_at: at(3 * 24 * H), stale: false, account_handle: handle("b"), source: "t3-cache:codex", windows: [] },
      cursor: { pct: 61, window: "30d", observed_at: at(-MIN), resets_at: at(6 * 24 * H), stale: false, account_handle: handle("d"), source: "t3-cache:cursor", windows: [] },
    });
    let shown: any = await remote();
    if (!process.env.U2_BASE) await vendorCollector({ queryJSON: async () => [] as any, insert: async () => {} }, remote, () => now, async () => null,
      { local: local as any, match: async (id) => id === "codex" ? true : null, publish: s => { shown = s; } })();
    const rows = Object.fromEntries(["codex", "cursor"].map(id => [id, { ...shown.vendors[id], windows: undefined }]));
    const server = serveOverview(true, undefined, () => null, undefined, null, rows);
    const b = shared;
    const { identifier: clockScript } = await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `Date.now = () => ${now};` });
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/`);
      const m = await until(b, `document.querySelector('#limits article.lab[data-lab=cursor] .lab-body') ? JSON.stringify(Object.fromEntries(
        ['codex','cursor'].map(id => { const g = document.querySelector('#limits article.lab[data-lab=' + id + ']');
          const note = g.querySelector('.mac-note');
          return [id, { note: note ? note.textContent : null, first: g.querySelector('.lab-body').firstElementChild.className,
            rect: g.getBoundingClientRect().toJSON() }]; }))) : "{}"`, (x) => !!x.cursor);
      if (process.env.D2_SHOTS) for (const id of ["codex", "cursor"]) {
        const r = m[id].rect, y = r.y + (await b.evaluate("scrollY"));
        const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y, width, height: r.height, scale: 1 } });
        await Bun.write(join(process.env.D2_SHOTS, `mac-${width}-${id}-card.png`), Buffer.from(shot.data, "base64"));
      }
      expect(await b.evaluate("document.documentElement.scrollWidth")).toBeLessThanOrEqual(width);
      if (process.env.U2_BASE) return;
      expect(m.codex).toMatchObject({ note: macNote(false), first: "lab-note mac-note" });
      expect(m.cursor).toMatchObject({ note: macNote(true), first: "lab-note mac-note" });
    } finally {
      await b.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: clockScript });
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);
// Grok Build's allowances (owner shape): T3 Code sent the plan total and Grok, Composer & Auto with the same exact reading,
// cycle and reset, and no third-party allowance. The card shows one weekly figure; the breakdown, opened, names every
// allowance with its own figure and reset and says the third-party one was not reported. D2_SHOTS captures the card
// closed and open before any assertion, so a base checkout's card is captured too.
for (const width of [390, 1440])
  test.skipIf(!chrome)(`Usage limits cards: Grok Build shows one figure for a plan total that repeats its sole allowance, at ${width} px`, async () => {
    const at = (ms: number) => new Date(now + ms).toISOString(), H = 3600_000, pct = 59.60996749729144;
    const server = serveOverview(true, undefined, () => null, undefined, null, {
      cursor: { name: "Grok Build", pct, window: "7d", kind: "monthly", resets_at: at(3 * 24 * H), observed_at: at(-60_000), stale: false, stale_reason: null,
        windows: ["totalPercentUsed", "autoPercentUsed"].map(id => ({ id, kind: "monthly", window: "7d", pct, resets_at: at(3 * 24 * H) })) },
    });
    const b = shared;
    const read = `(g => g && JSON.stringify({ cells: [...g.querySelectorAll('.agy-meter')].map(c => c.innerText.replace(/\\s+/g, ' ').trim()),
      summary: g.querySelector('.allowances summary')?.innerText.trim() ?? null, open: g.querySelector('.allowances')?.open ?? null,
      rows: [...g.querySelectorAll('.allowance')].map(r => [r.querySelector('dt').innerText.trim(), r.querySelector('dd').innerText.replace(/\\s+/g, ' ').trim()]),
      note: g.querySelector('.allowances-note')?.innerText.trim() ?? null, rect: g.getBoundingClientRect().toJSON(),
      wide: [...g.querySelectorAll('*')].filter(e => e.getBoundingClientRect().right > innerWidth + 1).length }))(document.querySelector('#limits article.lab[data-lab=cursor]'))`;
    const shoot = async (name: string, r: any) => {
      if (!process.env.D2_SHOTS) return;
      const y = r.y + (await b.evaluate("scrollY"));
      const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y, width, height: r.height, scale: 1 } });
      await Bun.write(join(process.env.D2_SHOTS, `grok-${name}-${width}.png`), Buffer.from(shot.data, "base64"));
    };
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/`);
      const closed = await until(b, read, (x) => !!x?.cells?.length);
      await shoot("closed", closed.rect);
      await b.evaluate(`document.querySelector('#limits article.lab[data-lab=cursor] .allowances summary')?.click()`);
      const open = await until(b, read, (x) => x?.open === true || x?.summary === null);
      await shoot("open", open.rect);
      expect(closed.cells).toEqual([expect.stringMatching(/^Weekly limit, Grok, Composer & Auto 40% left resets \w{3} \d{1,2} \w{3}, \d\d:\d\d · in [23] d/)]);
      expect(closed.summary).toBe("Allowances (2 of 3 reported)");
      expect(closed.open).toBe(false);
      expect(open.note).toBe("The plan total reads the same as Grok, Composer & Auto, so the meter shows it once.");
      expect(open.rows.map(([n, v]: string[]) => [n, v.replace(/resets .*?, 7-day cycle/, "resets <t>, 7-day cycle")])).toEqual([
        ["All models (plan total)", "40.39% left resets <t>, 7-day cycle"], ["Grok, Composer & Auto", "40.39% left resets <t>, 7-day cycle"],
        ["Other models", "Not reported Grok Build sent no reading for it"]]);
      expect(open.wide).toBe(0);
      expect(await b.evaluate("document.documentElement.scrollWidth")).toBeLessThanOrEqual(width);
      // Keyboard: the summary takes focus and keeps its stable focus key across the minute's re-render.
      await b.evaluate(`document.querySelector('#limits article.lab[data-lab=cursor] .allowances summary').focus()`);
      expect(await b.evaluate(`document.activeElement.dataset.focus`)).toBe("allowances:cursor");
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);
// The Claude overview's as_of is the fixture clock `now`; the page draws vendors at its own later wall time. A Codex 5-hour
// window that resets 1 ms after as_of has reset by the time the page draws: card and table cells agree on that, and the
// weekly 92% stays current, so a stale summary cannot hide the cell's mistake.
for (const width of [390, 1440])
  test.skipIf(!chrome)(`Usage limits cards: vendor tiles use the page's display time, not Claude's as_of, at ${width} px`, async () => {
    const at = (ms: number) => new Date(now + ms).toISOString(), H = 3600_000;
    const server = serveOverview(true, undefined, () => null, undefined, null, {
      codex: { name: "Codex", pct: 92, window: "7d", kind: "weekly", resets_at: at(3 * 24 * H), observed_at: at(-1000), stale: false, stale_reason: null,
        windows: [{ id: "primary", kind: "session", window: "5h", pct: 15, resets_at: at(1) },
          { id: "secondary", kind: "weekly", window: "7d", pct: 92, resets_at: at(3 * 24 * H) }] },
    });
    const b = shared;
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/`);
      const m = await until(b, `document.querySelector('#limits article.lab[data-lab=codex] .agy-meter') ? JSON.stringify({
        cells: [...document.querySelectorAll('#limits article.lab[data-lab=codex] .agy-meter')].map(c => c.innerText.replace(/\\s+/g, ' ').trim()) }) : "{}"`, (x) => !!x.cells);
      expect(m.cells).toEqual([expect.stringMatching(/^Weekly limit 8% left resets \w{3} \d{1,2} \w{3}, \d\d:\d\d · in [23] d/),
        expect.stringMatching(/^5-hour limit 100% left inferred from reset; resets/)]);
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);
// Cut D: Claude's account switch, from the keyboard. The chips sit in the tab order, Enter selects in place, focus stays
// on the chosen chip through the re-render and through an automatic refresh, and each account shows its own measured
// error (never the pool's, never the other account's).
const keyPress = async (b: any, key: string, code: number, shift = false) => {
  const modifiers = shift ? 8 : 0;
  await b.send("Input.dispatchKeyEvent", { type: "keyDown", key: key === "Space" ? " " : key, code: key, windowsVirtualKeyCode: code, modifiers, ...(key === "Enter" ? { text: "\r" } : {}) });
  await b.send("Input.dispatchKeyEvent", { type: "keyUp", key: key === "Space" ? " " : key, code: key, windowsVirtualKeyCode: code, modifiers });
};
const CLAUDE = "document.querySelector('#limits article.lab[data-lab=claude]')";
// D2_REC=<dir>: numbered viewport frames of the loader and the keyboard switch, stitched into the PR's recording.
let frameNo = 0;
const recordFrame = async (b: any, name: string) => {
  if (!process.env.D2_REC) return;
  const shot = await b.send("Page.captureScreenshot", { format: "png" });
  await Bun.write(join(process.env.D2_REC, `${String(++frameNo).padStart(3, "0")}-${name}.png`), Buffer.from(shot.data, "base64"));
};
const CLAUDE_VIEW = `JSON.stringify({ pressed: [...${CLAUDE}.querySelectorAll('.acct-switch .chip')].map(c => c.getAttribute('aria-pressed')),
  focus: document.activeElement?.dataset?.focus ?? document.activeElement?.tagName, text: ${CLAUDE}.innerText,
  tiles: [...${CLAUDE}.querySelectorAll('.agy-meter .agy-label')].map(e => e.textContent),
  accuracy: ${CLAUDE}.querySelector('.acct-view > .accuracy')?.innerText ?? null,
  predicted: ${CLAUDE}.querySelectorAll('svg.chart path[stroke-dasharray]').length,
  announce: document.querySelector('#cards-announce').textContent,
  scroll: document.documentElement.scrollWidth, width: innerWidth })`;
for (const width of [390, 1440])
  test.skipIf(!chrome)(`Claude's account switch works from the keyboard and keeps focus through a refresh, at ${width} px`, async () => {
    const server = serveOverview();
    const b = shared;
    const { identifier } = await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `
      const schedule = window.setInterval.bind(window);
      window.setInterval = (fn, delay, ...args) => { if (delay === 60000) window.tickUsageRefresh = fn; return schedule(fn, delay, ...args); };` });
    const A = labelHash("a"), B = labelHash("b");
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/`);
      const pool = await until(b, `${CLAUDE}?.querySelector('.acct-switch') && ${CLAUDE}.querySelector('svg.chart path') ? ${CLAUDE_VIEW} : "{}"`, (m) => !!m.pressed);
      // Both accounts together by default, with the shared rough pool line.
      expect(pool.pressed).toEqual(["true", "false", "false"]);
      expect(pool.predicted).toBeGreaterThan(0);
      expect(pool.accuracy).toBeNull();
      await b.evaluate(`${CLAUDE}.querySelector('.chip[data-acct=pool]').focus(); true`);
      if (width === 1440) await recordFrame(b, "switch-both-accounts");
      await keyPress(b, "Tab", 9);
      if (width === 1440) await recordFrame(b, "switch-tab-to-a");
      expect(JSON.parse(await b.evaluate(CLAUDE_VIEW)).focus).toBe(`acct:${A}`);
      await b.evaluate(`window.samePage = true; true`);
      await keyPress(b, "Enter", 13);
      const a = await until(b, CLAUDE_VIEW, (m) => m.pressed?.[1] === "true");
      // In place: no navigation, and focus still on the chosen chip after the card re-renders.
      expect(await b.evaluate(`window.samePage === true && location.search === ''`)).toBe(true);
      expect(a.pressed).toEqual(["false", "true", "false"]);
      expect(a.focus).toBe(`acct:${A}`);
      if (width === 1440) await recordFrame(b, "switch-enter-a");
      expect(a.tiles).toEqual(["Weekly limit", "Fable weekly limit", "5-hour limit"]);
      expect(a.text).toContain("Not reported by the hub");
      expect(a.predicted).toBeGreaterThan(0);
      // a's own dated record: three horizons, the thin one labelled as thin.
      // One row per horizon (#295 visual review: a sentence joined by dots was hard to compare on a phone).
      expect(a.accuracy).toMatch(/^Checked \w{3} \d{1,2} \w{3}\.\n+6 h ahead: off by 1\.8 pts on average \(120 checks\)\n24 h ahead: off by 4\.1 pts on average \(thin sample: 12 checks, 3 full cycles\)\nat the reset: off by 6\.3 pts on average \(40 checks\)$/);
      // Fable has its own line or says why not; never the weekly numbers.
      expect(a.text).toContain("Usual week, Fable weekly limit");
      if (process.env.D2_SHOTS) {
        const r = JSON.parse(await b.evaluate(`JSON.stringify(${CLAUDE}.getBoundingClientRect())`));
        const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
          clip: { x: 0, y: r.y + (await b.evaluate("scrollY")), width, height: r.height, scale: 1 } });
        await Bun.write(join(process.env.D2_SHOTS, `claude-account-${width}.png`), Buffer.from(shot.data, "base64"));
      }
      // An automatic refresh rebuilds the cards: the choice and the focus survive it.
      await b.evaluate(`window.oldChip = document.activeElement; window.tickUsageRefresh(); true`);
      const refreshed = await until(b, `!window.oldChip.isConnected ? ${CLAUDE_VIEW} : "{}"`, (m) => !!m.pressed);
      expect(refreshed.pressed).toEqual(["false", "true", "false"]);
      expect(refreshed.focus).toBe(`acct:${A}`);
      // b was not in the last weekly check: it says so, and a's numbers are not lent to it.
      await keyPress(b, "Tab", 9);
      await keyPress(b, "Enter", 13);
      const bView = await until(b, CLAUDE_VIEW, (m) => m.pressed?.[2] === "true");
      if (width === 1440) await recordFrame(b, "switch-tab-enter-b");
      expect(bView.focus).toBe(`acct:${B}`);
      expect(bView.accuracy).toBe("Accuracy not measured yet: this meter was not in the last weekly check.");
      expect(bView.text).not.toContain("1.8 pts");
      // Back to both, from the keyboard.
      await keyPress(b, "Tab", 9, true);
      await keyPress(b, "Tab", 9, true);
      await keyPress(b, "Enter", 13);
      const back = await until(b, CLAUDE_VIEW, (m) => m.pressed?.[0] === "true");
      if (width === 1440) await recordFrame(b, "switch-back-to-both");
      expect(back.focus).toBe("acct:pool");
      expect(back.scroll).toBeLessThanOrEqual(back.width);
    } finally {
      await b.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);
// U2 pooled Fable: Both accounts shows the current Fable left, one segment and one row per account in the account's own
// units (each account's own allowance is 100%). Only fresh or held readings count. A stale reading is dated, a disabled
// account is not available, an unread one is unknown: each keeps its row and reason, as a hatched segment, out of the
// total. A used-up account is a genuine 0%. Each row keeps its own reset beside its held/stale evidence, and a reset is
// named first only when every account's reset is known. The individual view never denies an unread Fable limit.
const FABLE_POOL = `JSON.stringify({ text: ${CLAUDE}.querySelector('.fable-pool')?.innerText ?? null,
  segs: [...${CLAUDE}.querySelectorAll('.fable-pool .fable-seg')].map(e => e.querySelector('i') ? e.querySelector('i').style.width : [...e.classList].at(-1)),
  aria: ${CLAUDE}.querySelector('.fable-split')?.getAttribute('aria-label') ?? null,
  scroll: document.documentElement.scrollWidth, width: innerWidth })`;
const UNITS = "Each account's own Fable allowance counts as 100%, whatever its size.";
const ago = (h: number) => new Date(now - h * 3600_000).toISOString();
const FABLE_SCENES: Record<string, (body: any) => void> = {
  both: () => {},
  partial: (body) => { body.accounts[1].fable = { ...body.accounts[1].fable, state: "none", pct: null, words: "No reading yet", reset_at: ago(-26) }; },
  unread: (body) => {
    for (const [i, account] of body.accounts.entries()) {
      account.fable = { ...account.fable, state: "none", pct: null, words: "No reading yet", reset_at: ago(i === 0 ? -19 : -26) };
    }
  },
  "zero-reset": (body) => {
    body.accounts[0].fable = { ...body.accounts[0].fable, pct: 100, status: "rejected" };
    body.accounts[1].fable = { ...body.accounts[1].fable, state: "none", pct: null, reset_at: ago(2) };
  },
  // B1 + B2: a stale reading beside a held one with its own reset.
  "stale-held": (body) => {
    body.accounts[0].fable = { ...body.accounts[0].fable, state: "stale", observed_at: ago(2), age_s: 7200, words: "Last read 2 h ago. It may be out of date" };
    body.accounts[1].fable = { ...body.accounts[1].fable, state: "held", pct: 30, observed_at: ago(1.5), age_s: 5400, reset_at: ago(-50),
      words: "Unchanged since 00:30: no Fable request has gone through tokenlayer to this account since then" };
  },
  // B3: a disabled account with a fresh reading.
  disabled: (body) => { body.accounts[1].status = "disabled"; },
};
for (const scene of Object.keys(FABLE_SCENES)) for (const width of [1440, 390])
  test.skipIf(!chrome)(`Both accounts shows the pooled Fable left (${scene}) at ${width} px`, async () => {
    const server = serveOverview(false, undefined, () => null, undefined, null, {}, { inject: FABLE_SCENES[scene] });
    const b = shared;
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/`);
      const m = await until(b, `${CLAUDE}?.querySelector('.acct-switch') && ${CLAUDE}.querySelector('svg.chart path') ? ${FABLE_POOL} : "{}"`, (x) => "text" in x);
      if (process.env.D2_SHOTS) {
        const r = JSON.parse(await b.evaluate(`JSON.stringify(${CLAUDE}.getBoundingClientRect())`));
        const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
          clip: { x: 0, y: r.y + (await b.evaluate("scrollY")), width, height: r.height, scale: 1 } });
        await Bun.write(join(process.env.D2_SHOTS, `fable-pool-${scene}-${width}.png`), Buffer.from(shot.data, "base64"));
      }
      expect(m.scroll).toBeLessThanOrEqual(m.width);
      expect(m.text.endsWith("\n" + UNITS)).toBe(true);
      const text = m.text.slice(0, -UNITS.length).trimEnd();
      if (scene === "both") {
        // b's reset is unknown, so a's is only the earliest known, never "a resets first".
        expect(text).toMatch(/^Fable weekly limit, both accounts\n160%\nleft of 200%\n+Earliest known reset: a, [^\n]+\n+a\n80% left\nresets [^\n]+\nb\n80% left\nreset time unknown$/);
        expect(m.segs).toEqual(["80%", "80%"]);
        // The same account, chosen on its own: its own Fable tile shows the same 80% left it contributes.
        await b.evaluate(`${CLAUDE}.querySelector('.chip[data-name="a"]').click(); true`);
        const a = await until(b, `JSON.stringify({ tiles: [...${CLAUDE}.querySelectorAll('.agy-meter')].map(e => e.innerText) })`, (x) => x.tiles?.[0]?.startsWith("Weekly limit\n"));
        expect(a.tiles[1]).toMatch(/^Fable weekly limit\n80%\nleft/);
        await b.evaluate(`${CLAUDE}.querySelector('.chip[data-acct=pool]').click(); true`);
        expect((await until(b, FABLE_POOL, (x) => !!x.text)).segs).toEqual(["80%", "80%"]);
      } else if (scene === "partial") {
        // Only what is current, and what is missing: never b as 0%, never a total out of 200%.
        expect(text).toMatch(/^Fable weekly limit, both accounts\n80%\nleft of 100% current\n+Current on 1 of 2 accounts\n+a\n80% left\nresets [^\n]+\nb\nNot read\nNo Fable reading yet, so not in the total\nresets [^\n]+ · in 26 h$/);
        expect(m.segs).toEqual(["80%", "unknown"]);
        expect(m.aria).toBe("Fable weekly limit, both accounts by account: a 80% left, b not read");
        // b on its own: unread, not denied. No "Not on this account", no forecast "Off".
        await b.evaluate(`${CLAUDE}.querySelector('.chip[data-name="b"]').click(); true`);
        const own = await until(b, `JSON.stringify({ text: ${CLAUDE}.innerText, tiles: [...${CLAUDE}.querySelectorAll('.agy-meter')].map(e => e.innerText) })`, (x) => x.tiles?.[0]?.startsWith("Weekly limit\n"));
        expect(own.tiles[1]).toMatch(/^Fable weekly limit\nNo reading\n+nothing read yet$/);
        expect(own.text).not.toContain("Not on this account");
        expect(own.text).toContain("Usual week, Fable weekly limit\nNo prediction No Fable reading on this account yet");
      } else if (scene === "unread") {
        expect(text).toMatch(/^Fable weekly limit, both accounts\nNo reading\n+nothing read on either account\n+a\nNot read\nNo Fable reading yet, so not in the total\nresets [^\n]+ · in 19 h\nb\nNot read\nNo Fable reading yet, so not in the total\nresets [^\n]+ · in 26 h$/);
        expect(m.segs).toEqual(["unknown", "unknown"]);
      } else if (scene === "zero-reset") {
        expect(text).toMatch(/^Fable weekly limit, both accounts\n0%\nleft of 100% current\n+Current on 1 of 2 accounts\n+a\n0% left\nresets [^\n]+\nb\nNot read\nNo Fable reading yet, so not in the total$/);
        expect(m.segs).toEqual(["0%", "unknown"]);
      } else if (scene === "stale-held") {
        // The stale reading is dated and out of the total; the held one counts, with its reset AND its held evidence.
        expect(text).toMatch(/^Fable weekly limit, both accounts\n70%\nleft of 100% current\n+Current on 1 of 2 accounts\n+a\nNot current\nLast read 2 h ago: 80% left then\. It may be out of date, so it is not in the total\nresets [^\n]+ · in 4 d[^\n]*\nb\n70% left\nresets [^\n]+ · in 2 d 2 h\nUnchanged since 00:30: no Fable request has gone through tokenlayer to this account since then$/);
        expect(m.segs).toEqual(["dated", "70%"]);
      } else {
        expect(text).toMatch(/^Fable weekly limit, both accounts\n80%\nleft of 100% current\n+Current on 1 of 2 accounts\n+a\n80% left\nresets [^\n]+\nb\nDisabled\nAccount disabled, so not in the total; last reading 80% left, read [^\n]+ ago$/);
        expect(m.segs).toEqual(["80%", "disabled"]);
        expect(m.aria).toBe("Fable weekly limit, both accounts by account: a 80% left, b disabled");
      }
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);
// Cut D: an account with no history has no line of its own, and the pooled total abstains with it: no flat line.
test.skipIf(!chrome)("an account without two earlier weeks draws no usual-week line, and the pooled total says why", async () => {
  const server = serveOverview(false, undefined, () => null, undefined, null, {}, { noSeasonal: true });
  const b = shared;
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.goto(`http://127.0.0.1:${server.port}/`);
    const pool = await until(b, `${CLAUDE}?.querySelector('svg.chart path') ? ${CLAUDE_VIEW} : "{}"`, (m) => !!m.pressed);
    // U2: no usual week for b, so the pool draws the accounts' rough lines added up: dotted, named rough, unscored.
    expect(pool.predicted).toBe(1);
    expect(await b.evaluate(`[...${CLAUDE}.querySelectorAll('svg.chart path[stroke-dasharray]')].map(p => p.getAttribute('stroke-dasharray')).join()`)).toBe("0.5 4.5");
    expect(pool.text).toContain("Rough estimate, weekly limit, both accounts");
    expect(pool.text).toContain("Rough estimate from recent readings");
    expect(pool.text).not.toContain("Predicted from the usual week");
    expect(pool.text).not.toContain("Usual week, weekly limit");
    expect(pool.text).toMatch(/No usual-week line: b: needs two earlier weeks of readings; has [\d.]+ days; 0 usable earlier weeks at this hour; missing readings for one or both hours\. The rough estimate is not scored by the weekly check\./);
    await b.evaluate(`${CLAUDE}.querySelectorAll('.acct-switch .chip')[2].click(); true`);
    const bView = await until(b, CLAUDE_VIEW, (m) => m.pressed?.[2] === "true");
    expect(bView.predicted).toBe(1);
    expect(bView.text).toContain("Rough estimate, weekly limit");
    expect(bView.text).toMatch(/No usual-week line: needs two earlier weeks of readings; has [\d.]+ days; 0 usable earlier weeks/);
    expect(bView.accuracy).toBeNull(); // a rough line has no measured error
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);
// U2_SHOTS=<dir>: the PR's captures of Claude's card, synthetic nicknames a and b only. Two cases: b has five days
// (pool and b draw the rough line), and both accounts stale with no proof of idleness (neither line; reason and next).
// Skipped unless asked for.
test.skipIf(!chrome || !process.env.U2_SHOTS)("U2 captures: rough fallback and the plain no-line state at 1440 and 390 px", async () => {
  const staleAll = (body: any) => { for (const a of body.forecast.accounts) for (const m of ["weekly", "fable"]) a[m] = { method: "hour-of-week", points: null,
    cause: "stale", reason: "no reading in the last 10 minutes", last_at: new Date(now - 2 * 3600_000).toISOString(), history_days: 29.6, hour_weeks: 4,
    next: "a reading newer than 10 minutes", measured: a[m].measured, rough: { method: "recent-pace", points: null, cause: "stale", reason: "x" } }; };
  const cases: [string, Parameters<typeof overviewHandler>[6]][] = [["rough", { noSeasonal: true }], ["none", { inject: staleAll }]];
  for (const [name, opts] of cases) {
    const server = serveOverview(false, undefined, () => null, undefined, null, {}, opts);
    const b = shared;
    try {
      for (const width of [1440, 390]) {
        await b.send("Emulation.setDeviceMetricsOverride", { width, height: 1000, deviceScaleFactor: 1, mobile: width < 600 });
        await b.goto(`http://127.0.0.1:${server.port}/`);
        await until(b, `${CLAUDE}?.querySelector('svg.chart path') ? ${CLAUDE_VIEW} : "{}"`, (m) => !!m.pressed);
        const snap = async (file: string) => {
          await Bun.sleep(300);
          const r = JSON.parse(await b.evaluate(`JSON.stringify((() => { const r = ${CLAUDE}.getBoundingClientRect(); return { x: r.x, y: r.y + scrollY, w: r.width, h: r.height }; })())`));
          const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: r.x, y: r.y, width: r.w, height: r.h, scale: 1 } });
          await Bun.write(join(process.env.U2_SHOTS!, `${file}-${width}.png`), Buffer.from(shot.data, "base64"));
        };
        await snap(`${name}-pool`);
        if (name === "rough") {
          await b.evaluate(`${CLAUDE}.querySelectorAll('.acct-switch .chip')[2].click(); true`);
          await until(b, CLAUDE_VIEW, (m) => m.pressed?.[2] === "true");
          await snap("rough-account-b");
        }
      }
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }
}, 60_000);
// #300 review repair, real Chrome at both widths: the pool's rough basis per account (F3), Fable's own rough line, a
// compact Antigravity pool still saying its weekly forecast state (F4), Codex's rough line, and a Grok Build monthly
// rough line longer than the chart cut at the chart's edge (F2). U2_SHOTS=<dir> also captures each card.
test.skipIf(!chrome)("U2 repair: pool basis, Fable, compact Antigravity, Codex and a clipped monthly line at 1440 and 390 px", async () => {
  const H = 3600_000, iso = (t: number) => new Date(t).toISOString();
  const roughLine = (v0: number, rate: number, hours: number, why: string, span: number, readings: number) => ({ method: "recent-pace", origin: now,
    points: [{ t: now, v: v0 }, { t: now + hours * H, v: Math.min(100, v0 + rate * hours) }], stop: { at: now + hours * H, why },
    rate_per_hour: rate, lookback_hours: 24, span_hours: span, readings, anchor: "fresh" });
  const abstain = (o: object = {}) => ({ method: "hour-of-week", points: null, cause: "short-history", reason: "needs two earlier weeks of readings; has 4.9 days",
    last_at: iso(now - 5 * 60_000), history_days: 4.9, hour_weeks: 0, next: "9.1 more days of readings", measured: { scored_at: null, reason: "this meter was not in the last weekly check" }, ...o });
  const inject = (body: any) => {
    const [a, b] = body.forecast.accounts;
    a.weekly = abstain({ rough: roughLine(80, 0.2, 99, "reset", 23, 70) });
    a.fable = abstain({ rough: roughLine(20, 0.1, 99, "reset", 20, 60) });
    b.weekly = abstain({ rough: roughLine(14, 0.8, 129, "reset", 1.1, 4) });
  };
  const agy = { read_at: iso(now - 60_000), attempted_at: iso(now - 60_000), last_error: null, pools: [{ id: "gemini", label: "Gemini models", models: [],
    weekly: { left_pct: 70, refreshes_at: iso(now + 100 * H) }, five_hour: { left_pct: 50, refreshes_at: iso(now + 3 * H) } }],
    history: { gemini: { weekly: [{ hour: iso(now - 60_000), read_at: iso(now - 60_000), pct: 30, window: "7d", reset_at: iso(now + 100 * H) }], five_hour: [] } },
    forecast: { gemini: { weekly: abstain({ cause: "stale", reason: "no reading in the last 30 minutes", next: "a reading newer than 30 minutes", history_days: 21, hour_weeks: 2,
      rough: { method: "recent-pace", points: null, cause: "stale", reason: "its current level is unknown: the last reading is old and use since then is not ruled out" } }),
      five_hour: abstain({ rough: roughLine(50, 5, 3, "reset", 2, 8) }) } } };
  const monthlyReset = now + 25 * 24 * H;
  const vendors = { codex: { forecasts: { "7d": abstain({ rough: roughLine(36, 1.5, 42.7, "full", 22, 130) }) } },
    cursor: { window: "monthly", resets_at: iso(monthlyReset), windows: [{ pct: 36, window: "monthly", resets_at: iso(monthlyReset) }],
      history: Array.from({ length: 48 }, (_, i) => ({ hour: iso(now - (48 - i) * H), read_at: iso(now - (48 - i) * H), pct: 26 + i * 0.2, window: "monthly", reset_at: iso(monthlyReset) })),
      forecasts: { monthly: abstain({ rough: roughLine(36, 0.2, 240, "horizon", 23, 140) }) } } };
  const server = serveOverview(true, undefined, () => null, undefined, agy, vendors, { inject });
  const b = shared;
  const card = (id: string) => `document.querySelector('#limits article.lab[data-lab=${id}]')`;
  try {
    for (const width of [1440, 390]) {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 1000, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/`);
      await until(b, `JSON.stringify({ ok: !!(${card("claude")}?.querySelector('svg.chart path') && ${card("cursor")}?.querySelector('svg.chart path') && ${card("antigravity")}?.querySelector('.meter-forecasts')) })`, (m) => m.ok);
      const v = JSON.parse(await b.evaluate(`JSON.stringify({ scroll: document.documentElement.scrollWidth, inner: innerWidth, ...Object.fromEntries(["claude","antigravity","codex","cursor"].map(id => {
        const c = document.querySelector('#limits article.lab[data-lab=' + id + ']');
        return [id, { text: c.innerText, dots: [...c.querySelectorAll('svg.chart path[stroke-dasharray="0.5 4.5"]')].map(p => p.getAttribute('d')) }];
      })) })`));
      // U2_SHOTS=<dir>: each card, before the assertions, so the "before" run (U2_BASE) records the defects it then fails on.
      const snapCard = async (id: string, file: string) => {
        if (!process.env.U2_SHOTS) return;
        await Bun.sleep(300);
        const r = JSON.parse(await b.evaluate(`JSON.stringify((() => { const r = document.querySelector('#limits article.lab[data-lab=${id}]').getBoundingClientRect(); return { x: r.x, y: r.y + scrollY, w: r.width, h: r.height }; })())`));
        const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: r.x, y: r.y, width: r.w, height: r.h, scale: 1 } });
        await Bun.write(join(process.env.U2_SHOTS, `repair-${file}-${width}.png`), Buffer.from(shot.data, "base64"));
      };
      for (const id of ["claude", "antigravity", "codex", "cursor"]) await snapCard(id, id === "claude" ? "claude-pool" : id);
      if (process.env.U2_SHOTS) {
        await b.evaluate(`${card("claude")}.querySelectorAll('.acct-switch .chip')[1].click(); true`);
        await until(b, CLAUDE_VIEW, (m) => m.pressed?.[1] === "true");
        await snapCard("claude", "claude-account-a");
        await b.evaluate(`${card("claude")}.querySelectorAll('.acct-switch .chip')[0].click(); true`);
        await until(b, CLAUDE_VIEW, (m) => m.pressed?.[0] === "true");
      }
      // A "before" capture run serves older browser files: it records them and asserts nothing.
      if (process.env.U2_BASE) continue;
      expect(v.scroll).toBeLessThanOrEqual(v.inner);
      // The pool labels its own-pace assumptions. Individual fallback limits keep their own pace and coverage.
      expect(v.claude.text).toContain("Rough estimate, weekly limit, both accounts");
      expect(v.claude.text).toContain("Estimated separately for each account");
      expect(v.claude.text).toContain("Up to 24 h of readings");
      // F4: the compact pool still says its weekly state, why there is no line, and what it needs; the five-hour has its own.
      expect(v.antigravity.text).toContain("Usual week, weekly limit");
      expect(v.antigravity.text).toContain("No reading in the last 30 minutes");
      expect(v.antigravity.text).toContain("No rough estimate either: its current level is unknown");
      expect(v.antigravity.text).toContain("The usual week returns with a reading newer than 30 minutes.");
      expect(v.antigravity.text).toContain("Rough estimate, five-hour limit");
      // Codex: its own rough line, named rough.
      expect(v.codex.text).toContain("Rough estimate, weekly limit");
      expect(v.codex.dots.length).toBe(1);
      // F2: the monthly line runs 240 h, past the chart's last date: drawn to the edge, stats from the full line.
      expect(v.cursor.dots.length).toBe(1);
      expect((v.cursor.dots[0].match(/[ML]/g) || []).length).toBe(2);
      expect(v.cursor.text).toContain("Rough estimate");
      expect(v.cursor.text).toMatch(/16% left by \w{3} \d\d:\d\d/);
      // Fable: account a's own rough Fable summary, not the weekly one.
      await b.evaluate(`${card("claude")}.querySelectorAll('.acct-switch .chip')[1].click(); true`);
      const a = await until(b, CLAUDE_VIEW, (m) => m.pressed?.[1] === "true");
      expect(a.text).toContain("Rough estimate, Fable weekly limit");
      expect(a.text).toMatch(/Based on 0.1%\/h over 20 h, 60 readings/);
    }
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 60_000);
// #300 review round 2, B2: a failed forecast-history read is said as such on both compact Antigravity pools (weekly and
// five-hour) and on Codex and Grok Build, with when it failed and that the next refresh retries; the meters stay. An
// older server (no forecast and no error) keeps its own words. Both at 1440 and 390 px.
test.skipIf(!chrome)("U2 repair: failed forecast history vs an older server, Antigravity pools and Codex at 1440 and 390 px", async () => {
  const H = 3600_000, iso = (t: number) => new Date(t).toISOString();
  // Gemini has 6 h of readings (its chart is drawn); the other pool is new, its weekly limit used up and its five-hour
  // limit off until the weekly one refreshes. The failure must not hide either state.
  const pools = [{ id: "gemini", label: "Gemini models", models: [], weekly: { left_pct: 70, refreshes_at: iso(now + 100 * H) },
    five_hour: { left_pct: 70, refreshes_at: iso(now + 3 * H) } },
  { id: "other", label: "Other models", models: [], weekly: { left_pct: 0, refreshes_at: iso(now + 50 * H) }, five_hour: { left_pct: null, refreshes_at: null, off: "weekly" } }];
  const file = { read_at: iso(now - 60_000), attempted_at: iso(now - 60_000), last_error: null, pools,
    history: { gemini: { weekly: Array.from({ length: 7 }, (_, i) => ({ hour: iso(now - (6 - i) * H), read_at: iso(now - (6 - i) * H - 60_000), pct: 24 + i,
      window: "7d", reset_at: iso(now + 100 * H) })), five_hour: [] }, other: { weekly: [], five_hour: [] } } };
  const failed = { error: "Forecast history unavailable", failed_at: iso(now) };
  const cases = [
    ["failed", serveOverview(true, undefined, () => null, undefined, { ...file, forecast_error: failed },
      { codex: { forecasts: undefined, forecasts_error: failed }, cursor: { forecasts: undefined, forecasts_error: failed } })],
    ["older", serveOverview(true, undefined, () => null, undefined, file, { codex: { forecasts: undefined }, cursor: { forecasts: undefined } })],
  ] as const;
  const b = shared;
  const card = (id: string) => `document.querySelector('#limits article.lab[data-lab=${id}]')`;
  try {
    for (const [name, server] of cases) for (const width of [1440, 390]) {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 1000, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/`);
      await until(b, `JSON.stringify({ ok: !!(${card("antigravity")}?.querySelectorAll('.agy-pool').length === 2 && ${card("codex")}?.querySelector('svg.chart')) })`, (m) => m.ok);
      if (process.env.U2_SHOTS) for (const id of ["antigravity", "codex"]) {
        await Bun.sleep(300);
        const r = JSON.parse(await b.evaluate(`JSON.stringify((() => { const r = ${card(id)}.getBoundingClientRect(); return { x: r.x, y: r.y + scrollY, w: r.width, h: r.height }; })())`));
        const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: r.x, y: r.y, width: r.w, height: r.h, scale: 1 } });
        await Bun.write(join(process.env.U2_SHOTS, `history-${name}-${id}-${width}.png`), Buffer.from(shot.data, "base64"));
      }
      if (process.env.U2_BASE) continue;
      const v = JSON.parse(await b.evaluate(`JSON.stringify({ scroll: document.documentElement.scrollWidth, inner: innerWidth,
        agy: ${card("antigravity")}.innerText, codex: ${card("codex")}.innerText, cursor: ${card("cursor")}.innerText,
        pools: [...${card("antigravity")}.querySelectorAll('.agy-pool')].map(p => p.innerText),
        gemChart: !!${card("antigravity")}.querySelector('.agy-pool svg.chart') })`));
      expect(v.scroll).toBeLessThanOrEqual(v.inner);
      // The meters stay current either way.
      expect(v.pools[0]).toContain("70%");
      expect(v.pools[1]).toContain("0%");
      expect(v.pools[1]).toContain("Off until the weekly limit refreshes");
      expect(v.gemChart).toBe(true);
      expect(v.codex).toContain("36%");
      if (name === "failed") {
        // Each forecast item says the history did not load; the card says when, and the retry, exactly once. No blanket
        // claim that the meters are current (a reset may have passed, or the meter may be an older value).
        expect(v.pools[0].match(/forecast history did not load/gi)?.length).toBe(2);
        expect(v.pools[1].match(/forecast history did not load/gi)?.length).toBe(1);
        expect(v.agy.match(/\d\d:\d\d; the next refresh/g)?.length).toBe(1);
        expect(v.agy.match(/tries again/g)?.length).toBe(1);
        expect(v.agy).toMatch(/The forecast history did not load at \d\d:\d\d; the next refresh, within a minute, tries again\./);
        expect(v.agy).not.toContain("meters above are current");
        expect(v.agy).not.toContain("appears after 2 h");
        expect(v.agy).not.toContain("sends no usual-week line");
        for (const t of [v.codex, v.cursor]) {
          expect(t).toMatch(/forecast history did not load at \d\d:\d\d; the next refresh, within a minute, tries again/i);
          expect(t).not.toContain("sends no usual-week line");
        }
      } else {
        // One pool has its chart, so the card's "after 2 h" line (all pools compact) is not shown either.
        expect(v.agy).not.toContain("appears after 2 h");
        expect(v.agy).not.toContain("did not load");
        for (const t of [v.agy, v.codex, v.cursor]) expect(t).toMatch(/sends no usual-week line/i);
      }
      // Keyboard: sixty Tab presses from the top never stop inside the failure or forecast words (text, not controls).
      await b.evaluate(`document.activeElement?.blur(); window.scrollTo(0, 0); true`);
      const stops: string[] = [];
      for (let i = 0; i < 60; i++) {
        await b.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        await b.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        stops.push(await b.evaluate(`(() => { const e = document.activeElement; return (e.closest('article.lab')?.dataset.lab || '-') + ':' + (e.closest('.no-chart, .meter-forecasts') ? 'text' : e.tagName); })()`));
      }
      expect(stops.some(s => s.endsWith(":text"))).toBe(false);
    }
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    for (const [, server] of cases) server.stop(true);
  }
}, 60_000);
// U2 forecast controls: the usual week shows only its own controls; the recent pace offers 1 h to 7 d, each a real read of
// that much history. The fixture's week: account a reset 68 h ago (readings before it belong to the old cycle and never
// count), account b's readings begin 30 h ago. Neither fills 7 d, and the card says how much each pace really used.
const weekPace = (sql: string) => {
  if (!sql.includes("INTERVAL 168 HOUR")) return null;
  const H = 3600_000, at = (h: number) => now - h * H, sec = (t: number) => String(Math.floor(t / 1000));
  const aNext = now + 100 * H, aLast = aNext - 168 * H, bNext = now + 130 * H;
  const row = (id: string, t: number, u: number, reset: number) => ({ credential: labelHash(id), window: "weekly", at: t, u, reset: sec(reset) });
  return [...[150, 120, 90, 70].map((h, i) => row("a", at(h), 0.6 + i * 0.1, aLast)),
    ...Array.from({ length: 61 }, (_, i) => row("a", at(60 - i), 0.2 + i * 0.01, aNext)).map((r, i, all) => i === all.length - 1 ? { ...r, at: now - 60_000 } : r),
    ...Array.from({ length: 31 }, (_, i) => row("b", at(30 - i), 0.08 + i * 0.002, bNext)).map((r, i, all) => i === all.length - 1 ? { ...r, at: now - 60_000 } : r)];
};
for (const width of [1440, 390])
test.skipIf(!chrome)(`the usual week shows no lookback; the recent pace reads 1 h to 7 d for real, kept in the address, at ${width} px`, async () => {
  const reads: string[] = [];
  const fetch = overviewHandler(false, undefined, () => null, undefined, null, {}, { paceRows: weekPace });
  const server = serve((r) => {
    const u = new URL(r.url);
    if (u.pathname === "/api/overview") reads.push(u.searchParams.get("window") ?? "");
    return fetch(r);
  });
  const b = shared;
  const STATE = `JSON.stringify({ busy: document.querySelector('#limits-region').getAttribute('aria-busy'),
    view: document.querySelector('#forecast-view [aria-pressed=true]')?.dataset.view,
    pressed: document.querySelector('#burn-window [aria-pressed=true]')?.dataset.window,
    hidden: document.querySelector('#burn-group')?.hidden ?? "no such group",
    groupH: document.querySelector('#burn-window').closest('.ctl-group').getBoundingClientRect().height,
    search: location.search, focus: document.activeElement?.dataset?.window ?? document.activeElement?.dataset?.view ?? null,
    scroll: document.documentElement.scrollWidth, inner: innerWidth,
    stats: ${CLAUDE}?.querySelector('dl.stats')?.innerText ?? "" })`;
  const shot = async (name: string) => {
    if (!process.env.D2_SHOTS) return;
    const top = JSON.parse(await b.evaluate(`JSON.stringify(document.querySelector('.controls').getBoundingClientRect())`));
    const end = JSON.parse(await b.evaluate(`JSON.stringify(${CLAUDE}.querySelector('dl.stats').getBoundingClientRect())`));
    const y = await b.evaluate("scrollY");
    const pic = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
      clip: { x: 0, y: top.y + y - 8, width, height: end.bottom - top.y + 16, scale: 1 } });
    await Bun.write(join(process.env.D2_SHOTS, `forecast-controls-${width}-${name}.png`), Buffer.from(pic.data, "base64"));
  };
  const settle = (ok: (m: any) => boolean) => until(b, `${CLAUDE}?.querySelector('dl.stats') ? ${STATE} : "{}"`, (m) => m.busy !== "true" && !!m.stats && ok(m));
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
    // The default: the usual week, with no lookback picker (nothing there changes it) and one 3 h read.
    await b.goto(`http://127.0.0.1:${server.port}/`);
    const usual = await settle((m) => m.view === "usual");
    await shot("usual");
    expect(usual).toMatchObject({ view: "usual", hidden: true, groupH: 0, search: "" });
    // #309 review B1: no recent-pace stat either. The usual week's own basis stays ("Learned from").
    expect(usual.stats).not.toContain("Recent pace");
    expect(usual.stats).toContain("Based on");
    expect(reads).toEqual(["3h"]);
    // The recent pace at its default lookback is the same answer: no read, and the picker appears.
    await b.evaluate(`document.querySelector('#forecast-view [data-view=pace]').click(); true`);
    const pace3 = await settle((m) => m.view === "pace" && m.stats.includes("Recent pace, last 3 h"));
    await shot("pace");
    expect(pace3).toMatchObject({ hidden: false, pressed: "3h", search: "?forecast=pace" });
    expect(pace3.groupH).toBeGreaterThan(0);
    expect(reads).toEqual(["3h"]);
    // 7 d is a read of a week of readings, from the keyboard: focus stays on 7d.
    await b.evaluate(`(() => { const x = document.querySelector('#burn-window [data-window="7d"]'); x.focus(); x.click(); return true; })()`);
    const week = await settle((m) => m.stats.includes("Recent pace, last 7 d"));
    await shot("7d");
    expect(reads).toEqual(["3h", "7d"]);
    expect(week).toMatchObject({ pressed: "7d", focus: "7d", search: "?forecast=pace&pace=7d" });
    // Neither account fills the week: each says how much its pace really used, never "7 d".
    expect(week.stats).toMatch(/a: 2 d 11 h of readings, since its reset/);
    expect(week.stats).toMatch(/b: 29 h of readings, starting \w{3} \d\d:\d\d/);
    expect(week.scroll).toBeLessThanOrEqual(week.inner);
    // One account on its own: its pace says the same of itself.
    await b.evaluate(`${CLAUDE}.querySelector('.acct-switch [data-name="a"]').click(); true`);
    const one = await settle((m) => !m.stats.includes("b: "));
    await shot("7d-account");
    expect(one.stats).toMatch(/2 d 11 h of readings, since its reset/);
    await b.evaluate(`${CLAUDE}.querySelector('.acct-switch [data-acct="pool"]').click(); true`);
    // Back to the usual week: a 3 h read, the picker hidden, the chosen lookback kept for the way back.
    await b.evaluate(`document.querySelector('#forecast-view [data-view=usual]').click(); true`);
    const back = await settle((m) => m.view === "usual" && !m.stats.includes("Recent pace"));
    expect(back).toMatchObject({ hidden: true, search: "?pace=7d" });
    expect(back.stats).toContain("Based on");
    expect(reads).toEqual(["3h", "7d", "3h"]);
    // A reload of each address restores what it named.
    await b.goto(`http://127.0.0.1:${server.port}/?pace=7d`);
    expect(await settle((m) => m.view === "usual")).toMatchObject({ hidden: true, search: "?pace=7d" });
    await b.evaluate(`document.querySelector('#forecast-view [data-view=pace]').click(); true`);
    expect(await settle((m) => m.stats.includes("Recent pace, last 7 d"))).toMatchObject({ pressed: "7d", search: "?pace=7d&forecast=pace" });
    await b.goto(`http://127.0.0.1:${server.port}/?forecast=pace&pace=24h`);
    const day = await settle((m) => m.stats.includes("Recent pace, last 24 h"));
    expect(day).toMatchObject({ view: "pace", hidden: false, pressed: "24h" });
    expect(reads.slice(-1)).toEqual(["24h"]);
    // A lookback that fails keeps the cards and the address on the one shown; Back returns to it.
    await b.evaluate(`document.querySelector('#burn-window [data-window="6h"]').click(); true`);
    await until(b, `JSON.stringify({ s: document.querySelector('#burn-feedback [role=status]').textContent })`, (m) => m.s.startsWith("Could not"));
    await b.evaluate(`document.querySelector('#burn-feedback button').click(); true`);
    expect(await settle((m) => m.pressed === "24h")).toMatchObject({ search: "?forecast=pace&pace=24h", focus: "24h" });
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 60_000);
// Cut D: one loader for the whole data region. A span choice dims every card under one pill (only after 200 ms); a slow
// reply that arrives after a newer choice is dropped, the newer content stays, and focus stays on the control used.
for (const width of [1440, 390])
test.skipIf(!chrome)(`one loader dims every card while a span loads, and a late reply never overwrites a newer choice, at ${width} px`, async () => {
  let release!: () => void;
  const slow = new Promise<void>((r) => { release = r; });
  const server = serveOverview(false, undefined, () => null, undefined, null, {}, { slow });
  const b = shared;
  const REGION = `JSON.stringify({ busy: document.querySelector('#limits-region').getAttribute('aria-busy'),
    veil: document.querySelector('#limits-region').classList.contains('veil-on'),
    dim: getComputedStyle(document.querySelector('#limits')).opacity,
    cards: [...document.querySelectorAll('#limits article.lab')].map(a => getComputedStyle(a).opacity),
    words: document.querySelector('#busy-words').textContent,
    status: document.querySelector('#burn-feedback [role=status]').textContent,
    statusShown: document.querySelector('#burn-feedback [role=status]').getBoundingClientRect().width > 1,
    pressed: document.querySelector('#burn-window [aria-pressed=true]').dataset.window,
    focus: document.activeElement?.dataset?.window ?? document.activeElement?.tagName,
    claude: ${CLAUDE}.innerText })`;
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
    // The lookback picker belongs to the recent pace.
    await b.goto(`http://127.0.0.1:${server.port}/?forecast=pace`);
    await until(b, `${CLAUDE}?.querySelector('svg.chart path') ? ${REGION} : "{}"`, (m) => !!m.pressed);
    // The recording keeps its 1440 px frames only.
    const frame = width === 1440 ? recordFrame : async (_b: unknown, _name: string) => {};
    await frame(b, "loader-before");
    await b.evaluate(`(() => { const x = document.querySelector('#burn-window button[data-window="1h"]'); x.focus(); x.click(); return true; })()`);
    const quick = JSON.parse(await b.evaluate(REGION));
    await frame(b, "loader-dimmed");
    expect(quick.busy).toBe("true");
    expect(quick.veil).toBe(false); // the pill waits 200 ms: a fast reply never flashes it
    await Bun.sleep(450);
    const loading = JSON.parse(await b.evaluate(REGION));
    expect(loading).toMatchObject({ busy: "true", veil: true, dim: "0.45", words: "Loading 1 h pace…", pressed: "1h", focus: "1h" });
    // One visible loader: the status line keeps its words for screen readers but is not shown beside the pill.
    expect(loading).toMatchObject({ status: "Loading 1 h pace…", statusShown: false });
    expect(loading.cards.every((o: string) => o === "1")).toBe(true); // one dim over the region, not per card
    await frame(b, "loader-pill");
    if (process.env.D2_SHOTS) {
      const shot = await b.send("Page.captureScreenshot", { format: "png" });
      await Bun.write(join(process.env.D2_SHOTS, `loader-${width}.png`), Buffer.from(shot.data, "base64"));
    }
    // A newer choice while 1 h is still loading.
    await b.evaluate(`(() => { const y = document.querySelector('#burn-window button[data-window="3h"]'); y.focus(); y.click(); return true; })()`);
    const settled = await until(b, REGION, (m) => m.busy !== "true" && m.pressed === "3h");
    expect(settled.claude).toContain("Recent pace, last 3 h");
    await frame(b, "loader-newer-choice-shown");
    release();
    await Bun.sleep(400);
    await frame(b, "loader-late-reply-dropped");
    const after = JSON.parse(await b.evaluate(REGION));
    expect(after).toMatchObject({ busy: null, veil: false, pressed: "3h", focus: "3h", dim: "1" });
    expect(after.claude).toContain("Recent pace, last 3 h");
    expect(after.claude).not.toContain("last 1 h");
  } finally {
    release();
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);
// Cut D: the usual week is the default; Recent pace is the second view, kept in the address so Back and a reload hold it.
test.skipIf(!chrome)("the forecast view switch keeps Recent pace as a second view and survives a reload", async () => {
  const server = serveOverview();
  const b = shared;
  const VIEW = `JSON.stringify({ search: location.search, pressed: document.querySelector('#forecast-view [aria-pressed=true]')?.dataset.view,
    claude: ${CLAUDE}?.innerText ?? "", legend: ${CLAUDE}?.querySelector('.legend')?.innerText ?? "" })`;
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
    await b.goto(`http://127.0.0.1:${server.port}/`);
    const usual = await until(b, `${CLAUDE}?.querySelector('svg.chart path') ? ${VIEW} : "{}"`, (m) => !!m.pressed);
    expect(usual).toMatchObject({ search: "", pressed: "usual" });
    expect(usual.legend).toContain("Rough estimate from recent readings");
    await b.evaluate(`document.querySelector('#forecast-view button[data-view=pace]').click(); true`);
    const pace = await until(b, VIEW, (m) => m.pressed === "pace");
    expect(pace.search).toBe("?forecast=pace");
    expect(pace.claude).toContain("Pool empty");
    expect(pace.legend).toContain("Projected at the last 3 h pace");
    if (process.env.D2_SHOTS) for (const w of [390, 1440]) {
      await b.send("Emulation.setDeviceMetricsOverride", { width: w, height: 900, deviceScaleFactor: 1, mobile: w < 600 });
      await until(b, VIEW, (m) => m.pressed === "pace");
      const r = JSON.parse(await b.evaluate(`JSON.stringify(${CLAUDE}.getBoundingClientRect())`));
      const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
        clip: { x: 0, y: r.y + (await b.evaluate("scrollY")), width: w, height: r.height, scale: 1 } });
      await Bun.write(join(process.env.D2_SHOTS, `recent-pace-${w}.png`), Buffer.from(shot.data, "base64"));
      await b.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
    }
    await b.goto(`http://127.0.0.1:${server.port}/?forecast=pace`);
    expect((await until(b, `${CLAUDE}?.querySelector('svg.chart path') ? ${VIEW} : "{}"`, (m) => !!m.pressed)).pressed).toBe("pace");
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);
// Cut D: the table's search, sort and collapse now act on the cards themselves.
test.skipIf(!chrome)("search, sort and collapse act on the cards, and a collapsed card keeps one summary line", async () => {
  const server = serveOverview(true);
  const b = shared;
  const CARDS = `JSON.stringify({ shown: [...document.querySelectorAll('#limits article.lab')].filter(a => !a.hidden).map(a => a.dataset.lab),
    empty: document.querySelector('#cards-empty').hidden ? null : document.querySelector('#cards-empty').textContent,
    focus: document.activeElement?.dataset?.focus ?? document.activeElement?.id,
    collapsed: [...document.querySelectorAll('#limits .collapse[aria-expanded=false]')].map(c => c.closest('article').dataset.lab),
    summary: [...document.querySelectorAll('#limits .lab-summary')].filter(p => !p.hidden).map(p => p.textContent) })`;
  const type = async (text: string) => {
    await b.evaluate(`(() => { const s = document.querySelector('#acct-search'); s.focus(); s.value = ''; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    if (text) await b.send("Input.insertText", { text });
  };
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.goto(`http://127.0.0.1:${server.port}/`);
    await until(b, `document.querySelectorAll('#limits article.lab').length === 4 ? ${CARDS} : "{}"`, (m) => !!m.shown);
    await type("codex");
    expect(JSON.parse(await b.evaluate(CARDS))).toMatchObject({ shown: ["codex"], empty: null, focus: "acct-search" });
    await type("zzz");
    expect(JSON.parse(await b.evaluate(CARDS)).empty).toMatch(/zzz/);
    await type("");
    // Soonest reset first: Codex and Grok Build reset in 2 d (in source order), Claude's first account in 4 d; Antigravity has
    // no reset here, so it goes last.
    await b.evaluate(`(() => { const s = document.querySelector('#acct-sort'); s.value = 'reset'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    const sortedCards = await until(b, CARDS, (m) => m.shown?.[0] !== "claude");
    expect(sortedCards.shown).toEqual(["codex", "cursor", "claude", "antigravity"]);
    expect(sortedCards.focus).toBe("acct-search"); // the re-render leaves focus where it was
    await b.evaluate(`(() => { const c = document.querySelector('#limits article.lab[data-lab=claude] .collapse'); c.focus(); c.click(); return true; })()`);
    const shut = JSON.parse(await b.evaluate(CARDS));
    expect(shut.collapsed).toEqual(["claude"]);
    expect(shut.focus).toBe("collapse:claude");
    expect(shut.summary).toEqual([expect.stringMatching(/^106% left of 200% · next reset /)]);
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);
for (const width of [390, 1440])
  test.skipIf(!chrome)(`renders Agents per Mac and Spend by project as their own pages at ${width} px`, async () => {
    const server = serveOverview();
    const b = shared;
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/agents`);
      const a = await until(b, `document.querySelector('#macs article.mac svg.bars rect') ? ${AGENTS} : "{}"`, (m) => m.macs?.length === 2);
      expect(a.current).toBe("/agents");
      expect(a.macs[0]).toStartWith("M1 Mac\n");
      expect(a.macs[0]).toContain("3\nworking now"); // the headline: agents working now
      expect(a.macs[0]).toContain("9 in the last hour");
      expect(a.macs[0]).toContain("The M1's sender sent no status check in the last day, but its sessions are arriving (newest just now)");
      expect(a.macs[1]).toContain("5\nworking now");
      expect(a.macs[1]).toContain("11 in the last hour");
      expect(a.macs.join(" ")).not.toContain("last 24 h"); // less text: now, the last hour and the week, nothing else
      expect(a.macs.join(" ")).not.toMatch(/ship|heartbeat|credential|\bhub\b|lane|partition/i);
      expect(a.bars).toBeGreaterThan(0);
      expect({ scroll: a.scroll, wide: a.wide }).toEqual({ scroll: Math.min(a.scroll, width), wide: [] });
      // The hub source: Claude through the hub, split by model family, with request counts.
      await b.goto(`http://127.0.0.1:${server.port}/spend`);
      await b.evaluate(`document.querySelector('#spend-source button[data-value=hub]').click(); true`); // its address leads to Claude routing today
      // Until the hub's answer is there the rows of Daily history stand (.row.apps), and they have no legend.
      const s = await until(b, `document.querySelector('#spend-rows .row:not(.apps)') ? ${SPEND} : "{}"`, (m) => !!m.rows);
      expect(s.current).toBe("/spend");
      expect(s.families).toEqual(["opus", "sonnet", "haiku"]);
      expect(s.legend).toContain("Sonnet");
      expect(s.legend).not.toContain("Other models");
      // R-262: the legend names the blocks in the bars' left-to-right order (Opus first, Fable last).
      const at = (name: string) => s.legend.indexOf(name);
      const shown = ["Opus", "Sonnet", "Haiku", "Unknown models", "Fable"].filter(n => at(n) >= 0);
      expect(shown.length).toBeGreaterThan(1);
      expect(shown.map(at)).toEqual(shown.map(at).slice().sort((a, b) => a - b));
      expect(s.familyTitle).toContain("Sonnet");
      expect(s.rows).toContain("brainlayer");
      expect(s.rows).toContain("No folder recorded");
      expect({ scroll: s.scroll, wide: s.wide }).toEqual({ scroll: Math.min(s.scroll, width), wide: [] });
      // Daily history defaults to agent totals, with the same split in the time strip and project bars.
      await b.goto(`http://127.0.0.1:${server.port}/spend?span=all`);
      const x = await until(b, `document.querySelector('#spend-rows .row.apps') ? ${SPEND_APPS} : "{}"`, (m) => !!m.rows);
      const capture = async (name: string) => {
        if (!process.env.D2_SHOTS) return;
        const shot = await b.send("Page.captureScreenshot", { format: "png" });
        await Bun.write(join(process.env.D2_SHOTS, `spend-${name}-${width}.png`), Buffer.from(shot.data, "base64"));
      };
      await capture(`agent-${x.marks ? "after" : "before"}`);
      expect(x.totals).toEqual(["Claude", "Codex", "Antigravity", "Other"]);
      expect(x.marks).toBe(4);
      expect(x.copy).not.toMatch(/scripted|T3 Code/i);
      expect(x.attribution).toMatch(/T3 tokens had no recorded agent and are counted under Other/);
      expect(x.pressed).toEqual(["All", "Daily history", "By agent"]);
      // The source comes first: it decides which spans exist. DB1: the span picker sits at the top right of the Spend card.
      expect(x.controls).toEqual(["spend-source", "spend-by"]);
      expect(await b.evaluate(`document.querySelector('#spend .panel-head #spend-span') !== null`)).toBe(true);
      // C2b must 1: every month with tokens draws (full height: shares on All), none as an empty column.
      expect(x.stacks.length).toBeGreaterThanOrEqual(7);
      expect(x.stacks.filter((c: any) => !/no usage recorded/.test(c.title)).every((c: any) => c.h === 76)).toBe(true);
      // Each column's label sits under its bar, never on it.
      expect(x.stacks.every((c: any) => c.clear >= 0)).toBe(true);
      expect(x.cap).toMatch(/^Each month split by agent, as a share of its tokens; its total is on top\. In progress: /);
      // DB1: All draws shares, so its scale is a share of each column and no volume peak sits over the full-height bars.
      expect(await b.evaluate(`JSON.stringify({ axis: [...document.querySelectorAll('#spend-strip .strip-axis span')].map(x => x.textContent),
        peak: !!document.querySelector('#spend-strip .peak-pill') })`).then(JSON.parse)).toEqual({ axis: ["100%", "50%", "0%"], peak: false });
      // C2b must 2: the month in progress is drawn as the open frame and says "so far"; no other month in between is.
      expect(x.stacks.at(-1)).toMatchObject({ part: true, sofar: true, fade: "0.34", frame: "dashed" });
      expect(x.stacks.at(-1).lab).toMatch(/so far$/);
      expect(x.stacks.slice(1, -1).some((c: any) => c.part)).toBe(false);
      expect(x.cap).toMatch(/In progress: [A-Z][a-z]{2} so far\./);
      // Shoulds: projects under 1% fold, the bucket rows come last, the worktree twin is folded, one row is starred.
      expect(x.projects.slice(-2)).toEqual(["Other folders", "No folder recorded"]);
      expect(x.projects.some((p: string) => p.endsWith(".wt"))).toBe(false);
      expect(x.projects.some((p: string) => p.startsWith("sandbox-"))).toBe(false);
      expect(x.stars).toEqual(["orchestrator"]);
      expect(x.dashes).toBe(0);
      expect(x.heading).toMatch(/^Every app, since [A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}: [\d.]+ B tokens, \$[\d,]+ at API prices\.$/);
      expect(x.cols).toBeGreaterThanOrEqual(7);
      expect(x.head.slice(0, 3)).toEqual(["Project", "", "Tokens"]);
      expect(x.first).toStartWith("brainlayer");
      expect(x.firstParts.length).toBeGreaterThan(1);
      expect(x.firstParts.every((c: string) => c.startsWith("a-"))).toBe(true);
      expect(x.more).toMatch(width < 600 ? /^\d+ more projects/ : /^Show \d+ smaller projects/);
      expect(x.notes).toContain("The subscriptions are flat-rate");
      expect(x.notes).toMatch(/tokens \([\d.]+%\) have no list price/);
      expect({ scroll: x.scroll, wide: x.wide }).toEqual({ scroll: Math.min(x.scroll, width), wide: [] });
      await b.evaluate(`document.querySelector('#spend-by button[data-value=location]').focus()`);
      await b.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
      await b.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      const ran = await until(b, SPEND_APPS, (m) => m.pressed?.[2] === "By where it ran");
      expect(ran.totals).toEqual(["Terminal", "In T3", "T3 or Agent SDK", "Desktop app", "Headless", "Unknown"]);
      // Terminal and Headless are the mode the agent recorded; what launched them (a shell, cmuxlayer, a script) is not
      // recorded. Older Claude T3 rows that cannot tell T3 from another SDK app say so (#307 R1-2, R1-3).
      expect(ran.attribution).toBe("Terminal and Headless are the mode the agent itself recorded, not what launched it, which is not recorded. "
        + "Headless includes claude -p, Agent SDK apps that do not name themselves, codex exec and the Codex SDK. "
        + "T3 or Agent SDK: older Claude rows kept no record of whether T3 or another Agent SDK app launched them.");
      expect(ran.marks).toBe(0);
      expect(ran.copy).not.toMatch(/scripted|T3 Code/i);
      expect(ran.firstParts).toContain("l-t3");
      expect(ran.stacks.at(-1).title).toContain("In T3");
      expect(ran.dashes).toBe(0);
      expect(ran.search).toBe("?span=all&by=location");
      expect(ran.wide).toEqual([]);
      expect(await b.evaluate("document.activeElement.dataset.value")).toBe("location");
      await capture("where-it-ran");
      await b.goto(`http://127.0.0.1:${server.port}/spend${ran.search}`);
      expect((await until(b, SPEND_APPS, (m) => m.totals?.includes("Headless"))).pressed[2]).toBe("By where it ran");
      // By model: the same rows, split by family; the address keeps the choice.
      await b.evaluate(`document.querySelector('#spend-by button[data-value=model]').click()`);
      const y = await until(b, SPEND_APPS, (m) => m.pressed?.[2] === "By model");
      expect(y.firstParts.some((c: string) => c === "gpt" || c === "opus")).toBe(true);
      expect(y.search).toBe("?span=all&by=model");
      // The hub source has no 90 days or All: it falls back to 30 days and greys the longer spans out.
      await b.evaluate(HOLD("/api/overview"));
      const pending = JSON.parse(await b.evaluate(`document.querySelector('#spend-source button[data-value=hub]').click(); ${SPEND_APPS}`));
      expect(pending).toMatchObject({ heading: y.heading, rows: y.rows, pressed: ["30d", "Live hub", "By model"] });
      expect(await b.evaluate(`document.querySelector('#spend-feedback [role=status]').textContent`)).toContain("Loading 30 days");
      expect(await b.evaluate(`['#spend-strip', '#spend-rows'].map(s => getComputedStyle(document.querySelector(s)).opacity).join(',')`)).toBe("0.5,0.5");
      await b.evaluate("window.__held[0].go(); true");
      const z = await until(b, `document.querySelector('#spend-rows .row:not(.apps)') ? ${SPEND_APPS} : "{}"`, (m) => !!m.rows);
      expect(z.pressed).toEqual(["30d", "Live hub", "By model"]);
      expect(z.disabled).toEqual(["90d", "All"]);
      // The greyed spans say why on a line of their own (D2), not only in a hover title.
      expect(await b.evaluate(`(() => { const h = document.querySelector('#spend-span-help'); return h.hidden ? '' : h.textContent; })()`))
        .toBe("The live hub reaches back 30 days. Switch to Daily history for 90d and All.");
      expect(z.byHidden).toBe(true);
      expect(z.search).toBe("?span=30d&by=model&source=hub");
      expect(z.notes).toContain("The live hub reaches back 30 days.");
      // A short span: height is tokens, today's week is faded, and a toggle under a touch pointer is 44 px tall.
      if (width < 600) await b.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await b.goto(`http://127.0.0.1:${server.port}/spend?span=30d`);
      const w = await until(b, `document.querySelector('#spend-rows .row.apps') ? ${SPEND_APPS} : "{}"`, (m) => !!m.rows);
      expect(w.stacks.filter((c: any) => !/no usage recorded/.test(c.title)).every((c: any) => c.h >= 3)).toBe(true);
      expect(w.stacks.at(-1)).toMatchObject({ part: true, sofar: true, fade: "0.34", frame: "dashed" });
      expect(w.cap).toMatch(/In progress: this week so far\.( Clipped start: .*\.)?$/);
      expect(w.dashes).toBe(0);
      if (width < 600) {
        expect(w.buttons.every((h: number) => h === 44)).toBe(true);
        await b.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      }
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);

// R-246-taste carry-overs (R-247 round 2, G): the title row stays still across pages at 1920; at 390 "Pace from the
// last" keeps its buttons and Refresh shares the title's row; the sidebar has a pressed state; both hourly charts are
// reachable from the keyboard, with the same tooltip as the pointer.
test.skipIf(!chrome)("title row, phone wraps, sidebar press and keyboard charts (R-246-taste carry-overs)", async () => {
  const server = serveOverview();
  // Pinned 3 min past the current hour (relative, per the fixed-date audit): fixture and browser share this instant.
  const clock = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 3 * 60_000;
  const rt = serveRouting({ now: clock });
  const b = shared;
  const { identifier: clockScript } = await b.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `if (location.pathname === "/routing") Date.now = () => ${clock};`,
  });
  const rect = (sel: string) => `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, mid: (r.top + r.bottom) / 2 }; })()`;
  const key = async (k: string, code: number) => {
    await b.send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k, windowsVirtualKeyCode: code });
    await b.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: code });
  };
  try {
    // 1920: the page's one title-row button ends at the same x on every page (it moved ~300 px on Agents and Spend).
    await b.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1000, deviceScaleFactor: 1, mobile: false });
    const edges: Record<string, number> = {};
    for (const [path, sel] of [["/", "#refresh-now"], ["/agents", "#refresh-now"], ["/spend", "#refresh-now"]] as const) {
      await b.goto(`http://127.0.0.1:${server.port}${path}`);
      edges[path] = Math.round((await until(b, `JSON.stringify(${rect(sel)})`, (m) => m.right > 0)).right);
    }
    await b.goto(`http://127.0.0.1:${rt.server.port}/routing`);
    edges["/routing"] = Math.round((await until(b, `JSON.stringify(${rect("#refresh-now")})`, (m) => m.right > 0)).right);
    expect(new Set(Object.values(edges)).size).toBe(1);
    // The Agents and Spend content stays at its readable width inside the full-width wrap.
    await b.goto(`http://127.0.0.1:${server.port}/agents`);
    expect((await until(b, `JSON.stringify(${rect("#agents")})`, (m) => m.right > 0)).right - (await b.evaluate(`${rect("#agents")}.left`))).toBeLessThanOrEqual(1180);
    // 390: "Pace over" sits on the row of its 1 h / 3 h / 6 h, which only the recent pace shows; Refresh sits on its title's row.
    await b.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
    await b.goto(`http://127.0.0.1:${server.port}/?forecast=pace`);
    await until(b, `JSON.stringify({ ok: document.readyState === 'complete' && !!document.querySelector('#limits article.lab') })`, (m) => m.ok);
    const label = await until(b, `JSON.stringify(${rect("#burn-label")})`, (m) => m.bottom > 0);
    const seg = JSON.parse(await b.evaluate(`JSON.stringify(${rect("#burn-window")})`));
    expect(Math.abs(label.mid - seg.mid)).toBeLessThan(4);
    const titles: Record<string, number> = {};
    for (const path of ["/", "/agents", "/spend"]) {
      await b.goto(`http://127.0.0.1:${server.port}${path}`);
      await until(b, `JSON.stringify({ ok: document.readyState === 'complete' && !!document.querySelector('#limits article.lab, #macs article.mac, #spend-rows .row') })`, (m) => m.ok);
      const h1 = await until(b, `JSON.stringify(${rect(".top h1")})`, (m) => m.bottom > 0);
      const btn = JSON.parse(await b.evaluate(`JSON.stringify(${rect("#refresh-now")})`));
      expect([path, Math.abs(h1.mid - btn.mid) < 12]).toEqual([path, true]);
      expect(btn.right).toBeLessThanOrEqual(390);
      titles[path] = Math.round(h1.top);
    }
    // R-247b-taste nit 2: every page's title sits at the same height on a phone. Spend's short page once fitted the
    // screen and the one-column grid shared the spare height with the top bar, putting its title 22 px lower.
    await b.goto(`http://127.0.0.1:${rt.server.port}/routing`);
    await until(b, `${READY} ? '{"ok":1}' : "{}"`, (x) => x.ok);
    titles["/routing"] = Math.round(JSON.parse(await b.evaluate(`JSON.stringify(${rect(".top h1")})`)).top);
    expect(titles).toEqual({ "/": titles["/"], "/agents": titles["/"], "/spend": titles["/"], "/routing": titles["/"] });
    // The sidebar links and the logo have a pressed state (a background; no transform before a page change).
    const pressed = await b.evaluate(`JSON.stringify([...document.styleSheets].flatMap(s => [...s.cssRules])
      .filter(r => r.selectorText && /\.nav a:active/.test(r.selectorText) && /\.brand:active/.test(r.selectorText))
      .map(r => [r.style.background || r.style.backgroundColor, r.style.transform]))`);
    expect(JSON.parse(pressed)).toEqual([["var(--raise)", ""]]);
    // R-247b-taste nit 1: on a desktop pointer the logo is always hovered while it is held, so the press must win.
    await b.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.goto(`http://127.0.0.1:${server.port}/`);
    await until(b, `JSON.stringify({ ok: document.readyState === 'complete' })`, (m) => m.ok);
    await b.send("DOM.enable");
    await b.send("CSS.enable");
    const { root } = await b.send("DOM.getDocument", {});
    const { nodeId: logo } = await b.send("DOM.querySelector", { nodeId: root.nodeId, selector: "a.brand" });
    const logoBg = async (forced: string[]) => {
      await b.send("CSS.forcePseudoState", { nodeId: logo, forcedPseudoClasses: forced });
      await Bun.sleep(250); // past the 120 ms background transition
      return b.evaluate(`getComputedStyle(document.querySelector('a.brand')).backgroundColor`);
    };
    // The hover tint sits in @media (hover: hover) and (pointer: fine); headless Linux Chrome has no such pointer, so only
    // where it matches can "press beats hover" be tested; elsewhere the press alone must still show its colour.
    if (await b.evaluate(`matchMedia('(hover: hover) and (pointer: fine)').matches`)) {
      expect(await logoBg(["hover"])).toBe("rgba(255, 255, 255, 0.04)"); // the hover tint applies here, so the next line can fail
      expect(await logoBg(["hover", "active"])).toBe("rgb(26, 26, 26)");
    } else expect(await logoBg(["active"])).toBe("rgb(26, 26, 26)");
    await b.send("CSS.forcePseudoState", { nodeId: logo, forcedPseudoClasses: [] });
    await b.send("CSS.disable");
    await b.send("DOM.disable");
    // Agents: Tab from Refresh reaches the first Mac's chart, after the span and Macs pickers (7 d, 30 d, Each Mac,
    // Both Macs); it shows the current hour; ← moves one hour back.
    await b.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.goto(`http://127.0.0.1:${server.port}/agents`);
    await until(b, `JSON.stringify({ ok: !!document.querySelector('#macs svg.bars rect') })`, (m) => m.ok);
    await b.evaluate(`document.querySelector('#refresh-now').focus()`);
    for (let i = 0; i < 5; i++) await key("Tab", 9);
    const tip = (root: string) => `JSON.stringify({ focus: document.activeElement.matches(${JSON.stringify(root)}),
      on: !!document.querySelector('.tip.on'), text: document.querySelector('.tip.on')?.textContent ?? '' })`;
    const first = await until(b, tip("svg.bars"), (m) => m.on);
    expect(first).toMatchObject({ focus: true, on: true });
    expect(first.text).toStartWith("This hour so far · ");
    await key("ArrowLeft", 37);
    const back = await until(b, tip("svg.bars"), (m) => m.text !== first.text);
    expect(back.text).toMatch(/^\w{3} \d\d:00 · \d+ agents?$/);
    // Routing: each account's chart takes focus and reads its hours with the same tooltip as the pointer.
    await b.goto(`http://127.0.0.1:${rt.server.port}/routing`);
    await until(b, `${READY} ? '{"ok":1}' : "{}"`, (x) => x.ok);
    expect(await b.evaluate(`[...document.querySelectorAll('#traffic-rows .traffic-row svg')].map(s => s.tabIndex).join(',')`)).toBe("0,0");
    // From Refresh, Tab reaches the split toggle, the span buttons and then the two account charts.
    await b.evaluate(`document.querySelector('#refresh-now').focus()`);
    for (let i = 0; i < 6; i++) await key("Tab", 9);
    expect(await b.evaluate(`document.activeElement === document.querySelectorAll('#traffic-rows .traffic-row svg')[1]`)).toBe(true);
    // R-247b-taste nit 3: the focus ring is visible and crosses none of the chart's own labels ("500 M", "0", "Fable routing off").
    // A label may sit wholly inside or wholly outside the ring; any label touching the ring's band fails.
    const ring = JSON.parse(await b.evaluate(`(() => {
      const s = document.activeElement, r = s.getBoundingClientRect(), cs = getComputedStyle(s);
      let outer = null, inner = null;
      const fr = s.querySelector('.focus-ring'), fcs = fr && getComputedStyle(fr);
      if (fr && fcs.display !== 'none' && fcs.visibility !== 'hidden' && fcs.stroke !== 'none' && parseFloat(fcs.strokeWidth) > 0) {
        const g = fr.getBoundingClientRect(), h = parseFloat(fcs.strokeWidth) / 2;
        outer = [g.left - h, g.top - h, g.right + h, g.bottom + h]; inner = [g.left + h, g.top + h, g.right - h, g.bottom - h];
      } else if (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0 && !/^rgba\\(.*, 0\\)$|^transparent$/.test(cs.outlineColor)) {
        const o = parseFloat(cs.outlineOffset), w = parseFloat(cs.outlineWidth);
        outer = [r.left - o - w, r.top - o - w, r.right + o + w, r.bottom + o + w]; inner = [r.left - o, r.top - o, r.right + o, r.bottom + o];
      }
      const crossing = outer ? [...s.querySelectorAll('text')].filter(t => {
        const b = t.getBoundingClientRect();
        const touches = b.right > outer[0] && b.left < outer[2] && b.bottom > outer[1] && b.top < outer[3];
        const within = b.left >= inner[0] && b.right <= inner[2] && b.top >= inner[1] && b.bottom <= inner[3];
        return touches && !within;
      }).map(t => t.textContent) : null;
      return JSON.stringify({ visible: s.matches(':focus-visible') && !!outer, crossing });
    })()`));
    expect(ring).toEqual({ visible: true, crossing: [] });
    const rtTip = `JSON.stringify({ on: document.querySelector('#traffic-tip').classList.contains('on'), text: document.querySelector('#traffic-tip').innerText })`;
    const now1 = await until(b, rtTip, (m) => m.on && !!m.text);
    expect(now1.text).toMatch(/^b, \w{3} \d\d:00 to \d\d:\d\d\n/);
    for (let i = 0; i < 7; i++) await key("ArrowLeft", 37); // hour 40 of 48: the rate-limited hour
    const limited = await until(b, rtTip, (m) => m.text.includes("Rate-limited"));
    expect(limited.text).toMatch(/Requests\s*90\nRate-limited\s*7$/);
    await key("Home", 36);
    expect((await until(b, rtTip, (m) => m.text !== limited.text)).on).toBe(true);
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
    rt.server.stop(true);
    await b.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: clockScript });
  }
}, 60_000);

// The fixture's clock and the page's clock must agree, even when a full suite crosses an hour after file load.
// Sweep every Israel clock hour (including midnight) at CI's failing minute; check the actual rendered keyboard tip.
test.skipIf(!chrome)("Routing rate-limit tooltip stays on its bar across 24 pinned clock hours", async () => {
  const b = shared;
  await b.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  // Relative (fixed-date audit): 3 min past the current hour, like the CI run that exposed the crossed-hour clock.
  const ci = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 3 * 60_000;
  for (let hour = 0; hour < 24; hour++) {
    const clock = ci + hour * HOUR_MS;
    const rt = serveRouting({ now: clock });
    const { identifier } = await b.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `if (location.pathname === "/routing") Date.now = () => ${clock};`,
    });
    try {
      await b.goto(`http://127.0.0.1:${rt.server.port}/routing`);
      await until(b, `${READY} ? '{"ok":1}' : "{}"`, (x) => x.ok);
      expect(await b.evaluate(`document.querySelectorAll('#traffic-rows .m-429').length`)).toBe(1);
      await b.evaluate(`document.querySelectorAll('#traffic-rows .traffic-row svg')[1].focus()`);
      for (let i = 0; i < 7; i++) {
        await b.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 });
        await b.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 });
      }
      const tip = await b.evaluate(`document.querySelector('#traffic-tip').innerText`);
      const start = Math.floor(clock / HOUR_MS) * HOUR_MS - 7 * HOUR_MS;
      const fmt = (t: number, opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Jerusalem", ...opts,
      }).format(t);
      const hm = (t: number) => fmt(t, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
      expect({ clock: new Date(clock).toISOString(), tip }).toEqual({
        clock: new Date(clock).toISOString(),
        tip: `b, ${fmt(start, { weekday: "short" })} ${hm(start)} to ${hm(start + HOUR_MS)}\nFable\n0\nHaiku\n0\nSonnet\n0\nOpus\n12 M\nRequests\n90\nRate-limited\n7`,
      });
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      await b.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      rt.server.stop(true);
    }
  }
}, 60_000);

// Screenshots 04/05: Usage limits → Agents per Mac → Usage limits landed part-way down, the lab row cut off.
// Each sidebar click and back/forward must open its page at the top; the name and mark go home from any page.
// Chrome may lose the answer to a click that leaves the page. The second run forces that: it asks for an answer that
// cannot come before the page has gone.
for (const answers of ["", ", with every answer lost"])
test.skipIf(!chrome)(`sidebar navigation, back/forward and the logo each open a page at its top${answers}`, async () => {
  const { server } = serveRouting({ overview: overviewHandler() });
  const b = shared;
  const lost: string[] = [];
  const leave = (step: string) => leavePage(!answers ? b : { evaluate: (e) =>
    b.send("Runtime.evaluate", { expression: `${e}; new Promise(() => {})`, awaitPromise: true }).catch((error) => { lost.push(step); throw error; }) }, step);
  const at = `JSON.stringify({ path: location.pathname, y: scrollY,
    ready: !!document.querySelector(location.pathname === '/routing'
      ? '#lanes .lane'
      : '#limits article.lab svg.chart path, #macs article.mac'),
    tabs: document.querySelector('#provider-tabs') ? document.querySelector('#provider-tabs').getBoundingClientRect().top : null })`;
  const click = (selector: string) => leave(`document.querySelector('${selector}').click()`);
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 700, deviceScaleFactor: 1, mobile: false });
    await b.goto(`http://127.0.0.1:${server.port}/`);
    await until(b, at, (m) => m.path === "/" && m.ready);
    await b.evaluate("scrollTo(0, 900)");
    expect(await b.evaluate("scrollY")).toBeGreaterThan(400); // the usage page really was scrolled down
    await click('.nav a[href="/agents"]');
    const agents = await until(b, at, (m) => m.path === "/agents" && m.ready);
    expect(agents.y).toBe(0);
    await click('.nav a[href="/"]');
    const home = await until(b, at, (m) => m.path === "/" && m.ready);
    expect(home.y).toBe(0);
    expect(home.tabs).toBeGreaterThan(0); // the lab row is on screen, not cut off above the fold
    expect(home.tabs).toBeLessThan(200);
    await b.evaluate("scrollTo(0, 900)");
    await leave("history.back()");
    expect((await until(b, at, (m) => m.path === "/agents" && m.ready)).y).toBe(0);
    await leave("history.forward()");
    expect((await until(b, at, (m) => m.path === "/" && m.ready)).y).toBe(0);
    await click('.nav a[href="/routing"]');
    const routing = await until(b, at, (m) => m.path === "/routing" && m.ready);
    expect(routing).toMatchObject({ path: "/routing", ready: true });
    await click("a.brand");
    expect((await until(b, at, (m) => m.path === "/" && m.ready)).y).toBe(0);
    if (answers) expect(lost).toHaveLength(6); // all six steps above
    await expect(leavePage(b, `document.querySelector('a.gone').click()`)).rejects.toThrow("page threw: TypeError"); // a link that is not there
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);


test.skipIf(!chrome)("backfilled vendor cards render recorded and projected history at desktop and phone widths", async () => {
  const b = shared, server = serveOverview(true), metrics:any[] = [];
  try {
    // The default view is the usual week. These fixture vendors serve no usual-week line, so their cards draw only the
    // recorded line and say why: never a flat or borrowed prediction.
    await b.send("Emulation.setDeviceMetricsOverride",{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    await b.goto(`http://127.0.0.1:${server.port}/`);
    const usual = await until(b, `document.querySelector('#limits article.lab[data-lab=codex] svg.chart path') ? JSON.stringify({
      text: document.querySelector('#limits article.lab[data-lab=codex]').innerText,
      predicted: document.querySelectorAll('#limits article.lab[data-lab=codex] path[stroke-dasharray]').length }) : "{}"`, (x) => !!x.text);
    expect(usual.predicted).toBe(0);
    expect(usual.text).toContain("No prediction yet");
    expect(usual.text).not.toContain("Projected at the last");
    // Recent pace stays as the second view.
    for (const width of [1440,390]) {
      await b.send("Emulation.setDeviceMetricsOverride",{width,height:1000,deviceScaleFactor:1,mobile:false});
      await b.goto(`http://127.0.0.1:${server.port}/?forecast=pace`);
      await until(b, `JSON.stringify({ ok: !!document.querySelector('#limits article.lab[data-lab=codex] svg.chart') })`, (m) => m.ok);
      for (const id of ["codex","cursor"]) {
        await b.evaluate(`document.querySelector('.tab[data-lab=${id}]').click()`);
        const card = `document.querySelector('#limits article.lab[data-lab=${id}]')`;
        if (process.env.D2_SHOTS) {
          const r=JSON.parse(await b.evaluate(`JSON.stringify(${card}.getBoundingClientRect())`));
          const shot=await b.send("Page.captureScreenshot",{format:"png",captureBeyondViewport:true,
            clip:{x:0,y:r.y,width,height:r.height,scale:1}});
          await Bun.write(join(process.env.D2_SHOTS,`vendor-${id}-${width}.png`),Buffer.from(shot.data,"base64"));
        }
        const m=JSON.parse(await b.evaluate(`JSON.stringify({text:${card}.innerText,
          projected:${card}.querySelectorAll('path[stroke-dasharray]').length,
          scroll:document.documentElement.scrollWidth,width:innerWidth})`));
        metrics.push(m);
      }
    }
    for (const m of metrics) {
      expect(m.text).toContain("1%/h");
      expect(m.text).not.toContain("Pool empty\nUnknown");
      expect(m.projected).toBeGreaterThan(0);
      expect(m.scroll).toBeLessThanOrEqual(m.width);
    }
  } finally {await b.send("Page.navigate",{url:"about:blank"});server.stop(true);}
},30000);

for (const variant of ["fresh", "stale", "partial", "legacy", "hand", "hand-aged"] as const) {
  test.skipIf(!chrome)(`Antigravity ${variant} quota at desktop and phone widths`, async () => {
    const iso = (hours: number) => new Date(now + hours * HOUR_MS).toISOString();
    const windows = [{id:"gemini",pct:0,window:"5h",resets_at:null},
      {id:"other",pct:38,window:"7d",resets_at:iso(50)}];
    const fresh = {pct:38,window:"7d",observed_at:iso(0),resets_at:iso(50),windows};
    const stale = {pct:100,window:"7d",observed_at:iso(-6),resets_at:iso(50),
      stale:true, stale_reason:"Source marked this reading stale"};
    const partial = {...fresh, windows:[windows[0],{...windows[1],resets_at:iso(-1)}]};
    const legacy = {...fresh, windows:[]};
    const handReading = { read_at: iso(variant === "hand-aged" ? -8 * 24 : -6), pools: {
      gemini: { weekly_left: 100, five_hour_left: 100 },
      other: { weekly_left: 50, five_hour_left: 30, weekly_resets_at: iso(variant === "hand-aged" ? -1 : 85) },
    } };
    let failure: "throw" | "snapshot" | null = variant === "hand" ? "snapshot" : null;
    const snapshot = {fresh,stale,partial,legacy,hand:stale,"hand-aged":stale}[variant];
    const manual = variant === "hand" || variant === "hand-aged";
    const server = serveOverview(true, snapshot, () => failure, manual || variant === "fresh" ? handReading : undefined), b = shared;
    const results = [];
    try {
      for (const width of [1440,390]) {
        await b.send("Emulation.setDeviceMetricsOverride",{width,height:900,deviceScaleFactor:1,mobile:false});
        await b.goto(`http://127.0.0.1:${server.port}/`);
        const card = "document.querySelector('#limits article.lab[data-lab=antigravity]')";
        const word = {fresh:"62%",stale:"his reading stale",partial:"100%",legacy:"62%",
          hand:"Read by hand","hand-aged":"Reset since the last hand reading"}[variant];
        await until(b, `JSON.stringify({ text: ${card}?.innerText })`, (m) => m.text?.includes(word));
        await b.evaluate("document.querySelector('.tab[data-lab=antigravity]').click()");
        const view = JSON.parse(await b.evaluate(`JSON.stringify({text:${card}.innerText,
          hand:${card}.classList.contains('hand-reading'),
          meta:document.querySelector('#top-meta').innerText,
          resetColor:${card}.querySelector('.stats dd') && getComputedStyle(${card}.querySelector('.stats dd')).color,
          figureColor:${card}.querySelector('.big') && getComputedStyle(${card}.querySelector('.big')).color,
          left:[...${card}.querySelectorAll('.vendor-pool .big')].map(x=>x.innerText),
          resets:[...${card}.querySelectorAll('.vendor-pool .stats dt')].filter(x=>x.innerText==='Resets').map(x=>x.nextElementSibling.innerText),
          rect:${card}.getBoundingClientRect().toJSON(),scroll:document.documentElement.scrollWidth,width:innerWidth})`));
        if (process.env.D2_SHOTS) {
          const shot = await b.send("Page.captureScreenshot",{format:"png",captureBeyondViewport:true,
            clip:{x:0,y:view.rect.y,width,height:view.rect.height,scale:1}});
          await Bun.write(join(process.env.D2_SHOTS,`antigravity-${variant}-${width}.png`),Buffer.from(shot.data,"base64"));
        }
        results.push(view);
      }
      if (variant === "fresh" || variant === "legacy") {
        failure = variant === "fresh" ? "throw" : "snapshot";
        await b.evaluate("document.querySelector('#refresh-now').click()");
        await until(b, `JSON.stringify({ busy: document.querySelector('#refresh-now').getAttribute('aria-busy') })`, (m) => m.busy !== "true");
        const failed = await b.evaluate("document.querySelector('#limits .lab[data-lab=antigravity]').innerText");
        expect(failed).toMatch(/Last read \d\d:\d\d/);
        expect(failed).toContain("62%");
      }
      for (const view of results) {
        expect(view.scroll).toBeLessThanOrEqual(view.width);
        if (manual) {
          expect(view.hand).toBe(true);
          expect(view.text).toMatch(/Read by hand, \w{3} \d{1,2} \w{3} \d\d:\d\d/);
          expect(view.text).toContain("Gemini models");
          expect(view.text).toContain("Claude and GPT models");
          expect(view.left).toEqual(variant === "hand" ? ["100%","50%"] : []);
          if (variant === "hand") {
            expect(view.meta).toMatch(/ · 2 loaded$/);
            expect(view.text).toMatch(/50%\s+left \(weekly\)/);
            expect(view.text.match(/5-hour window reset since the last hand reading/g)).toHaveLength(1);
            expect(view.text).not.toContain("Time unknown");
            expect(view.resetColor).toBe(view.figureColor);
          } else {
            expect(view.text).toContain("8 d ago");
            expect(view.text.match(/Reset since the last hand reading/g)).toHaveLength(2);
          }
        } else if (variant === "fresh") {
          expect(view.text).not.toContain("Read by hand");
          expect(view.text).toContain("Gemini models");
          expect(view.text).toContain("Claude and GPT models");
          expect(view.text).toMatch(/100%\s+left/);
          expect(view.left).toEqual(["100%","62%"]);
          // Each pool shows both named windows; each tile carries its own reset (or why there is none), so the
          // transfer's two windows are never merged into one pool line.
          expect(view.text).toMatch(/Gemini models\s+Weekly\s+No reading of this window yet\s+Five-hour\s+100%\s+left\s+T3 Code read \d\d:\d\d · Quota available/);
          expect(view.text).toMatch(/Claude and GPT models\s+Weekly\s+62%\s+left\s+T3 Code read \d\d:\d\d · refreshes \w{3} \d{1,2} \w{3}, \d\d:\d\d · in 2 d 2 h\s+Five-hour\s+No reading of this window yet/);
        } else if (variant === "partial") {
          expect(view.text).toMatch(/100%\s+left/);
          // The window past its reset says so, and the pool's 5-hour window the transfer lacks says it has no reading.
          expect(view.text).toMatch(/Claude and GPT models[\s\S]+Refreshed[\s\S]+the next read shows it/);
          expect(view.text).toMatch(/Claude and GPT models[\s\S]+No reading of this window yet/);
          expect(view.text).not.toContain("62%");
        } else if (variant === "legacy") {
          expect(view.left).toEqual([]);
          expect(view.text).toContain("62%");
          expect(view.text).not.toContain("No reading");
        } else {
          expect(view.text).toMatch(/No reading since .+; source marked this reading stale/);
          expect(view.text.match(/No reading/g)).toHaveLength(1);
          expect(view.text).not.toContain("0%");
          expect(view.text).not.toContain("Resets");
        }
      }
    } finally {
      await b.send("Page.navigate",{url:"about:blank"});
      server.stop(true);
    }
  },30_000);
}

// The Antigravity card reads agy usage --json and falls back to the hand reading.
for (const variant of ["agy", "agy-old", "agy-weekly-out", "agy-unreported"] as const) {
  test.skipIf(!chrome)(`Antigravity ${variant}: automatic limits at desktop and phone widths`, async () => {
    const at = (h: number) => new Date(now + h * HOUR_MS).toISOString();
    const read = variant === "agy-old" ? -45 / 60 : -4 / 60;
    const hours = Math.floor(now / HOUR_MS) * HOUR_MS;
    const weekly = Array.from({ length: 30 }, (_, i) => {
      const t = new Date(hours - (30 - i) * HOUR_MS + 1800_000).toISOString();
      return { hour: new Date(hours - (30 - i) * HOUR_MS).toISOString(), read_at: t, pct: 12 + i * 0.5, window: "7d", reset_at: at(150) };
    });
    const agy = { read_at: at(read), attempted_at: at(read), last_error: null, pools: [
      { id: "gemini", label: "Gemini models", models: ["Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen", "Orchestrator (Neon)", "Orchestrator (Carbon)", "Orchestrator (Argon)"],
        weekly: { left_pct: 72.62, refreshes_at: at(150) }, five_hour: { left_pct: 96.1, refreshes_at: at(4.85) } },
      { id: "other", label: "Claude and GPT models", models: ["Claude Opus 5.5", "Claude Sonnet 5.5"],
        weekly: variant === "agy-weekly-out" ? { left_pct: 0, refreshes_at: at(64.7) } : { left_pct: 50, refreshes_at: at(67.8) },
        five_hour: variant === "agy-weekly-out" ? { left_pct: null, refreshes_at: null, off: "weekly" }
          : { left_pct: variant === "agy-unreported" ? null : 100, refreshes_at: null } }],
      history: { gemini: { weekly, five_hour: [] }, other: { weekly: [], five_hour: [] } } };
    const handReading = { read_at: at(-18), pools: { gemini: { weekly_left: 100, five_hour_left: 100 }, other: { weekly_left: 50, five_hour_left: 100 } } };
    const server = serveOverview(true, undefined, () => null, handReading, agy), b = shared;
    const unreported = [];
    try {
      for (const width of [1440, 390]) {
        await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
        await b.goto(`http://127.0.0.1:${server.port}/`);
        const card = "document.querySelector('#limits article.lab[data-lab=antigravity]')";
        const word = "read automatically";
        await until(b, `JSON.stringify({ text: ${card}?.innerText })`, (m) => m.text?.includes(word));
        await b.evaluate("document.querySelector('.tab[data-lab=antigravity]').click()");
        const view = JSON.parse(await b.evaluate(`JSON.stringify({text:${card}.innerText,
          left:[...${card}.querySelectorAll('.agy-meter .big')].map(x=>x.innerText),
          off:[...${card}.querySelectorAll('.agy-meter.off')].map(x=>({text:x.innerText.replace(/\\s+/g,' '),bars:x.querySelectorAll('.agy-bar').length})),
          bars:[...${card}.querySelectorAll('.agy-bar i')].map(x=>Math.round(x.getBoundingClientRect().width / x.parentElement.getBoundingClientRect().width * 1000) / 10),
          charts:${card}.querySelectorAll('.chart-wrap svg path').length,
          clocks:[...${card}.querySelectorAll('.agy-when svg')].map(x=>x.getBoundingClientRect().height),
          rect:${card}.getBoundingClientRect().toJSON(),scroll:document.documentElement.scrollWidth,width:innerWidth})`));
        if (process.env.D2_SHOTS) {
          const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
            clip: { x: 0, y: view.rect.y, width, height: view.rect.height, scale: 1 } });
          await Bun.write(join(process.env.D2_SHOTS, `antigravity-${variant}-${width}.png`), Buffer.from(shot.data, "base64"));
        }
        expect(view.scroll).toBeLessThanOrEqual(view.width);
        if (variant === "agy") {
          expect(view.text).toMatch(/read automatically \d\d:\d\d/);
          expect(view.text).not.toContain("Read by hand");
          expect(view.left).toEqual(["72.6%", "96.1%", "50%", "100%"]);
          expect(view.bars).toEqual([72.6, 96.1, 50, 100]);
          expect(view.text).toContain("Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon)");
          expect(view.text).toMatch(/refreshes \w{3} \d{1,2} \w{3}, \d\d:\d\d · in 6 d 6 h/);
          expect(view.text).toMatch(/refreshes \w{3} \d{1,2} \w{3}, \d\d:\d\d · in 4 h 5\d min/);
          expect(view.text).toContain("Quota available");
          expect(view.text).not.toContain("No reading");
          expect(view.charts).toBeGreaterThan(0); // Gemini has 30 h of recorded weekly readings
          expect(view.text).toMatch(/Gemini models[\s\S]+Claude and GPT models/);
          // agy's two windows are each pool's tiles; no Fable tile or "Claude only" filler.
          expect(view.text).toMatch(/Weekly[\s\S]+Five-hour/);
          expect(view.text).not.toMatch(/Fable|Claude only/);
        } else if (variant === "agy-weekly-out") {
          expect(view.text).not.toContain("Read by hand");
          expect(view.left).toEqual(["72.6%", "96.1%", "0%"]); // both pools stay; the off meter has no figure
          expect(view.bars).toEqual([72.6, 96.1, 0]);
          expect(view.off).toEqual([{ text: "Five-hour Off until the weekly limit refreshes", bars: 0 }]); // no empty bar
          expect(view.text).toMatch(/refreshes \w{3} \d{1,2} \w{3}, \d\d:\d\d · in 2 d 1[67] h/);
          expect(view.text).toMatch(/Gemini models[\s\S]+Claude and GPT models/);
          // R-267 MF1: never that the off meter "refreshed".
          expect(view.text).not.toContain("Not read since its refresh");
        } else if (variant === "agy-unreported") {
          unreported.push(view);
        } else {
          // Owner correction: an old read keeps both windows of both pools, each saying how old it is.
          expect(view.text).toMatch(/read automatically \d\d:\d\d, (4[5-9]|5\d) min ago/); // a loaded runner can render a minute later
          expect(view.text).not.toContain("Read by hand");
          expect(view.left).toEqual(["72.6%", "96.1%", "50%", "100%"]);
          expect(view.text.match(/read (4[5-9]|5\d) min ago · /g)).toHaveLength(4);
          // Each aged tile's clock is an inline 13 px mark, never an unsized icon filling the tile.
          expect(view.clocks).toHaveLength(4);
          for (const h of view.clocks) expect(h).toBeLessThanOrEqual(16);
        }
      }
      for (const view of unreported) {
        expect(view.left).toEqual(["72.6%", "96.1%", "50%"]);
        expect(view.off).toEqual([{ text: "Five-hour Not reported", bars: 0 }]);
        expect(view.text).toContain("Not reported");
        expect(view.text).not.toContain("Not read since its refresh");
      }
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);
}

// R-265 nits 5 and 6: a span click while another span's read is out. The page's own fetch is held behind a latch, so
// the order is forced (no sleep-and-hope): the first read settles (fails, or comes back as a refresh-failed fallback)
// while the later pick is still pending, and the later pick must win.
const HOLD = (match: string, stale = false) => `(() => {
  const real = window.fetch; window.__held = [];
  window.fetch = (u, o) => String(u).includes(${JSON.stringify(match)}) ? new Promise((res, rej) => window.__held.push({ u: String(u),
    reply: body => res(Response.json(body)),
    go: () => real(u, { ...o, signal: undefined }).then(r => ${stale} && new Headers(o.headers).has("X-Tokenlayer-Refresh")
      ? r.text().then(t => new Response(t, { status: 200, headers: { "Content-Type": "application/json",
      "X-Tokenlayer-Data-Stale": "refresh-failed" } })) : r).then(res, rej),
    fail: () => rej(new Error("held read failed")) })) : real(u, o);
  return true; })()`;

const THREAD_VIEW = `JSON.stringify({
  pressed: document.querySelector('#threads-window [aria-pressed=true]')?.dataset.window,
  sub: document.querySelector('#threads-sub').textContent,
  rows: document.querySelector('#threads-rows').innerText,
  opacity: getComputedStyle(document.querySelector('#threads-rows')).opacity,
  busy: document.querySelector('#threads-rows').getAttribute('aria-busy'),
  status: document.querySelector('#threads-feedback [role=status]')?.textContent ?? '',
  back: document.querySelector('#threads-feedback button:not([hidden])')?.textContent ?? '',
  top: document.querySelector('#threads-rows').getBoundingClientRect().top
})`;

async function openHeldThreads(width = 1440) {
  const { server } = serveRouting();
  try {
    await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 760 });
    await shared.goto(`http://127.0.0.1:${server.port}/routing`);
    await until(shared, `JSON.stringify({ ok: !!(${READY}) })`, (m) => m.ok);
    await shared.evaluate(HOLD("/api/sessions"));
    return server;
  } catch (error) {
    server.stop(true);
    throw error;
  }
}

const clickThreads = (span: string) => shared.evaluate(`document.querySelector('#threads-window [data-window="${span}"]').click(); ${THREAD_VIEW}`).then(JSON.parse);
const threadReply = (index: number, title: string) => shared.evaluate(`window.__held[${index}].reply(${JSON.stringify({
  window: "24h", rows: Array.from({ length: 5 }, (_, i) => ({
    tokens: (24 - i) * 1e6, requests: 24 - i, name: { title: i ? `Example conversation ${i}` : title },
  })),
})}); true`);

test.skipIf(!chrome)("Top threads changes the tab immediately and keeps the old rows and caption together while loading", async () => {
  for (const width of process.env.SPAN_SHOTS ? [1440, 390] : [1440]) {
    const server = await openHeldThreads(width);
    try {
      const shot = async (phase: string) => {
        if (!process.env.SPAN_SHOTS) return;
        const { data } = await shared.send("Page.captureScreenshot", { format: "png" });
        writeFileSync(join(process.env.SPAN_SHOTS, `${phase}-${width}.png`), Buffer.from(data, "base64"));
      };
      await shared.evaluate(`document.querySelector('#threads').scrollIntoView(); true`);
      const before = JSON.parse(await shared.evaluate(THREAD_VIEW));
      await shot("01-before");
      const pending = await clickThreads("24h");
      await shot("02-loading");
      expect(pending).toMatchObject({ pressed: "24h", busy: "true", sub: before.sub, rows: before.rows, top: before.top });
      expect(pending.sub).toContain("last 3 hours");
      expect(pending.status).toContain("Loading 24 h");
      expect(Number(pending.opacity)).toBeLessThan(1);
      await threadReply(0, "24 hour fixture");
      const loaded = await until(shared, THREAD_VIEW, (m) => m.rows.includes("24 hour fixture"));
      expect(loaded).toMatchObject({ pressed: "24h", busy: null, opacity: "1", status: "" });
      expect(loaded.sub).toContain("last 24 hours");
      await shot("03-loaded");
    } finally {
      await shared.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }
}, 30_000);

test.skipIf(!chrome)("Top threads drops an obsolete response even after picking the same span again", async () => {
  const server = await openHeldThreads();
  try {
    await clickThreads("24h");
    await clickThreads("3h");
    await clickThreads("24h");
    const latest = await shared.evaluate("window.__held.length - 1");
    await threadReply(latest, "Newest 24 hour result");
    await until(shared, THREAD_VIEW, (m) => m.rows.includes("Newest 24 hour result"));
    await threadReply(0, "Obsolete 24 hour result");
    // Flush the response's promise chain and a paint before reading the rows.
    await shared.send("Runtime.evaluate", { expression: "new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))", awaitPromise: true });
    const shown = JSON.parse(await shared.evaluate(THREAD_VIEW));
    expect(shown.rows).toContain("Newest 24 hour result");
    expect(shown.rows).not.toContain("Obsolete 24 hour result");
    expect(shown.sub).toContain("last 24 hours");
  } finally {
    await shared.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);

test.skipIf(!chrome)("Top threads offers the previous span on a slow or failed read", async () => {
  const server = await openHeldThreads();
  try {
    const before = JSON.parse(await shared.evaluate(THREAD_VIEW));
    await clickThreads("24h");
    // Let the slow timer fire with the fetch still unresolved.
    const slow = await until(shared, THREAD_VIEW, (m) => m.status.includes("taking longer"));
    expect(slow).toMatchObject({ pressed: "24h", back: "Back to 3 h", rows: before.rows, sub: before.sub, top: before.top });
    await shared.evaluate("window.__held[0].fail(); true");
    const failed = await until(shared, THREAD_VIEW, (m) => m.status.includes("Could not load"));
    expect(failed).toMatchObject({ pressed: "24h", back: "Back to 3 h", busy: null, rows: before.rows, sub: before.sub, top: before.top });
    await shared.evaluate("document.querySelector('#threads-feedback button').click(); true");
    expect(JSON.parse(await shared.evaluate(THREAD_VIEW))).toEqual(before);
    expect(await shared.evaluate("window.__held.length")).toBe(1);
    expect(await shared.evaluate("document.activeElement.dataset.window")).toBe("3h");
  } finally {
    await shared.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);

test.skipIf(!chrome)("Routing: a span read that fails after a later pick does not undo the later pick", async () => {
  const { server } = serveRouting();
  const b = shared;
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.goto(`http://127.0.0.1:${server.port}/routing`);
    await until(b, `JSON.stringify({ ok: !!(${READY}) })`, (m) => m.ok);
    await b.evaluate(HOLD("metrics?window="));
    await b.evaluate(`document.querySelector('#traffic-span [data-span="30d"]').click(); document.querySelector('#traffic-span [data-span="7d"]').click(); true`);
    expect((await until(b, `JSON.stringify({ n: window.__held.length })`, (m) => m.n === 2)).n).toBe(2);
    await b.evaluate(`window.__held[0].fail(); true`); // the 30 d read fails while the 7 d one is still out
    await Bun.sleep(50);
    await b.evaluate(`window.__held[1].go(); true`);
    const PICK = `JSON.stringify({ pressed: document.querySelector('#traffic-span [aria-pressed=true]')?.dataset.span, search: location.search,
      title: document.querySelector('#traffic-h').textContent, busy: document.querySelector('#traffic-rows').hasAttribute('aria-busy') })`;
    const m = await until(b, PICK, (x) => x.title.includes("7 days") && !x.busy);
    expect(m).toEqual({ pressed: "7d", search: "?span=7d", title: "Tokens per 6 hours, last 7 days", busy: false });
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);

test.skipIf(!chrome)("Agents: a span picked while a read comes back refresh-failed is still read and shown", async () => {
  const server = serveOverview();
  const b = shared;
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.goto(`http://127.0.0.1:${server.port}/agents`);
    await until(b, `JSON.stringify({ ok: !!document.querySelector('#macs article.mac') && !document.querySelector('#refresh-now[aria-busy]') })`, (m) => m.ok);
    await b.evaluate(HOLD("/api/overview", true));
    await b.evaluate(`document.querySelector('#refresh-now').click(); true`); // a 7 d read goes out and is held
    expect((await until(b, `JSON.stringify({ n: window.__held.length })`, (m) => m.n === 1)).n).toBe(1);
    await b.evaluate(`document.querySelector('#agents-span [data-value="30d"]').click(); true`);
    const PICK = `JSON.stringify({ pressed: document.querySelector('#agents-span [aria-pressed=true]')?.dataset.value, search: location.search,
      busy: document.querySelector('#macs').hasAttribute('aria-busy'), cap: document.querySelector('#macs .bars-cap')?.textContent ?? "",
      asked: window.__held.slice(1).map(h => new URL(h.u, location.href).searchParams.get('agents')) })`;
    // The 30 d read starts while the earlier refresh is still held. Its stale fallback cannot replace the old caption.
    const asked = await until(b, PICK, (x) => x.asked.includes("30d"));
    expect(asked.asked).toContain("30d");
    expect(asked).toMatchObject({ pressed: "30d", busy: true, cap: expect.stringContaining("last 7 days") });
    await b.evaluate(`window.__held[0].go(); true`); // comes back as a refresh-failed fallback for 7 d
    await b.evaluate(`window.__held.slice(1).forEach(h => h.go()); true`);
    const m = await until(b, PICK, (x) => !x.busy && x.cap.includes("30 days"));
    expect({ pressed: m.pressed, search: m.search, busy: m.busy }).toEqual({ pressed: "30d", search: "?span=30d", busy: false });
    expect(m.cap).toContain("last 30 days");
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);

// #295 round one (independent reviewer reproductions, kept as regressions).
for (const width of [390, 1440])
  test.skipIf(!chrome)(`a selected account that disappears on refresh falls back to the pool, focused and announced, at ${width}px`, async () => {
    let removed: string[] = [];
    const server = serveOverview(false, undefined, () => null, undefined, null, {}, { removed: () => removed });
    const { identifier } = await shared.send("Page.addScriptToEvaluateOnNewDocument", { source: `
      const si = window.setInterval.bind(window);
      window.setInterval = (fn, delay, ...args) => { if (delay === 60000) window.tickUsageRefresh = fn; return si(fn, delay, ...args); };` });
    try {
      await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await shared.goto(`http://127.0.0.1:${server.port}/`);
      await until(shared, `${CLAUDE}?.querySelector('.acct-switch') ? ${CLAUDE_VIEW} : "{}"`, (m) => m.pressed?.length === 3);
      await shared.evaluate(`${CLAUDE}.querySelector('.chip[data-acct=pool]').focus(); true`);
      await keyPress(shared, "Tab", 9);
      await keyPress(shared, "Enter", 13);
      const selected = await until(shared, CLAUDE_VIEW, (m) => m.pressed?.[1] === "true");
      expect(selected.focus).toBe(`acct:${labelHash("a")}`);
      removed = ["a"];
      await shared.evaluate("window.tickUsageRefresh(); true");
      const gone = await until(shared, CLAUDE_VIEW, (m) => m.pressed?.length === 2);
      expect(gone.pressed).toEqual(["true", "false"]);
      expect(gone.focus).toBe("acct:pool");
      expect(gone.announce).toBe("That account is no longer listed. Showing all Claude accounts together.");
      expect(gone.text).not.toContain("1.8 pts");
    } finally {
      await shared.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await shared.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 30_000);

test.skipIf(!chrome)("a selected account card shows its own Fable forecast and dated error", async () => {
  const inject = (body: any) => {
    const a = body.forecast.accounts.find((x: any) => x.credential === labelHash("a"));
    a.fable = { ...a.weekly, measured: { ...a.weekly.measured, horizons: { ...a.weekly.measured.horizons,
      "6h": { ...a.weekly.measured.horizons["6h"], mae: 43.7 } } } };
  };
  const server = serveOverview(false, undefined, () => null, undefined, null, {}, { inject });
  try {
    await shared.goto(`http://127.0.0.1:${server.port}/`);
    await until(shared, `${CLAUDE}?.querySelector('.acct-switch') ? ${CLAUDE_VIEW} : "{}"`, (m) => m.pressed?.length === 3);
    await shared.evaluate(`${CLAUDE}.querySelectorAll('.acct-switch .chip')[1].click(); true`);
    const view = await until(shared, CLAUDE_VIEW, (m) => m.pressed?.[1] === "true");
    expect(view.text).toContain("Fable weekly limit");
    expect(view.text.includes("43.7 pts")).toBe(true);
  } finally { await shared.send("Page.navigate", { url: "about:blank" }); server.stop(true); }
}, 30_000);

test.skipIf(!chrome)("a binding window rebound in the browser never borrows the expired window's forecast or error", async () => {
  const stamp = Date.now(), reset = stamp - 1_000, observed = stamp - 60_000;
  const future = new Date(stamp + 6 * 24 * 3600_000).toISOString();
  const h6 = { n: 15, mae: 43.7, thin: true, completed_cycles: 1 };
  const server = serveOverview(true, undefined, () => null, undefined, null, { codex: {
    pct: 95, window: "5h", observed_at: new Date(observed).toISOString(), resets_at: new Date(reset).toISOString(),
    windows: [{ pct: 95, window: "5h", resets_at: new Date(reset).toISOString() },
      { pct: 30, window: "7d", resets_at: future }],
    forecast: { points: [{ t: observed, v: 95 }, { t: reset, v: 96 }], stop: { at: reset, why: "reset" },
      weeks: { min: 2, max: 2 }, history_days: 21,
      measured: { scored_at: new Date(stamp - 2 * 24 * 3600_000).toISOString(), qualified: false, horizons: { "6h": h6 } } }
  } });
  try {
    await shared.goto(`http://127.0.0.1:${server.port}/`);
    const v = await until(shared, `JSON.stringify({text: document.querySelector('#limits article[data-lab=codex]')?.innerText})`, (m) => m.text?.includes("70%"));
    expect(v.text).toContain("70%");
    expect(v.text).toContain("inferred from reset");
    expect(v.text.includes("43.7 pts")).toBe(false);
  } finally { await shared.send("Page.navigate", { url: "about:blank" }); server.stop(true); }
}, 30_000);

test.skipIf(!chrome)("Antigravity shows the five-hour meter's own forecast and dated error", async () => {
  const t = Date.now(), read = t - 120_000, h = 3600_000;
  const iso = (at: number) => new Date(at).toISOString();
  const stamp = (pct: number, window: string, t: number) => ({
    hour: iso(t), read_at: iso(t), pct, window, reset_at: iso(read + (window === "5h" ? 3 : 100) * h)
  });
  const f = (v: number, error: number) => ({ points: [{ t: read, v }, { t: read + 2*h, v: v + 10 }],
    stop: { at: read + 2*h, why: "support" }, weeks: { min: 2, max: 2 }, history_days: 21,
    measured: { scored_at: iso(t - 2 * 24 * h), qualified: false, horizons: { "6h": { mae: error, n: 33, completed_cycles: 2 } } } });
  const q = { read_at: iso(read), attempted_at: iso(read), pools: [{ id: "gemini", models: [],
    weekly: { left_pct: 70, refreshes_at: iso(read + 100*h) }, five_hour: { left_pct: 50, refreshes_at: iso(read + 3*h) } }],
    history: { gemini: { weekly: [stamp(20,"7d",read - 2*h), stamp(30,"7d",read - h)],
      five_hour: [stamp(40,"5h",read - 2*h), stamp(50,"5h",read - h)] } },
    forecast: { gemini: { weekly: f(30, 2), five_hour: { ...f(50, 43.7), points: [{ t: read, v: 50 }, { t: read + 3*h, v: 60 }], stop: { at: read + 3*h, why: "reset" },
      measured: { ...f(50, 43.7).measured, horizons: { reset: { mae: 43.7, n: 33, completed_cycles: 2 } } } } } } };
  const server = serveOverview(true, undefined, () => null, undefined, q);
  try {
    await shared.goto(`http://127.0.0.1:${server.port}/`);
    const v = await until(shared, `JSON.stringify({ text: document.querySelector('article[data-lab=antigravity] .agy-pool')?.innerText })`,
      (m) => m.text?.includes("50%"));
    expect(v.text).toContain("Five-hour");
    expect(v.text).toContain("off by 2 pts");
    expect(v.text.includes("at the reset: off by 43.7 pts")).toBe(true);
  } finally { await shared.send("Page.navigate", { url: "about:blank" }); server.stop(true); }
}, 30_000);

test.skipIf(!chrome)("after the browser rebinds Codex to its weekly window, the card shows the weekly window's own line and error", async () => {
  const stamp = Date.now(), H = 3600_000, reset = stamp - 1_000, observed = stamp - 60_000, iso = (t: number) => new Date(t).toISOString();
  const f = (v: number, mae: number, until: number) => ({ points: [{ t: observed, v }, { t: until, v: v + 4 }], stop: { at: until, why: "support" },
    weeks: { min: 2, max: 3 }, history_days: 29, measured: { scored_at: iso(stamp - 2 * 24 * H), qualified: false,
      horizons: { "6h": { n: 90, mae, thin: false, completed_cycles: 3 } } } });
  const server = serveOverview(true, undefined, () => null, undefined, null, { codex: {
    pct: 95, window: "5h", observed_at: iso(observed), resets_at: iso(reset),
    windows: [{ pct: 95, window: "5h", resets_at: iso(reset) }, { pct: 30, window: "7d", resets_at: iso(stamp + 6 * 24 * H) }],
    forecasts: { "5h": f(95, 43.7, reset), "7d": f(30, 2.1, stamp + 8 * H) } } });
  try {
    await shared.goto(`http://127.0.0.1:${server.port}/`);
    const v = await until(shared, `JSON.stringify({text: document.querySelector('#limits article[data-lab=codex]')?.innerText})`, (m) => m.text?.includes("70%"));
    expect(v.text).toContain("Usual week, weekly limit");
    expect(v.text).toContain("6 h ahead: off by 2.1 pts on average");
    expect(v.text.includes("43.7")).toBe(false);
    // The expired 5-hour window is full by inference; it still cannot borrow another window's forecast.
    expect(v.text).toContain("Usual week, 5-hour limit");
    expect(v.text).toContain("inferred from reset");
    expect(v.text).toContain("Only the tightest limit's readings are recorded");
  } finally { await shared.send("Page.navigate", { url: "about:blank" }); server.stop(true); }
}, 30_000);

// #300 lead verification: Grok Build's allowances are all 30 days long. When the binding one ("Grok, Composer & Auto")
// resets, the page rebinds to "All models" (same length, other reset). A served line names the reset it was made for:
// the old allowance's line is not drawn for the new one; a line made for the new one (the server rebound too) is.
for (const width of [1440, 390])
test.skipIf(!chrome)(`Grok Build rebinds between two 30-day allowances: only the shown allowance's line is drawn, at ${width} px`, async () => {
  const stamp = Date.now(), iso = (t: number) => new Date(t).toISOString();
  const oldReset = stamp - 1_000, newReset = stamp + 11 * 24 * HOUR_MS, observed = stamp - 60_000;
  const rough = (until: number) => ({ method: "recent-pace", origin: stamp, points: [{ t: stamp, v: 23 }, { t: until, v: 40 }],
    stop: { at: until, why: "horizon" }, rate_per_hour: 0.07, lookback_hours: 24, span_hours: 20, readings: 120, anchor: "fresh" });
  const abstain = { method: "hour-of-week", points: null, cause: "short-history", reason: "needs two earlier weeks of readings; has 6 days",
    last_at: iso(observed), history_days: 6, hour_weeks: 0, next: "8 more days of readings", measured: { scored_at: null, reason: "this meter was not in the last weekly check" } };
  const grok = (made: number) => ({ cursor: { pct: 60, window: "30d", kind: "monthly", observed_at: iso(observed), resets_at: iso(oldReset),
    windows: [{ id: "totalPercentUsed", kind: "monthly", pct: 23, window: "30d", resets_at: iso(newReset) },
      { id: "autoPercentUsed", kind: "monthly", pct: 60, window: "30d", resets_at: iso(oldReset) },
      { id: "apiPercentUsed", kind: "monthly", pct: 0, window: "30d", resets_at: iso(newReset) }],
    // A day of "All models" readings, as the server records once it binds.
    history: Array.from({ length: 24 }, (_, i) => ({ hour: iso(stamp - (24 - i) * HOUR_MS), read_at: iso(stamp - (24 - i) * HOUR_MS), pct: 21 + i / 12,
      window: "30d", reset_at: iso(newReset) })),
    forecasts: { "30d": { ...abstain, current_reset: iso(made), rough: rough(stamp + 240 * HOUR_MS) } } } });
  const cases = [["rebound", serveOverview(true, undefined, () => null, undefined, null, grok(oldReset))],
    ["matched", serveOverview(true, undefined, () => null, undefined, null, grok(newReset))]] as const;
  const card = `document.querySelector('#limits article[data-lab=cursor]')`;
  try {
    await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 1000, deviceScaleFactor: 1, mobile: width < 600 });
    for (const [name, server] of cases) {
      await shared.goto(`http://127.0.0.1:${server.port}/`);
      const v = await until(shared, `JSON.stringify({ text: ${card}?.innerText, dots: ${card} ? ${card}.querySelectorAll('svg.chart path[stroke-dasharray="0.5 4.5"]').length : -1,
        scroll: document.documentElement.scrollWidth, inner: innerWidth })`, (m) => m.text?.includes("77%"));
      if (process.env.U2_SHOTS) {
        await Bun.sleep(300);
        const r = JSON.parse(await shared.evaluate(`JSON.stringify((() => { const r = ${card}.getBoundingClientRect(); return { x: r.x, y: r.y + scrollY, w: r.width, h: r.height }; })())`));
        const shot = await shared.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: r.x, y: r.y, width: r.w, height: r.h, scale: 1 } });
        await Bun.write(join(process.env.U2_SHOTS, `grok-${name}-${width}.png`), Buffer.from(shot.data, "base64"));
      }
      if (process.env.U2_BASE) continue;
      expect(v.scroll).toBeLessThanOrEqual(v.inner);
      // The page shows "All models" (77% left), never the reset allowance's 40% left.
      expect(v.text).not.toContain("40%\nleft");
      if (name === "rebound") {
        expect(v.dots).toBe(0);
        expect(v.text).toContain("The line was made for another allowance of this length, which has since reset; the next refresh, within a minute, redoes it for this one");
        expect(v.text).not.toContain("Rough estimate");
      } else {
        expect(v.dots).toBe(1);
        expect(v.text).toContain("Rough estimate");
        expect(v.text).not.toContain("another allowance");
      }
    }
  } finally {
    await shared.send("Page.navigate", { url: "about:blank" });
    for (const [, server] of cases) server.stop(true);
  }
}, 30_000);

test.skipIf(!chrome)("a limit whose readings are not recorded says Not tracked; an off Antigravity five-hour limit says Off", async () => {
  const t = Date.now(), h = 3600_000, read = t - 120_000, iso = (x: number) => new Date(x).toISOString();
  const server = serveOverview(true, undefined, () => null, undefined, { read_at: iso(read), attempted_at: iso(read), pools: [{ id: "gemini", models: [],
    weekly: { left_pct: 0, refreshes_at: iso(read + 50 * h) }, five_hour: { left_pct: null, off: "weekly" } }], history: {}, forecast: {} }, { codex: {
    pct: 40, window: "7d", observed_at: iso(t - 60_000), resets_at: iso(t + 50 * h),
    windows: [{ pct: 40, window: "7d", resets_at: iso(t + 50 * h) }, { pct: 10, window: "5h", resets_at: iso(t + 2 * h) }], forecasts: {} } });
  try {
    await shared.goto(`http://127.0.0.1:${server.port}/`);
    const v = await until(shared, `JSON.stringify({ codex: document.querySelector('#limits article[data-lab=codex]')?.innerText,
      agy: document.querySelector('article[data-lab=antigravity] .agy-pool')?.innerText })`, (m) => m.codex?.includes("60%") && !!m.agy);
    expect(v.codex).toContain("Usual week, 5-hour limit");
    expect(v.codex).toContain("Not tracked");
    expect(v.agy).toContain("Usual week, five-hour limit");
    expect(v.agy).toMatch(/Usual week, five-hour limit\s+Off/);
  } finally { await shared.send("Page.navigate", { url: "about:blank" }); server.stop(true); }
}, 30_000);

const ID_CLAUDE = `document.querySelector('#limits article[data-lab=claude]')`;
const ID_VIEW = `JSON.stringify({claudeIdentity:document.querySelector('#limits article[data-lab=claude] .identity-line')?.textContent,text:document.querySelector('#limits').innerText, values:[...document.querySelectorAll('.identity-value')].map(e=>e.textContent),
  html:document.querySelector('#limits').innerHTML, expanded:document.querySelector('.identity-toggle:focus')?.getAttribute('aria-expanded'),
  active:document.activeElement?.dataset.focus, requests:window.__identityRequests||[],overflow:document.documentElement.scrollWidth>innerWidth})`;
for (const width of [390,1440]) test.skipIf(!chrome)(`Identity proof: keyboard reveal/hide, same-account refresh and selected account at ${width}`, async () => {
  const rows=Object.fromEntries(['codex','cursor'].map(id=>[id,{pct:20,observed_at:new Date(now).toISOString(),stale:false,
    windows:[{id:id==='codex'?'primary':'totalPercentUsed',kind:'session',pct:20,window:'5h',resets_at:new Date(now+3600_000).toISOString()}]}]));
  const agy={read_at:new Date(now).toISOString(),attempted_at:new Date(now).toISOString(),last_error:null,
    pools:['gemini','other'].map(id=>({id,label:id==='gemini'?'Gemini models':'Claude and GPT models',models:[],
      weekly:{left_pct:70,refreshes_at:new Date(now+3*86400_000).toISOString()},five_hour:{left_pct:90,refreshes_at:null}}))};
  const server=serveOverview(true,undefined,()=>null,undefined,agy,rows,{identity:true}), b=shared;
  const {identifier}=await b.send('Page.addScriptToEvaluateOnNewDocument',{source:`
    const oldFetch=window.fetch;
    window.__identityRequests=[];
    window.fetch=function(url,options){if(String(url).includes('/api/identity'))window.__identityRequests.push(JSON.parse(options.body));return oldFetch.apply(this,arguments);};
    const interval=window.setInterval;
    window.setInterval=function(fn,ms,...args){if(ms===60000){window.tickUsageRefresh=()=>fn(...args);return -1;}return interval.call(this,fn,ms,...args);};`});
  const capture=async(name:string,id='claude')=>{
    if(!process.env.IDENTITY_SHOTS)return;
    // Even generated addresses are scrubbed from delivered pictures.
    await b.evaluate(`for(const e of document.querySelectorAll('.identity-value')){if(e.textContent){e.dataset.scrubbed='yes';e.textContent='Sign-in shown (scrubbed)';}} true`);
    const box=JSON.parse(await b.evaluate(`JSON.stringify(document.querySelector('#limits article[data-lab=${id}]').getBoundingClientRect())`));
    const {data}=await b.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:box.y+await b.evaluate('scrollY'),width,height:box.height,scale:1}});
    await Bun.write(join(process.env.IDENTITY_SHOTS,`${name}-${width}.png`),Buffer.from(data,'base64'));
  };
  try {
    await b.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<600});
    await b.send('Emulation.setTouchEmulationEnabled',{enabled:width<600});
    await b.goto(`http://127.0.0.1:${server.port}/`);
    await until(b,`${ID_CLAUDE}?.querySelector('.acct-switch')?${ID_VIEW}:'{}'`,x=>x.values);
    expect(await b.evaluate('window.__identityRequests.length')).toBe(0);
    await b.evaluate(`${ID_CLAUDE}.querySelectorAll('.acct-switch button')[1].click(); true`);
    await capture(process.env.IDENTITY_BASE?'before':'after');
    if(process.env.IDENTITY_BASE)for(const id of ['codex','cursor','antigravity'])await capture('before-'+id,id);
    const masked=await b.evaluate(`${ID_CLAUDE}.querySelector('.identity-line').textContent`);
    expect(masked).toMatch(/Account [A-F0-9]{6} · ••••••@••••••/);
    const button=()=>b.evaluate(`${ID_CLAUDE}.querySelector('.identity-toggle')?.focus();true`);
    expect(await b.evaluate(`!!${ID_CLAUDE}.querySelector('.identity-toggle')`)).toBe(true); // fails on base, after capturing it
    expect((JSON.parse(await b.evaluate(ID_VIEW))).html).not.toContain('a@a.invalid');
    await b.evaluate(`(()=>{const real=window.fetch;let held=false;window.fetch=(u,o)=>String(u).includes('/api/identity')&&!held?(held=true,new Promise(res=>{window.releaseIdentity=()=>real(u,o).then(res)})):real(u,o);})();true`);
    await button(); await keyPress(b,'Enter',13);
    await capture('loading');
    expect(await b.evaluate(`${ID_CLAUDE}.querySelector('.identity-toggle').textContent`)).toBe('Hide');
    await b.evaluate('window.releaseIdentity();true');
    const shown=await until(b,ID_VIEW,x=>x.values.includes('a@a.invalid'));
    expect(shown.values).toContain('a@a.invalid');
    expect(await b.evaluate(`${ID_CLAUDE}.querySelector('.identity-toggle').getBoundingClientRect().height`)).toBeGreaterThanOrEqual(width<600?44:30);
    expect(shown.active).toBe('identity:claude'); expect(shown.expanded).toBe('true'); expect(shown.overflow).toBe(false);
    await capture('revealed');
    await keyPress(b,'Escape',27);
    await capture('hidden');
    const hidden=JSON.parse(await b.evaluate(ID_VIEW));
    expect(hidden.values.every((v:string)=>!v)).toBe(true); expect(hidden.active).toBe('identity:claude'); expect(hidden.expanded).toBe('false');
    await keyPress(b,'Space',32); expect((await until(b,ID_VIEW,x=>x.values.includes('a@a.invalid'))).values).toContain('a@a.invalid');
    await keyPress(b,'Space',32); expect((JSON.parse(await b.evaluate(ID_VIEW))).values.every((v:string)=>!v)).toBe(true);
    await keyPress(b,'Enter',13); expect((await until(b,ID_VIEW,x=>x.values.includes('a@a.invalid'))).values).toContain('a@a.invalid');
    // A sort rebuild and a same-account refresh both erase identity. It is fetched afresh on a second reveal.
    await b.evaluate(`window.tickUsageRefresh();true`);
    await until(b,ID_VIEW,x=>x.values.every((v:string)=>!v));
    await b.evaluate(`${ID_CLAUDE}.querySelectorAll('.acct-switch button')[2].click();true`);
    await button(); await keyPress(b,'Enter',13);
    const other=await until(b,ID_VIEW,x=>x.values.includes('b@b.invalid'));
    expect(other.values).toContain('b@b.invalid');
    expect(other.values).not.toContain('a@a.invalid');
    await b.evaluate(`${ID_CLAUDE}.querySelector('.chip[data-acct=pool]').click();true`);
    expect(await b.evaluate(`${ID_CLAUDE}.querySelectorAll('.identity-toggle').length`)).toBe(0);
    // Every provider uses its own route selection; Antigravity's two pools have one unavailable sign-in line.
    for(const id of ['codex','cursor']) {
      await capture(id+'-hidden',id);
      await b.evaluate(`document.querySelector('#limits article[data-lab=${id}] .identity-toggle').click();true`);
      expect((await until(b,ID_VIEW,x=>x.values.includes(id+'@generated.invalid'))).values).toContain(id+'@generated.invalid');
      await capture(id+'-revealed',id);
    }
    await capture('antigravity-unavailable','antigravity');
    expect(await b.evaluate(`document.querySelectorAll('#limits article[data-lab=antigravity] .agy-pool').length`)).toBe(2);
    expect(await b.evaluate(`document.querySelectorAll('#limits article[data-lab=antigravity] .identity-line').length`)).toBe(1);
    expect(await b.evaluate(`document.querySelector('#limits article[data-lab=antigravity] .identity-line').textContent`)).toBe('Antigravity does not report a sign-in email.');
    const requests=await b.evaluate('window.__identityRequests');
    expect(requests.map((r:any)=>r.provider)).toContain('codex'); expect(requests.map((r:any)=>r.provider)).toContain('cursor');
    expect(JSON.stringify(requests)).not.toContain('@');
    await b.evaluate(`${ID_CLAUDE}.querySelectorAll('.acct-switch button')[1].click();true`);
    await b.evaluate(HOLD('/api/identity'));
    await button(); await keyPress(b,'Enter',13);
    await b.evaluate(`window.__held[0].reply({status:'unavailable'});true`);
    const missing=await until(b,ID_VIEW,x=>x.claudeIdentity?.includes('Identity unavailable'));
    expect(missing.claudeIdentity).toContain('Identity unavailable');
    expect(missing.values.every((v:string)=>!v)).toBe(true);
    expect(missing.active).toBe('identity:claude');
    await capture('claude-unavailable');
    expect(await b.evaluate(`Object.values(localStorage).join(' ').includes('@generated.invalid')`)).toBe(false);
    await b.evaluate(`document.querySelector('#limits article[data-lab=codex] .identity-toggle').click();true`);
    await until(b,'JSON.stringify({n:window.__held.length})',x=>x.n>=2);
    await b.evaluate(`window.__held.at(-1).go();true`);
    const expected='codex'+'@generated.invalid';
    const beforeReload=await until(b,ID_VIEW,x=>x.values.includes(expected));
    expect(beforeReload.values.includes(expected)).toBe(true);
    // Reload discards plaintext and does not replay a reveal.
    await b.goto(`http://127.0.0.1:${server.port}/`);
    const reloaded=await until(b,ID_VIEW,x=>x.text.includes('Account AAAAAA'));
    expect(reloaded.values.every((v:string)=>!v)).toBe(true);
    expect(await b.evaluate('window.__identityRequests.length')).toBe(0);
  } finally {
    await b.send('Page.removeScriptToEvaluateOnNewDocument',{identifier}); await b.send('Page.navigate',{url:'about:blank'}); server.stop(true);
  }
},30000);

for (const width of [390,1440]) test.skipIf(!chrome)(`Identity race: cancelled reveal cannot cross accounts, hide or refresh at ${width}`,async()=>{
  const server=serveOverview(true,undefined,()=>null,undefined,null,{}, {identity:true}),b=shared;
  try {
    await b.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<600});
    await b.send('Emulation.setTouchEmulationEnabled',{enabled:width<600});
    await b.goto(`http://127.0.0.1:${server.port}/`);
    await until(b,`${ID_CLAUDE}?.querySelector('.acct-switch')?${ID_VIEW}:'{}'`,x=>x.values);
    await b.evaluate(HOLD('/api/identity'));
    await b.evaluate(`${ID_CLAUDE}.querySelectorAll('.acct-switch button')[1].click();${ID_CLAUDE}.querySelector('.identity-toggle').click();true`);
    await until(b,'JSON.stringify({n:window.__held.length})',x=>x.n===1);
    await b.evaluate(`${ID_CLAUDE}.querySelectorAll('.acct-switch button')[2].click();window.__held[0].reply({status:'available',email:'late@generated.invalid'});true`);
    await b.send('Runtime.evaluate',{expression:'new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))',awaitPromise:true});
    expect((JSON.parse(await b.evaluate(ID_VIEW))).values.every((v:string)=>!v)).toBe(true);
    await b.evaluate(`${ID_CLAUDE}.querySelector('.identity-toggle').click();true`);
    await until(b,'JSON.stringify({n:window.__held.length})',x=>x.n===2);
    await b.evaluate(`${ID_CLAUDE}.querySelector('.identity-toggle').click();window.__held[1].reply({status:'available',email:'late@generated.invalid'});true`);
    await b.send('Runtime.evaluate',{expression:'new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))',awaitPromise:true});
    expect((JSON.parse(await b.evaluate(ID_VIEW))).values.every((v:string)=>!v)).toBe(true);
    // A response after a provider's quota refresh must never reveal into its replacement region.
    await b.evaluate(`document.querySelector('#limits article[data-lab=codex] .identity-toggle').click();document.querySelector('#refresh-now').click();true`);
    await until(b,'JSON.stringify({n:window.__held.length})',x=>x.n===3);
    await b.evaluate(`window.__held[2].reply({status:'available',email:'late@generated.invalid'});true`);
    await b.send('Runtime.evaluate',{expression:'new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))',awaitPromise:true});
    expect((JSON.parse(await b.evaluate(ID_VIEW))).values.every((v:string)=>!v)).toBe(true);
  } finally {await b.send('Page.navigate',{url:'about:blank'});server.stop(true);}
},30000);

// ---------- DB1: one control, one look everywhere (D2 .tl-seg, D2 chart grammar, D1 change 5 page chrome) ----------
// A synthetic week of agents on both Macs, so the charts have a peak and a last bar still filling.
const busyAgents = () => {
  const top = Math.floor(now / 3600_000) * 3600;
  return ["m1", "m4"].flatMap((machine, k) => Array.from({ length: 24 * 7 }, (_, i) => ({ machine, hour: top - (24 * 7 - 1 - i) * 3600,
    agents: Math.round(4 + 3 * Math.sin(i / 4 + k) + (i % 24 > 9 && i % 24 < 20 ? 6 : 0)) + (i === 24 * 5 + 14 - k ? 12 : 0) })));
};
const SPAN_PICKERS = { "/": ["#burn-window", ["1h", "3h", "6h", "24h", "7d"]], "/agents": ["#agents-span", ["7d", "30d"]],
  "/spend": ["#spend-span", ["This week", "Last week", "30d", "90d", "All"]] } as const;
const CHROME = `JSON.stringify((() => {
  const q = (s) => document.querySelector(s), r = (e) => e.getBoundingClientRect();
  const refresh = q('#refresh-now'), updated = q('#updated'), h1 = q('.top h1');
  const segs = [...document.querySelectorAll('.seg.span-seg')].map((g) => {
    const cs = getComputedStyle(g), card = g.closest('.panel, #agents, .wrap'), on = g.querySelector('[aria-pressed=true]');
    return { id: g.id, labels: [...g.querySelectorAll('button')].map((b) => b.textContent), track: cs.backgroundColor,
      edge: cs.boxShadow.includes('inset'), thumb: on && getComputedStyle(on).backgroundColor,
      right: Math.round(r(card).right - parseFloat(getComputedStyle(card).paddingRight) - r(g).right),
      inHead: !!g.closest('.panel-head, .controls') };
  });
  return { updated: updated && updated.textContent, refresh: refresh && refresh.textContent.trim(), name: refresh && refresh.title,
    primary: !!refresh && refresh.classList.contains('primary'), segs,
    row: !!refresh && Math.abs((r(h1).top + r(h1).bottom) / 2 - (r(refresh).top + r(refresh).bottom) / 2) < 14,
    fits: !!refresh && r(refresh).right <= innerWidth && document.documentElement.scrollWidth <= innerWidth };
})())`;
const db1Shot = async (b: typeof shared, name: string) => {
  const dir = process.env.D2_SHOTS;
  if (!dir) return;
  const shot = await b.send("Page.captureScreenshot", { format: "png" });
  await Bun.write(join(dir, name), Buffer.from(shot.data, "base64"));
};
for (const width of [390, 1440])
  test.skipIf(!chrome)(`Claude weekly gaps during a drain backlog at ${width} px`, async () => {
    const server = serveOverview(true, undefined, undefined, undefined, null, {}, { backlog: true });
    const b = shared;
    const capture = async (name: string) => {
      await b.send("Runtime.evaluate", { expression: "Promise.all(document.getElementById('limits').getAnimations().map(a => a.finished))", awaitPromise: true });
      await db1Shot(b, `${name}-${width}.png`);
      return JSON.parse(await b.evaluate(`JSON.stringify({
        labels: [...${CLAUDE}.querySelectorAll('.band-label')].map(el => el.textContent),
        idle: ${CLAUDE}.querySelectorAll('.hub-idle').length,
        heading: ${CLAUDE}.querySelector('.chart-gaps summary')?.textContent,
        gaps: [...${CLAUDE}.querySelectorAll('.chart-gaps li')].map(el => el.textContent),
        scroll: document.documentElement.scrollWidth
      })`));
    };
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: width < 600 ? 1870 : 1120, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/`);
      await until(b, `${CLAUDE}?.querySelector('svg.chart path') ? ${CLAUDE_VIEW} : "{}"`, m => m.pressed?.[0] === "true");
      const pool = await capture("pool");
      await b.evaluate(`${CLAUDE}.querySelector('.chip[data-acct="${labelHash("a")}"]').click(); true`);
      await until(b, CLAUDE_VIEW, m => m.pressed?.[1] === "true");
      const single = await capture("account");
      expect([pool.heading, single.heading]).toEqual(["Gaps (1)", "Gaps (3)"]);
      expect(pool.labels).toEqual(["No combined readings"]);
      expect(pool.gaps[0]).toContain("No combined readings");
      expect(pool.idle).toBe(0);
      expect(single.idle).toBe(2); // One long stretch plus an isolated hour, both in the disclosure.
      expect(single.labels.filter((s: string) => s === "No traffic through the hub")).toHaveLength(1);
      expect(single.gaps).toEqual([expect.stringContaining("No traffic"), expect.stringContaining("No traffic"),
        expect.stringContaining("No readings")]);
      expect(Math.max(pool.scroll, single.scroll)).toBeLessThanOrEqual(width);
    } finally { server.stop(true); }
  });
for (const width of [390, 1440])
  test.skipIf(!chrome)(`Claude weekly idle band at ${width} px`, async () => {
    const server = serveOverview(true, undefined, undefined, undefined, null, {}, { idleStart: true });
    const b = shared;
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: width < 600 ? 1870 : 1120, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/`);
      await until(b, `${CLAUDE}?.querySelector('.acct-switch') ? ${CLAUDE_VIEW} : "{}"`, m => !!m.pressed);
      await b.evaluate(`${CLAUDE}.querySelector('.chip[data-acct="${labelHash("a")}"]').click(); true`);
      const view = await until(b, CLAUDE_VIEW, m => m.pressed?.[1] === "true");
      await b.send("Runtime.evaluate", { expression: "Promise.all(document.getElementById('limits').getAnimations().map(a => a.finished))", awaitPromise: true });
      await db1Shot(b, `idle-${width}.png`);
      expect(view.scroll).toBeLessThanOrEqual(width);
      expect(await b.evaluate(`${CLAUDE}.querySelector('svg.chart .band-label')?.textContent`)).toBe("No traffic through the hub");
      expect(await b.evaluate(`${CLAUDE}.querySelector('.chart-gaps li')?.textContent`)).toContain("No traffic through the hub");
      const band = JSON.parse(await b.evaluate(`JSON.stringify(${CLAUDE}.querySelector('.hub-idle').getBoundingClientRect())`));
      await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: band.x + band.width / 2, y: band.y + 20 });
      expect(await b.evaluate(`${CLAUDE}.querySelector('.tip.on')?.textContent`)).toContain("No traffic through the hub");
    } finally { server.stop(true); }
  });
for (const width of [1440, 390])
  test.skipIf(!chrome)(`DB1: every page shares one title row and one span picker, at ${width} px`, async () => {
    const server = serveOverview(true, undefined, undefined, undefined, null, {}, { agents: busyAgents() });
    const rt = serveRouting();
    const b = shared;
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      const pages: [string, number, string][] = [["/", server.port!, "#limits article.lab"], ["/agents", server.port!, "#macs svg.bars rect"],
        ["/spend", server.port!, "#spend-rows .row"], ["/routing", rt.server.port!, "#traffic-rows .axis"]];
      for (const [path, port, ready] of pages) {
        await b.goto(`http://127.0.0.1:${port}${path}${path === "/spend" ? "?span=all" : ""}`);
        const c = await until(b, `document.querySelector(${JSON.stringify(ready)}) ? ${CHROME} : "{}"`, (m) => /^Updated \d\d:\d\d$/.test(m.updated ?? "") && m.segs.every((g: any) => g.thumb === "rgb(36, 36, 36)"));
        await db1Shot(b, `db1-${path === "/" ? "usage" : path.slice(1)}-${width}.png`);
        // D1 change 5: the same pair on every page, Updated HH:MM then one quiet Refresh, on the title's row.
        expect([path, c.refresh, c.name, c.primary, c.row, c.fits]).toEqual([path, "Refresh", "Refresh readings now", false, true, true]);
        // D2: every span picker is the one recessed track, with compact labels.
        const want = path === "/routing" ? [["traffic-span", ["48h", "7d", "30d"]], ["threads-window", ["3h", "24h"]]]
          : [[SPAN_PICKERS[path as keyof typeof SPAN_PICKERS][0].slice(1), SPAN_PICKERS[path as keyof typeof SPAN_PICKERS][1]]];
        expect(c.segs.map((g: any) => [g.id, g.labels])).toEqual(want);
        for (const g of c.segs) {
          expect([path, g.id, g.track, g.edge, g.thumb, g.inHead]).toEqual([path, g.id, "rgb(11, 11, 11)", true, "rgb(36, 36, 36)", true]);
        }
        // Same place: the top right of its card header (Spend, Tokens per hour, Top threads) or of its section bar (Agents).
        if (path !== "/") for (const g of c.segs) expect([g.id, Math.abs(g.right) <= 1]).toEqual([g.id, true]);
      }
      // The routing banner carries the same warning mark as every other page's; the clock marks the missed read.
      rt.fail.add("/api/accounts");
      await b.evaluate(`document.querySelector('#refresh-now').click(); true`);
      const banner = await until(b, `JSON.stringify({ shown: !document.querySelector('#load-status').hidden,
        icon: !!document.querySelector('#load-status svg'), updated: document.querySelector('#updated').className })`, (m) => m.shown);
      expect(banner).toEqual({ shown: true, icon: true, updated: "updated stale" });
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
      rt.server.stop(true);
    }
  }, 60_000);

test.skipIf(!chrome)("DB1: a held span read marks only its own segment loading; Top threads keeps its window in the address", async () => {
  const server = await openHeldThreads();
  const b = shared;
  const loading = (g: string) => `JSON.stringify({ on: [...document.querySelectorAll('${g} [data-loading]')].map(x => x.textContent),
    search: location.search, ring: (() => { const x = document.querySelector('${g} [data-loading]'); return x ? getComputedStyle(x, '::after').content : null; })() })`;
  try {
    await b.evaluate(`document.querySelector('#threads-window [data-window="24h"]').click(); true`);
    const held = await until(b, loading("#threads-window"), (m) => m.on.length > 0);
    expect(held).toEqual({ on: ["24h"], search: "?threads=24h", ring: '""' });
    // A later pick moves the mark at once; the default drops out of the address.
    await b.evaluate(`document.querySelector('#threads-window [data-window="3h"]').click(); true`);
    expect(JSON.parse(await b.evaluate(loading("#threads-window")))).toMatchObject({ on: [], search: "" });
    await b.evaluate(`document.querySelector('#threads-window [data-window="24h"]').click(); window.__held.at(-1).go(); true`);
    expect(await until(b, loading("#threads-window"), (m) => !m.on.length))
      .toMatchObject({ on: [], search: "?threads=24h" });
    // The address opens the same window.
    await b.goto(`http://127.0.0.1:${server.port}/routing?threads=24h`);
    expect(await until(b, `JSON.stringify({ p: document.querySelector('#threads-window [aria-pressed=true]').dataset.window,
      sub: document.querySelector('#threads-sub').textContent })`, (m) => /24 hours/.test(m.sub))).toMatchObject({ p: "24h" });
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
  // Agents marks its 30d segment; Usage limits keeps its single delayed loader over the cards and marks no segment.
  const ov = serveOverview(true, undefined, undefined, undefined, null, {}, { agents: busyAgents() });
  try {
    await b.goto(`http://127.0.0.1:${ov.port}/agents`);
    await until(b, `JSON.stringify({ ok: !!document.querySelector('#macs svg.bars rect') && !document.querySelector('#refresh-now[aria-busy]') })`, (m) => m.ok);
    await b.evaluate(HOLD("/api/overview?agents=30d"));
    await b.evaluate(`document.querySelector('#agents-span [data-value="30d"]').click(); true`);
    expect((await until(b, loading("#agents-span"), (m) => m.on.length > 0)).on).toEqual(["30d"]);
    await b.goto(`http://127.0.0.1:${ov.port}/`);
    await until(b, `JSON.stringify({ ok: !!document.querySelector('#limits article.lab') && !document.querySelector('#refresh-now[aria-busy]') })`, (m) => m.ok);
    await b.evaluate(HOLD("/api/overview?window=1h"));
    await b.evaluate(`document.querySelector('#burn-window [data-window="1h"]').click(); true`);
    const usage = await until(b, `JSON.stringify({ busy: document.querySelector('#limits-region').getAttribute('aria-busy'),
      on: document.querySelectorAll('#burn-window [data-loading]').length })`, (m) => m.busy === "true");
    expect(usage).toEqual({ busy: "true", on: 0 });
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    ov.stop(true);
  }
}, 60_000);

for (const width of [1440, 390])
  test.skipIf(!chrome)(`DB1: Agents and Tokens per hour share one chart grammar, at ${width} px`, async () => {
    const server = serveOverview(true, undefined, undefined, undefined, null, {}, { agents: busyAgents() });
    const { server: rt } = serveRouting();
    const b = shared;
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/agents`);
      const a = await until(b, `document.querySelector('#macs svg.bars rect') ? JSON.stringify([...document.querySelectorAll('#macs article.mac')].map((card) => {
        const svg = card.querySelector('svg.bars'), bars = [...svg.querySelectorAll('rect')].filter((x) => x.getAttribute('class')?.startsWith('col-bar'));
        const plot = bars.length ? bars[0].getBoundingClientRect().left : 0;
        const texts = [...svg.querySelectorAll('text')].map((t) => ({ s: t.textContent, x: t.getBoundingClientRect().right, a: t.getAttribute('text-anchor') }));
        const last = bars.at(-1), cs = last ? getComputedStyle(last) : {}, right = svg.getBoundingClientRect().right;
        return { peak: card.querySelector('.bars-head .peak-pill')?.textContent ?? '', dot: !!svg.querySelector('.peak-dot'),
          scale: texts.filter((t) => t.a === 'end' && t.x <= plot).map((t) => t.s),
          now: texts.filter((t) => t.a === 'end' && Math.abs(t.x - right) < 2).map((t) => t.s),
          dates: texts.filter((t) => /^\\d{1,2} [A-Z][a-z]{2}$/.test(t.s)).length, days: texts.filter((t) => t.s !== 'Now' && /^[A-Z][a-z]{2}$/.test(t.s)).length,
          last: { cls: last?.getAttribute('class') ?? '', dash: cs.strokeDasharray, fill: cs.fillOpacity },
          white: [...svg.querySelectorAll('rect')].some((x) => getComputedStyle(x).fill === 'rgb(242, 242, 242)'),
          inPlot: [...svg.querySelectorAll('text')].some((t) => / at [A-Z][a-z]{2} /.test(t.textContent)) };
      })) : "[]"`, (m) => m.length === 2);
      await db1Shot(b, `db1-grammar-agents-${width}.png`);
      for (const c of a) {
        // The peak in the header with a dot above its bar; never printed across the bars.
        expect(c.peak).toMatch(/^Peak \d+ · [A-Z][a-z]{2} \d\d:00$/);
        expect({ dot: c.dot, inPlot: c.inPlot }).toEqual({ dot: true, inPlot: false });
        // The scale on the left (0, middle, top), "Now" and its clock at the right end, two-line dates.
        expect(c.scale.length).toBe(3);
        expect(c.scale[0]).toBe("0");
        expect(c.now[0]).toBe("Now");
        expect(c.now[1]).toMatch(/^\d\d:\d\d$/);
        expect(c.dates).toBeGreaterThanOrEqual(2);
        expect(c.days).toBe(c.dates);
        // The bar still filling is the open frame, never the old solid white bar.
        expect(c.last).toEqual({ cls: "col-bar so-far", dash: "3px, 2px", fill: "0.34" });
        expect(c.white).toBe(false);
      }
      await b.goto(`http://127.0.0.1:${rt.port}/routing`);
      const t = await until(b, `${READY} ? JSON.stringify({
        sofar: [...new Set([...document.querySelectorAll('#traffic-rows [data-so-far]')].map((x) => { const cs = getComputedStyle(x); return cs.strokeDasharray + '|' + cs.fillOpacity; }))],
        strokes: [...document.querySelectorAll('#traffic-rows [data-so-far]')].every((x) => { const cs = getComputedStyle(x); return cs.stroke === cs.fill; }),
        peaks: [...document.querySelectorAll('#traffic-rows .t-label .peak-pill')].map((x) => x.textContent),
        dots: document.querySelectorAll('#traffic-rows .peak-dot').length, key: document.querySelector('#lg-sofar')?.textContent ?? '',
        legendTop: document.querySelector('#traffic .rt-legend')?.getBoundingClientRect().top ?? 0, sub: document.querySelector('#traffic-sub').getBoundingClientRect().bottom,
        segTop: document.querySelector('#traffic-span').getBoundingClientRect().top }) : "{}"`, (m) => !!m.sofar);
      await db1Shot(b, `db1-grammar-routing-${width}.png`);
      expect(t.sofar).toEqual(["3px, 2px|0.34"]);
      expect(t.strokes).toBe(true); // the dashed edge is in the bar's own colour
      expect(t.peaks).toHaveLength(2);
      for (const p of t.peaks) expect(p).toMatch(/^Peak \d+ M · [A-Z][a-z]{2} \d\d:00$/);
      expect(t.dots).toBe(2);
      expect(t.key).toBe("Current hour so far");
      // The legend is its own row under the subtitle; the picker sits above it in the card's header.
      expect(t.legendTop).toBeGreaterThanOrEqual(t.sub);
      expect(t.segTop).toBeLessThan(t.legendTop);
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
      rt.stop(true);
    }
  }, 60_000);

// DB1 repair (R1-1, R1-2): Spend gets the same chart grammar as Agents and Tokens per hour: a left scale that says what a
// height means, two-line dates, coverage cues from the producer's records start, and a keyboard cursor with its own line.
const SPEND_GRAMMAR = `JSON.stringify((() => {
  const plot = document.querySelector('#spend-strip .strip'), tip = document.querySelector('#spend-strip .strip-tip');
  const cols = [...plot.querySelectorAll('.col')];
  return { axis: [...document.querySelectorAll('#spend-strip .strip-axis span')].map(x => x.textContent),
    peak: document.querySelector('#spend-strip .peak-pill')?.textContent ?? null, label: plot.getAttribute('aria-label'),
    tab: plot.tabIndex, focused: document.activeElement === plot, ring: getComputedStyle(plot).outlineStyle,
    tip: tip.classList.contains('on') ? tip.textContent : null, on: cols.findIndex(c => c.classList.contains('on')),
    when: tip.classList.contains('on') ? tip.querySelector('.r-when')?.textContent ?? null : null,
    cols: cols.map(c => ({ cls: [...c.classList].filter(k => k !== 'col').sort(), lab: c.querySelector('.col-lab').innerText.split('\\n'),
      tip: c.dataset.tip, h: Math.round(c.querySelector('.stack').getBoundingClientRect().height),
      band: getComputedStyle(c.querySelector('.col-bars'), '::after').borderTopStyle,
      edge: getComputedStyle(c.querySelector('.stack'), '::before').borderLeftStyle,
      frame: getComputedStyle(c.querySelector('.stack')).outlineStyle })),
    wide: [...document.querySelectorAll('#spend-strip *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1).length };
})())`;
for (const width of [1440, 390])
  test.skipIf(!chrome)(`DB1: Spend shares the chart grammar, coverage cues and keyboard reading, at ${width} px`, async () => {
    // A history that starts the day before a mid-week "today" (never the 1st or 2nd, which no month starts late on):
    // the week has days before the records, a recorded day, today, and days to come; All's month is cut and still filling.
    const thu = spendAddDays(spendMonday(israelDay(now)), 3), today = Number(thu.slice(8)) > 2 ? thu : spendAddDays(thu, 2);
    const server = serveOverview(true, undefined, undefined, undefined, null, {}, { spend: spendApps(today, now, 1) });
    const old = serveOverview(true);
    const b = shared;
    const key = async (k: string, code: number) => {
      await b.send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k, windowsVirtualKeyCode: code });
      await b.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: code });
    };
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      // 30 days on the long fixture history: heights are tokens, so the scale is tokens, topped by the peak it names.
      await b.goto(`http://127.0.0.1:${old.port}/spend?span=30d`);
      const t = await until(b, `document.querySelector('#spend-strip .strip .col') ? ${SPEND_GRAMMAR} : "{}"`, (m) => m.axis?.length === 3);
      expect(t.axis[2]).toBe("0");
      expect(t.axis[0]).toMatch(/^[\d.]+ [BMK]$/);
      expect(t.peak?.startsWith(`Peak ${t.axis[0]} in the week of `)).toBe(true);
      expect(t.label).toMatch(/^Tokens per week, split by agent\. .*Left and right read each bar; up and down read its parts\.$/);
      expect(t.wide).toBe(0);
      // Keyboard: Tab through the card's controls reaches the strip; its ring shows, and the cursor starts on the newest bar.
      await b.evaluate(`document.querySelector('#spend-by button').focus(); true`);
      for (let i = 0; i < 12 && !(await b.evaluate(`document.activeElement?.classList.contains('strip')`)); i++) await key("Tab", 9);
      const f = await until(b, SPEND_GRAMMAR, (m) => m.focused && m.tip !== null);
      expect([f.tab, f.ring, f.on]).toEqual([0, "solid", f.cols.length - 1]);
      // Spend-owner-segments: the column readout now names the bar's calendar dates (Israel time) and lists every part.
      const WEEK = /^[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2,4} to [A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2,4} \d{4}/;
      expect(f.when).toMatch(new RegExp(WEEK.source + ", so far$"));
      expect(f.tip).toMatch(/[\d,]+ tokens in all/);
      await key("ArrowLeft", 37);
      const l = await until(b, SPEND_GRAMMAR, (m) => m.on === f.cols.length - 2);
      expect(l.when).toMatch(new RegExp(WEEK.source + "$"));
      await key("Home", 36);
      expect((await until(b, SPEND_GRAMMAR, (m) => m.on === 0)).when).toMatch(WEEK);
      // The pointer reads the same readout off a bar's parts as the keyboard gives.
      await b.evaluate(`document.activeElement.blur(); true`);
      const box = JSON.parse(await b.evaluate(`JSON.stringify(document.querySelectorAll('#spend-strip .strip .col')[${f.cols.length - 2}].querySelector('.col-lab').getBoundingClientRect())`));
      await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + box.width / 2, y: box.y + 4 });
      expect((await until(b, SPEND_GRAMMAR, (m) => m.on === f.cols.length - 2)).tip).toBe(l.tip);
      await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });

      // This week on a new history: the days before the records are the dashed no-records band, not empty days; today
      // says "so far" under its name; the days to come are quiet and say so; past days carry their date on a second line.
      await b.goto(`http://127.0.0.1:${server.port}/spend?span=week`);
      const w = await until(b, `document.querySelector('#spend-strip .strip .col') ? ${SPEND_GRAMMAR} : "{}"`, (m) => m.cols?.length === 7);
      await db1Shot(b, `db1-spend-week-${width}.png`);
      const kind = (c: any) => c.cls.includes("pre") ? "pre" : c.cls.includes("future") ? "future" : c.cls.includes("so-far") ? "now" : "day";
      const kinds = w.cols.map(kind);
      const n = kinds.indexOf("now");
      expect(kinds).toEqual([...Array(n - 1).fill("pre"), "day", "now", ...Array(6 - n).fill("future")]);
      expect(w.cols.filter((c: any) => kind(c) === "pre").every((c: any) => c.band === "dashed" && c.h === 0 && /before the records start/.test(c.tip))).toBe(true);
      expect(w.cols.filter((c: any) => kind(c) === "future").every((c: any) => c.band === "none" && /: still to come$/.test(c.tip))).toBe(true);
      expect(w.cols[n].lab).toEqual([expect.stringMatching(/^[A-Z][a-z]{2}$/), "so far"]);
      expect(w.cols[n - 1].lab).toEqual([expect.stringMatching(/^[A-Z][a-z]{2}$/), expect.stringMatching(/^\d{1,2} [A-Z][a-z]{2}$/)]);
      expect(w.cols[n - 1].h).toBeGreaterThan(0);
      expect(w.label).toMatch(/No records before [A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2,3}\./);

      // Last week ends on a past Sunday: no bar of it says "so far", and none is still to come.
      await b.goto(`http://127.0.0.1:${old.port}/spend?span=lastweek`);
      const lw = await until(b, `document.querySelector('#spend-strip .strip .col') ? ${SPEND_GRAMMAR} : "{}"`, (m) => m.cols?.length === 7);
      expect(lw.cols.some((c: any) => c.lab.includes("so far") || c.cls.includes("so-far") || c.cls.includes("future"))).toBe(false);
      expect(lw.cols.at(-1).lab).toEqual(["Sun", expect.stringMatching(/^\d{1,2} [A-Z][a-z]{2}$/)]);

      // All on the new history: its one month is both cut at the records' start and still filling. Both marks draw on
      // the same bar (the open frame and the dashed start edge), and its line names both. The scale is shares.
      await b.goto(`http://127.0.0.1:${server.port}/spend?span=all`);
      const a = await until(b, `document.querySelector('#spend-strip .strip .col') ? ${SPEND_GRAMMAR} : "{}"`, (m) => m.cols?.length >= 1);
      await db1Shot(b, `db1-spend-all-${width}.png`);
      const month = a.cols.at(-1);
      expect(month.cls).toEqual(expect.arrayContaining(["clipped", "so-far"]));
      expect([month.frame, month.edge]).toEqual(["dashed", "dashed"]);
      expect(month.tip).toMatch(/^[A-Z][a-z]{2} \d{4} from [A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2,3}, so far: [\d.]+ [BMK] tokens\. /);
      expect(a.label).toMatch(/In progress: [A-Z][a-z]{2,3} so far\. Clipped start: [A-Z][a-z]{2,3} from /);
      expect({ axis: a.axis, peak: a.peak }).toEqual({ axis: ["100%", "50%", "0%"], peak: null });
      expect(a.label).toMatch(/^Each month's tokens as shares, split by agent\. /);
      expect(a.wide).toBe(0);
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
      old.stop(true);
    }
  }, 60_000);

// Spend-owner-segments: every coloured part reads at once (pointer, tap, keyboard) with its bar's dates (Israel time), its
// exact name, exact tokens and share; parts too small to draw stay that size and are still reachable; By model names
// exact ids (a long GPT id wraps, a row with no id stays apart); an agent whose records start late is flagged per bar.
const SEG = `JSON.stringify((() => {
  const tip = document.querySelector('#spend-strip .strip-tip'), plot = document.querySelector('#spend-strip .strip');
  const read = (t) => t && t.classList.contains('on') ? { when: t.querySelector('.r-when')?.textContent ?? null,
    what: t.querySelector('.r-what')?.textContent ?? null, n: t.querySelector('.r-n')?.textContent ?? null,
    step: t.querySelector('.r-step')?.textContent ?? null, note: t.querySelector('.r-note')?.textContent ?? null,
    list: [...t.querySelectorAll('.r-row .r-k')].map(x => x.textContent),
    inside: t.getBoundingClientRect().left >= -1 && t.getBoundingClientRect().right <= innerWidth + 1 } : null;
  const cols = [...plot.querySelectorAll('.col')];
  return { strip: read(tip), legend: read(document.querySelector('#spend-strip .legend-tip')), rows: read(document.querySelector('#spend-rows .rows-tip')),
    on: cols.findIndex(c => c.classList.contains('on')), segOn: plot.querySelector('.stack i.on')?.className ?? null,
    rowOn: document.querySelector('#spend-rows .track i.on')?.className ?? null,
    heights: cols.map(c => Math.round(c.querySelector('.stack').getBoundingClientRect().height * 10) / 10),
    drawn: cols.map(c => [...c.querySelectorAll('.stack i')].map(i => i.className.split(' ')[0])),
    titles: document.querySelectorAll('#spend-strip [title], #spend-rows [title]').length,
    totals: [...document.querySelectorAll('.spend-totals .tot[data-legend] .n')].map(x => x.textContent),
    shownTotals: [...document.querySelectorAll('.spend-totals .tot[data-legend]')].filter(x => x.offsetParent).map(x => x.querySelector('.n').textContent),
    uncovered: cols.map(c => c.classList.contains('uncovered')), from: cols.map(c => c.dataset.tip),
    underline: [...plot.querySelectorAll('.col.uncovered')].map(c => getComputedStyle(c.querySelector('.stack'), '::after').borderBottomStyle),
    cap: document.querySelector('.strip-cap')?.textContent, focused: document.activeElement?.className ?? null,
    wide: [...document.querySelectorAll('main *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1 && !e.closest('.tip:not(.on)'))
      .map(e => e.tagName + '.' + e.className).slice(0, 8) };
})())`;
for (const width of [1440, 390])
  test.skipIf(!chrome)(`Spend: every coloured part reads at once, tiny ones included, at ${width} px`, async () => {
    const today = israelDay(now);
    const server = serveOverview(true, undefined, undefined, undefined, null, {}, { spend: spendSegments(today, now) });
    const b = shared;
    const base = `http://127.0.0.1:${server.port}/spend`;
    const key = async (k: string, code: number) => {
      await b.send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k, windowsVirtualKeyCode: code });
      await b.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: code });
    };
    const box = async (sel: string) => JSON.parse(await b.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)});
      if (!e) return "null"; const r = e.getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height }); })()`));
    const hover = async (sel: string) => { const r = await box(sel); expect(r).not.toBeNull();
      await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.x, y: r.y }); };
    const away = () => b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });
    const tap = async (sel: string) => { const r = await box(sel); expect(r).not.toBeNull();
      await b.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: r.x, y: r.y }] });
      await b.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); };
    const shot = async (name: string) => {
      if (!process.env.SEG_SHOTS) return;
      const s = await b.send("Page.captureScreenshot", { format: "png" });
      await Bun.write(join(process.env.SEG_SHOTS, `seg-${name}-${width}.png`), Buffer.from(s.data, "base64"));
    };
    // SEG_SHOTS also keeps one frame per input step, for the PR's interaction GIF.
    let frames = 0;
    const frame = async () => {
      if (!process.env.SEG_SHOTS) return;
      const s = await b.send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 140, width, height: 620, scale: 1 } });
      await Bun.write(join(process.env.SEG_SHOTS, `frames-${width}`, `f${String(frames++).padStart(3, "0")}.png`), Buffer.from(s.data, "base64"));
    };
    const WHEN_DAY = /^[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2,4} \d{4}$/;
    const SPAN = /^[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2,4} to [A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2,4} \d{4}$/;
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 1100, deviceScaleFactor: 1, mobile: width < 600 });
      // Last week by agent. Antigravity and Other are each about 0.1% of a day: under 2 px, so they do not draw.
      // The resting views first, for the before/after pictures (main draws these too).
      for (const [name, q] of [["all-agent-plain", "?span=all"], ["lastweek-model-plain", "?span=lastweek&by=model"]] as const) {
        await b.goto(base + q);
        await until(b, `document.querySelector('#spend-rows .row.apps') ? JSON.stringify({ ok: true }) : "{}"`, (x) => x.ok);
        await shot(name);
      }
      await b.goto(`${base}?span=lastweek`);
      await until(b, `document.querySelector('#spend-rows .row.apps') ? JSON.stringify({ ok: true }) : "{}"`, (x) => x.ok);
      await shot("lastweek-agent-plain");
      const plain = await until(b, `document.querySelector('#spend-strip .strip .col .stack i') ? ${SEG} : "{}"`, (m) => m.heights?.length === 7);
      expect(plain.drawn.every((d: string[]) => d.join() === "a-claude,a-codex")).toBe(true);
      expect(plain.titles).toBe(0); // no native title anywhere on the chart or the project bars: nothing waits a second
      // A pointer on a drawn part reads that part, at once.
      await hover("#spend-strip .strip .col:nth-child(3) .stack i.a-claude");
      const h = await until(b, SEG, (m) => m.strip?.what === "Claude");
      expect(h.strip.when).toMatch(WHEN_DAY);
      expect(h.strip.when.startsWith("Wed ")).toBe(true);
      expect(h.strip.n).toMatch(/^[\d,]+ tokens, \d+% of this day's tokens$/);
      expect(h.segOn).toContain("a-claude");
      expect(h.strip.inside).toBe(true);
      await shot("lastweek-agent-hover");
      // The GIF's pointer sweep: across Wednesday's parts and on to the next bars, one frame per move.
      await frame();
      for (const sel of [".col:nth-child(3) .stack i.a-codex", ".col:nth-child(4) .stack i.a-claude", ".col:nth-child(4) .stack i.a-codex",
        ".col:nth-child(5) .col-lab"]) { await hover("#spend-strip .strip " + sel); await Bun.sleep(30); await frame(); }
      // The column (its label) reads the whole bar, listing every part, the slivers too.
      await hover("#spend-strip .strip .col:nth-child(3) .col-lab");
      const whole = await until(b, SEG, (m) => m.strip?.what === null && m.on === 2);
      expect(whole.strip.list).toEqual(["Claude", "Codex", "Antigravity", "Other"]);
      await away();
      // The keyboard: Left/Right for bars (unchanged), Up/Down through the bar's parts, the slivers included.
      await b.evaluate(`document.querySelector('#spend-strip .strip').focus(); true`);
      await key("Home", 36);
      await key("ArrowRight", 39); await key("ArrowRight", 39);
      await frame();
      for (let i = 0; i < 3; i++) { await key("ArrowUp", 38); await Bun.sleep(30); await frame(); }
      const k = await until(b, SEG, (m) => m.strip?.what === "Antigravity");
      expect(k.on).toBe(2);
      expect(k.strip.step).toBe("3 of 4, too small to draw at this scale");
      expect(k.strip.n).toMatch(/^[\d,]+ tokens, (under 0\.1|0\.\d)% of this day's tokens$/);
      expect(k.heights).toEqual(plain.heights); // reading a sliver never grows it
      await shot("lastweek-agent-keyboard-sliver");
      await key("ArrowUp", 38);
      expect((await until(b, SEG, (m) => m.strip?.what === "Other")).strip.step).toBe("4 of 4, too small to draw at this scale");
      await frame();
      await key("Escape", 27);
      expect((await until(b, SEG, (m) => m.strip?.what === null)).strip.list).toHaveLength(4);
      await b.evaluate(`document.activeElement.blur(); true`);
      // Touch: a tap reads the part under the finger; each further tap on that bar steps to its next part.
      await b.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      try {
        await tap("#spend-strip .strip .col:nth-child(5) .stack i.a-codex");
        expect((await until(b, SEG, (m) => m.strip?.what === "Codex" && m.on === 4)).strip.when.startsWith("Fri ")).toBe(true);
        await tap("#spend-strip .strip .col:nth-child(5) .stack i.a-codex");
        const t = await until(b, SEG, (m) => m.strip?.what === "Antigravity");
        expect(t.strip.step).toBe("3 of 4, too small to draw at this scale");
        expect(t.heights).toEqual(plain.heights);
        await shot("lastweek-agent-tap-sliver");
      } finally {
        await b.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      }
      // A project's bar reads its own parts, over the span's fixed dates, naming the project.
      await hover("#spend-rows .row.apps .track i.a-codex");
      const r = await until(b, SEG, (m) => m.rows?.what === "Codex");
      expect(r.rows.when).toMatch(SPAN);
      expect(r.rows.n).toMatch(/^brainlayer: [\d,]+ tokens, 100% of its tokens$/);
      expect(r.rows.inside).toBe(true);
      await shot("lastweek-project-hover");
      await away();
      await b.evaluate(`document.querySelector('#spend-rows .row.apps .track:has(i.a-codex)').focus(); true`);
      await key("ArrowRight", 39);
      expect((await until(b, SEG, (m) => m.rows?.what === "Codex")).rowOn).toContain("a-codex");
      await b.evaluate(`document.activeElement.blur(); true`);

      // By model: exact ids, GPT first, a step darker per id inside a family, the row with no id last and apart.
      await b.evaluate(`document.querySelector('#spend-by button[data-value=model]').click()`);
      const m = await until(b, SEG, (x) => x.totals?.includes(LONG_GPT));
      expect(m.totals).toEqual(["gpt-5.4", LONG_GPT, "gpt-5.4-mini", "claude-opus-5-5", "claude-haiku-5-5", "kiro-credit", "No model recorded"]);
      await hover(`#spend-strip .spend-totals .tot[data-legend="1"]`);
      const lg = await until(b, SEG, (x) => x.legend?.what === LONG_GPT);
      expect(lg.legend.when).toMatch(SPAN);
      expect(lg.legend.n).toMatch(/^[\d,]+ tokens, \d+(\.\d)?% of the span's tokens$/);
      expect(lg.legend.inside).toBe(true);
      await hover("#spend-strip .strip .col:nth-child(3) .stack i.gpt");
      expect((await until(b, SEG, (x) => x.strip?.what === "gpt-5.4")).strip.when.startsWith("Wed ")).toBe(true);
      await shot("lastweek-model-hover");
      await away();
      if (width < 600) {
        // A phone folds the small ids into one entry, which opens them: every id stays reachable with its exact value.
        expect(m.shownTotals).not.toContain("No model recorded");
        await b.evaluate(`document.querySelector('#spend-legend-more').click(); true`);
        expect((await until(b, SEG, (x) => x.shownTotals?.includes("No model recorded"))).shownTotals).toContain("kiro-credit");
      }
      expect((await until(b, SEG, () => true)).wide).toEqual([]);
      await shot("lastweek-model-legend");

      // All: Claude's own records start mid-month. Every bar from before it, and the month it starts in, says so with a
      // dotted underline, the caption and its readout; the history's start is unchanged, and no bar after it is flagged.
      await b.goto(`${base}?span=all`);
      const a = await until(b, `document.querySelector('#spend-strip .strip .col .stack i') ? ${SEG} : "{}"`, (x) => x.heights?.length >= 5);
      const claudeStart = claudeFirstDay(today).slice(0, 8) + "01";
      const months = JSON.parse(await b.evaluate(`JSON.stringify([...document.querySelectorAll('#spend-strip .strip .col')].map((c, i) => i))`)).length;
      const startIdx = a.uncovered.lastIndexOf(true);
      expect(a.uncovered.slice(0, startIdx + 1).every(Boolean)).toBe(true);
      expect(a.uncovered.slice(startIdx + 1).some(Boolean)).toBe(false);
      expect(months - startIdx - 1).toBe(Math.round((Date.parse(today.slice(0, 8) + "01") - Date.parse(claudeStart)) / (30.4 * 86_400_000)));
      expect(a.underline.every((u: string) => u === "dotted")).toBe(true);
      expect(a.cap).toMatch(/Dotted underline: no Claude records before [A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2,4}\.$/);
      await hover(`#spend-strip .strip .col:nth-child(${startIdx + 1}) .col-lab`);
      const cov = await until(b, SEG, (x) => x.on === startIdx);
      expect(cov.strip.note).toMatch(/^No Claude records before [A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2,4}\.$/);
      expect(cov.strip.when).toMatch(/^[A-Z][a-z]+ \d{4}$/);
      await shot("all-coverage");
      await away();
      await hover(`#spend-strip .spend-totals .tot[data-legend="0"]`);
      expect((await until(b, SEG, (x) => x.legend?.what === "Claude")).legend.note).toMatch(/^No Claude records before /);
      expect((await until(b, SEG, () => true)).wide).toEqual([]);
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 60_000);

// #304 review R1-1 and R1-3: a readout opens wholly inside the viewport at its edges (project and legend near the bottom,
// the strip near the top), never over the part it reads; and a tap on a project's part keeps that part when the bar
// takes focus from the same tap, in every grouping. Real CDP input (mouse and touch), fixture data only.
const EDGE = `JSON.stringify((() => {
  const box = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
  const tip = (sel) => { const t = document.querySelector(sel); return t && t.classList.contains('on') ? { ...box(t),
    what: t.querySelector('.r-what')?.textContent ?? null, step: t.querySelector('.r-step')?.textContent ?? null,
    n: t.querySelector('.r-n')?.textContent ?? null } : null; };
  return { h: innerHeight, w: innerWidth, strip: tip('#spend-strip .strip-tip'), rows: tip('#spend-rows .rows-tip'), legend: tip('#spend-strip .legend-tip'),
    segOn: box(document.querySelector('#spend-strip .stack i.on')), rowOn: box(document.querySelector('#spend-rows .track i.on')),
    focused: document.activeElement?.classList.contains('track') ? document.activeElement.dataset.r : null };
})())`;
for (const width of [1440, 390])
  test.skipIf(!chrome)(`Spend readouts stay on screen at the edges and a tapped part survives focus, at ${width} px`, async () => {
    const today = israelDay(now);
    const server = serveOverview(true, undefined, undefined, undefined, null, {}, { spend: spendSegments(today, now) });
    const b = shared;
    const base = `http://127.0.0.1:${server.port}/spend`;
    const metrics = (height: number) => b.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    const docBox = async (sel: string) => JSON.parse(await b.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
      return JSON.stringify({ top: r.top + scrollY, bottom: r.bottom + scrollY, x: r.left + r.width / 2, w: r.width }); })()`));
    const view = async (sel: string) => JSON.parse(await b.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 }); })()`));
    const move = async (sel: string) => { const p = await view(sel); await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y }); };
    const tap = async (sel: string) => {
      await b.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}), r = e.getBoundingClientRect();
        if (r.top < 0 || r.bottom > innerHeight) scrollBy(0, r.top - innerHeight / 2); return true; })()`);
      const p = await view(sel);
      await b.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
      await b.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); };
    const shot = async (name: string) => {
      if (!process.env.SEG_SHOTS) return;
      const s = await b.send("Page.captureScreenshot", { format: "png" });
      await Bun.write(join(process.env.SEG_SHOTS, `seg-${name}-${width}.png`), Buffer.from(s.data, "base64"));
    };
    const onScreen = (t: any, h: number, w: number) => t && t.top >= 0 && t.bottom <= h + 0.5 && t.left >= 0 && t.right <= w + 0.5;
    const clear = (t: any, part: any) => !part || t.bottom <= part.top + 0.5 || t.top >= part.bottom - 0.5 || t.right <= part.left + 0.5 || t.left >= part.right - 0.5;
    const ready = `document.querySelector('#spend-rows .row.apps') ? JSON.stringify({ ok: true }) : "{}"`;
    try {
      // A project bar on the viewport's last line: its readout opens above it, whole and readable.
      await metrics(1100);
      await b.goto(`${base}?span=lastweek&by=model`);
      await until(b, ready, (x) => x.ok);
      const mini = `#spend-rows .track:has(i.m-s2) i.m-s2`; // brainlayer's gpt-5.4-mini
      const row = await docBox(mini);
      await metrics(Math.ceil(row.bottom) + 14);
      await b.evaluate(`scrollTo(0, 0); true`);
      await move(mini);
      // Every check is collected, then compared once, so a failing run shows each edge and each grouping at once.
      const got: Record<string, unknown> = {}, want: Record<string, unknown> = {};
      const check = (name: string, value: unknown, expected: unknown) => { got[name] = value; want[name] = expected; };
      const p = await until(b, EDGE, (x) => x.rows?.what === "gpt-5.4-mini");
      await shot("edge-project-bottom");
      check("project readout", p.rows.n, "brainlayer: 21,000,000 tokens, 7.0% of its tokens");
      check("project on screen", onScreen(p.rows, p.h, p.w), true);
      check("project part uncovered", clear(p.rows, p.rowOn), true);
      // A legend entry on the last line: the same.
      await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });
      await metrics(1100);
      await b.evaluate(`scrollTo(0, 0); true`);
      const leg = await docBox(`#spend-strip .spend-totals .tot[data-legend="1"]`);
      await metrics(Math.ceil(leg.bottom) + 10);
      await b.evaluate(`scrollTo(0, 0); true`);
      await move(`#spend-strip .spend-totals .tot[data-legend="1"]`);
      const l = await until(b, EDGE, (x) => x.legend?.what === LONG_GPT);
      await shot("edge-legend-bottom");
      check("legend on screen", onScreen(l.legend, l.h, l.w), true);
      // The strip near the viewport's top: no room above it, so its readout opens below the plot, off the bars.
      await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });
      await metrics(420);
      const plot = await docBox(`#spend-strip .strip-plot`);
      await b.evaluate(`scrollTo(0, ${Math.floor(plot.top) - 4}); true`);
      await move(`#spend-strip .strip .col:nth-child(3) .stack i.gpt`);
      const st = await until(b, EDGE, (x) => x.strip?.what === "gpt-5.4");
      await shot("edge-strip-top");
      check("strip on screen", onScreen(st.strip, st.h, st.w), true);
      check("strip part uncovered", clear(st.strip, st.segOn), true);
      await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });

      // A tap on a project's part reads that part, though the same tap focuses the bar; the next tap steps on.
      await metrics(1100);
      await b.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      try {
        for (const by of ["agent", "location", "model"]) {
          await b.goto(`${base}?span=lastweek&by=${by}`);
          await until(b, ready, (x) => x.ok);
          const k = (await b.evaluate(`!!document.querySelector('#spend-rows .track i[data-k="1"]')`)) ? 1 : 0;
          const sel = `#spend-rows .track:has(i[data-k="${k}"]) i[data-k="${k}"]`;
          const count = Number(await b.evaluate(`document.querySelector(${JSON.stringify(sel)}).closest('.track').querySelectorAll('i').length`));
          check(`${by}: unfocused before the tap`, await b.evaluate(`document.activeElement?.classList.contains('track') ?? false`), false);
          await tap(sel);
          const first = await until(b, EDGE, (x) => !!x.rows);
          await shot(`touch-project-${by}`);
          check(`${by}: first tap reads its part`, first.rows.step?.split(" of ")[0] ?? "whole", String(k + 1));
          check(`${by}: first tap rings its part`, first.rowOn !== null, true);
          check(`${by}: the tap focused the bar`, first.focused !== null, true);
          await tap(sel);
          const second = await until(b, EDGE, (x) => !!x.rows && x.rows.step !== first.rows.step);
          check(`${by}: second tap steps on`, second.rows.step?.split(" of ")[0] ?? "whole", k + 1 < count ? String(k + 2) : "whole");
        }
      } finally {
        await b.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      }
      expect(got).toEqual(want);
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      server.stop(true);
    }
  }, 60_000);

// #304 review R2-1: a readout taller than the room beside its part must still let its exact count, share, date and full
// name be read, by pointer, keyboard and touch, without moving the page, the chart or the selection. The review's stress
// cases: a 388-character model id (synthetic, not a production claim) and a bar of 42 parts. Visibility is measured on
// the readout's lines themselves (inside the readout's visible box and the viewport), not on the readout's rectangle.
const HUGE_ID = "gpt-5.3-" + "extended-context-preview-".repeat(15) + "final";
const stressed = (today: string, mode: "long" | "many") => {
  const seg = spendSegments(today, now);
  return (sql: string) => {
    const out = seg(sql);
    if (!Array.isArray(out) || sql.includes("first_day")) return out;
    if (mode === "long") return out.map((r: any) => r.model === LONG_GPT ? { ...r, model: HUGE_ID } : r);
    const extra = out.filter((r: any) => r.model === "gpt-5.4").flatMap((r: any) =>
      Array.from({ length: 35 }, (_, i) => ({ ...r, model: `review-model-${i}`, input: 11, output: 12, cache_read: 13 })));
    return [...out, ...extra];
  };
};
const SEEN = `JSON.stringify((() => {
  const tip = document.querySelector('.tip.on');
  if (!tip) return { open: false };
  const t = tip.getBoundingClientRect(), top = Math.max(0, t.top + tip.clientTop), bottom = Math.min(innerHeight, t.top + tip.clientTop + tip.clientHeight);
  const seen = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return r.height > 0 && r.top >= top - 0.5 && r.bottom <= bottom + 0.5; };
  const rows = [...tip.querySelectorAll('.r-row')];
  return { open: true, cls: tip.className, pinned: tip.classList.contains('pinned'), scroll: tip.scrollTop, more: tip.scrollHeight - tip.clientHeight,
    onScreen: t.top >= -0.5 && t.bottom <= innerHeight + 0.5,
    when: seen(tip.querySelector('.r-when')), n: seen(tip.querySelector('.r-n')), name: ((e) => { if (!e) return null; const r = e.getBoundingClientRect(); return e.scrollWidth <= e.clientWidth + 1 && r.bottom <= bottom + 0.5 && r.bottom >= top + 12; })(tip.querySelector('.r-what b')),
    nameText: tip.querySelector('.r-what b')?.textContent ?? null, nText: tip.querySelector('.r-n')?.textContent ?? null,
    lastRow: rows.length ? seen(rows.at(-1)) : null, rows: rows.length,
    focusedTip: document.activeElement === tip, pageY: scrollY,
    active: ((a) => !a || a === document.body ? "none" : a === tip ? "tip" : a.classList.contains('strip') ? "strip" : a.classList.contains('track') ? "track" : a.classList.contains('tot') ? "legend" : a.tagName)(document.activeElement),
    nameBox: (() => { const e = tip.querySelector('.r-what b'); if (!e) return null; const r = e.getBoundingClientRect(); return [Math.round(r.top - top), Math.round(r.bottom - top), Math.round(bottom - top)]; })(),
    segOn: document.querySelector('#spend-strip .stack i.on')?.dataset.k ?? null, rowOn: document.querySelector('#spend-rows .track i.on')?.dataset.k ?? null,
    heights: [...document.querySelectorAll('#spend-strip .strip .stack')].map(x => Math.round(x.getBoundingClientRect().height)) };
})())`;
for (const width of [1440, 390])
  test.skipIf(!chrome)(`Spend readouts too tall for their room stay readable by pointer, keyboard and touch, at ${width} px`, async () => {
    const today = israelDay(now);
    const long = serveOverview(true, undefined, undefined, undefined, null, {}, { spend: stressed(today, "long") });
    const many = serveOverview(true, undefined, undefined, undefined, null, {}, { spend: stressed(today, "many") });
    const b = shared;
    const got: Record<string, unknown> = {}, want: Record<string, unknown> = {};
    const check = (name: string, value: unknown, expected: unknown) => { got[name] = value; want[name] = expected; };
    const key = async (k: string, code: number, shift = false) => {
      await b.send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k, windowsVirtualKeyCode: code, modifiers: shift ? 8 : 0 });
      await b.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: code, modifiers: shift ? 8 : 0 });
    };
    const at = async (sel: string) => JSON.parse(await b.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, top: r.top, bottom: r.bottom }); })()`));
    // Puts `sel` in the middle of the 420 px viewport, so neither side has room for a tall readout.
    const centre = async (sel: string) => { await b.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
      scrollBy(0, r.top + r.height / 2 - innerHeight / 2); return true; })()`); };
    const seen = async () => JSON.parse(await b.evaluate(SEEN));
    const shot = async (name: string) => {
      if (!process.env.SEG_SHOTS) return;
      const s = await b.send("Page.captureScreenshot", { format: "png" });
      await Bun.write(join(process.env.SEG_SHOTS, `seg-${name}-${width}.png`), Buffer.from(s.data, "base64"));
    };
    const wheel = async (x: number, y: number) => { for (let i = 0; i < 12; i++) await b.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: 120 }); };
    const ready = `document.querySelector('#spend-strip .strip .col .stack i') ? JSON.stringify({ ok: true }) : "{}"`;
    try {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 420, deviceScaleFactor: 1, mobile: width < 600 });
      // 1. Keyboard on the strip: the long id's part. Count and share show at once; Tab reaches the readout, which scrolls
      //    to the end of the name; Shift+Tab goes back to the strip with the part still selected.
      await b.goto(`http://127.0.0.1:${long.port}/spend?span=lastweek&by=model`);
      await until(b, ready, (x) => x.ok);
      await centre("#spend-strip .strip-plot");
      const page0 = (await seen()).pageY ?? JSON.parse(await b.evaluate(`JSON.stringify(scrollY)`));
      const heights0 = JSON.parse(await b.evaluate(`JSON.stringify([...document.querySelectorAll('#spend-strip .strip .stack')].map(x => Math.round(x.getBoundingClientRect().height)))`));
      await b.evaluate(`document.querySelector('#spend-strip .strip').focus({ preventScroll: true }); true`);
      await key("Home", 36); await key("ArrowUp", 38); await key("ArrowUp", 38);
      const k0 = await until(b, SEEN, (x) => x.nameText === HUGE_ID);
      await shot("pinned-strip-keyboard");
      check("strip/keyboard: count and share at once", [k0.n, /^[\d,]+ tokens, [\d.]+% of this day's tokens$/.test(k0.nText)], [true, true]);
      check("strip/keyboard: date at once", k0.when, true);
      check("strip/keyboard: readout on screen", k0.onScreen, true);
      check("strip/keyboard: pinned and scrollable", [k0.pinned, k0.more > 0], [true, true]);
      await key("Tab", 9);
      const k1 = await seen();
      check("strip/keyboard: Tab reaches the readout", k1.focusedTip, true);
      await key("End", 35);
      const k2 = await until(b, SEEN, (x) => x.more > 0 && x.scroll >= x.more - 1);
      check("strip/keyboard: the full name can be read, count, share and date still in view", [k2.name, k2.n, k2.when], [true, true, true]);
      check("strip/keyboard: selection kept while reading", k2.segOn, k0.segOn);
      await key("Tab", 9, true);
      const k3 = await seen();
      check("strip/keyboard: Shift+Tab returns to the strip", [k3.active, k3.segOn], ["strip", k0.segOn]);
      check("strip: page and bars did not move", [k3.pageY, k3.heights], [page0, heights0]);
      await b.evaluate(`document.activeElement.blur(); true`);
      // 2. Pointer: hover the same part; count shows at once; the pointer moves onto the readout and the wheel scrolls it.
      const part = await at(`#spend-strip .strip .col:nth-child(1) .stack i[data-k="${k0.segOn}"]`);
      await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: part.x, y: part.y });
      const p0 = await until(b, SEEN, (x) => x.nameText === HUGE_ID);
      check("strip/pointer: count at once, nothing focused", [p0.n, p0.active], [true, "none"]);
      const tipBox = await at(".tip.on");
      await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: tipBox.x, y: tipBox.y });
      await wheel(tipBox.x, tipBox.y);
      const p1 = await until(b, SEEN, (x) => (x.more > 0 && x.scroll >= x.more - 1) || x.open === false);
      check("strip/pointer: readout stays open and scrolls to the full name, count still in view", [p1.open, p1.name, p1.n], [true, true, true]);
      check("strip/pointer: page did not move", p1.pageY, page0);
      await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });
      // 3. Touch: tap the part, then swipe the readout itself.
      await b.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      try {
        // Coarse-pointer styles change the layout above the chart, so the touch case takes its own resting page position.
        await centre("#spend-strip .strip-plot");
        const tpage = JSON.parse(await b.evaluate(`JSON.stringify(scrollY)`));
        const tpart = await at(`#spend-strip .strip .col:nth-child(1) .stack i[data-k="${k0.segOn}"]`);
        await b.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: tpart.x, y: tpart.y }] });
        await b.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        const t0 = await until(b, SEEN, (x) => x.nameText === HUGE_ID);
        await shot("pinned-strip-touch");
        check("strip/touch: count at once, page still", [t0.n, t0.pageY], [true, tpage]);
        const tt = await at(".tip.on");
        // Drag within the visible readout as a finger would. A fixed 600 px synthetic stroke runs outside this
        // 420 px viewport. Multiple short strokes also exercise long names whose height varies by platform font.
        const start = tt.bottom - 10, distance = start - (tt.top + 10);
        let t1 = t0;
        for (let swipe = 0; swipe < 8 && t1.open && t1.scroll < t1.more - 1; swipe++) {
          await b.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: tt.x, y: start }] });
          for (let step = 1; step <= 6; step++) {
            await b.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: tt.x, y: start - distance * step / 6 }] });
          }
          await b.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          t1 = await seen();
        }
        t1 = await until(b, SEEN, (x) => (x.more > 0 && x.scroll >= x.more - 1) || x.open === false);
        check("strip/touch: readout scrolled to its end", t1.scroll > 0 && t1.scroll >= t1.more - 1, true);
        check("strip/touch: swipe scrolls the readout to the full name, count still in view", [t1.open, t1.name, t1.n], [true, true, true]);
        check("strip/touch: page did not move", t1.pageY, tpage);
      } finally {
        await b.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      }
      // 4. A project bar (voicelayer, the long id only) and the long id's legend entry, by keyboard.
      await b.goto(`http://127.0.0.1:${long.port}/spend?span=lastweek&by=model`);
      await until(b, ready, (x) => x.ok);
      const track = `#spend-rows .track:has(i[data-k="0"].m-s1)`;
      await centre(track);
      await b.evaluate(`document.querySelector(${JSON.stringify(track)}).focus({ preventScroll: true }); true`);
      await key("ArrowRight", 39);
      const r0 = await until(b, SEEN, (x) => x.nameText === HUGE_ID);
      await shot("pinned-project-keyboard");
      check("project: count at once", [r0.n, r0.nText], [true, "voicelayer: 42,000,000 tokens, 100% of its tokens"]);
      check("project: pinned", r0.pinned, true);
      await key("Tab", 9); await key("End", 35);
      const r1 = await until(b, SEEN, (x) => x.more > 0 && x.scroll >= x.more - 1);
      check("project: Tab then End shows the full name, count still in view", [r1.focusedTip, r1.name, r1.n, r1.rowOn], [true, true, true, "0"]);
      await key("Escape", 27);
      check("project: Escape returns to the bar", (await seen()).active, "track");
      await b.evaluate(`document.activeElement.blur(); true`);
      const legend = `#spend-strip .spend-totals .tot[data-legend="1"]`;
      await centre(legend);
      await b.evaluate(`document.querySelector(${JSON.stringify(legend)}).focus({ preventScroll: true }); true`);
      const l0 = await until(b, SEEN, (x) => x.nameText === HUGE_ID);
      await shot("pinned-legend-keyboard");
      check("legend: count at once", [l0.n, /^[\d,]+ tokens, [\d.]+% of the span's tokens$/.test(l0.nText)], [true, true]);
      await key("Tab", 9); await key("End", 35);
      const l1 = await until(b, SEEN, (x) => x.more > 0 && x.scroll >= x.more - 1);
      check("legend: Tab then End shows the full name, count still in view", [l1.name, l1.n], [true, true]);
      await b.evaluate(`document.activeElement.blur(); true`);
      // 5. The 42-part bar's whole readout: its total shows at once and its last part can be scrolled to.
      await b.goto(`http://127.0.0.1:${many.port}/spend?span=lastweek&by=model`);
      await until(b, ready, (x) => x.ok);
      await centre("#spend-strip .strip-plot");
      await b.evaluate(`document.querySelector('#spend-strip .strip').focus({ preventScroll: true }); true`);
      await key("Home", 36);
      const m0 = await until(b, SEEN, (x) => x.rows > 0);
      await shot("pinned-many-keyboard");
      check("42 parts: listed, total at once", [m0.rows, m0.n], [42, true]);
      await key("Tab", 9); await key("End", 35);
      const m1 = await until(b, SEEN, (x) => x.more > 0 && x.scroll >= x.more - 1);
      check("42 parts: last part reachable, total and date still in view", [m1.lastRow, m1.n, m1.when], [true, true, true]);
      await b.evaluate(`document.activeElement.blur(); true`);
      // 6. With room, an ordinary hover still opens a plain readout at once: not pinned, not focusable, nothing to scroll.
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${long.port}/spend?span=lastweek&by=model`);
      await until(b, ready, (x) => x.ok);
      await centre("#spend-strip .strip-plot");
      const plain = await at(`#spend-strip .strip .col:nth-child(1) .stack i[data-k="0"]`);
      await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: plain.x, y: plain.y });
      const h0 = JSON.parse(await b.evaluate(SEEN));
      check("room: hover opens a plain readout in the same frame", [h0.open, h0.pinned, h0.more, h0.n, h0.when, h0.active], [true, false, 0, true, true, "none"]);
    } finally {
      await b.send("Page.navigate", { url: "about:blank" });
      long.stop(true); many.stop(true);
    }
    expect(got).toEqual(want);
  }, 90_000);

// Review #302 B2: a current agy read that did not report Gemini's weekly window; the M4 transfer has it. The tile shows
// the transfer's number with its source, and every other tile keeps agy's own current read.
test.skipIf(!chrome)("Antigravity agy-gap: a missing agy window takes the transfer's current window at desktop and phone widths", async () => {
  const at = (h: number) => new Date(now + h * HOUR_MS).toISOString();
  const agy = { read_at: at(-4 / 60), attempted_at: at(-4 / 60), last_error: null, pools: [
    { id: "gemini", label: "Gemini models", models: ["Gemini 4 Neon"],
      weekly: { left_pct: null, refreshes_at: null }, five_hour: { left_pct: 96.1, refreshes_at: at(4.85) } },
    { id: "other", label: "Claude and GPT models", models: ["Claude Opus 5.5"],
      weekly: { left_pct: 50, refreshes_at: at(67.8) }, five_hour: { left_pct: 100, refreshes_at: null } }] };
  const sent = { pct: 15, window: "7d", observed_at: at(-1 / 60), resets_at: at(50), stale: false,
    windows: [{ id: "gemini", pct: 15, window: "7d", resets_at: at(50) }] };
  const server = serveOverview(true, sent, () => null, undefined, agy), b = shared;
  try {
    for (const width of [1440, 390]) {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await b.goto(`http://127.0.0.1:${server.port}/`);
      const card = "document.querySelector('#limits article.lab[data-lab=antigravity]')";
      await until(b, `JSON.stringify({ text: ${card}?.innerText })`, (m) => m.text?.includes("read automatically"));
      await b.evaluate("document.querySelector('.tab[data-lab=antigravity]').click()");
      const view = JSON.parse(await b.evaluate(`JSON.stringify({text:${card}.innerText,
        left:[...${card}.querySelectorAll('.agy-meter .big')].map(x=>x.innerText),
        rect:${card}.getBoundingClientRect().toJSON(),scroll:document.documentElement.scrollWidth,width:innerWidth})`));
      if (process.env.D2_SHOTS) {
        const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
          clip: { x: 0, y: view.rect.y, width, height: view.rect.height, scale: 1 } });
        await Bun.write(join(process.env.D2_SHOTS, `antigravity-agy-gap-${width}.png`), Buffer.from(shot.data, "base64"));
      }
      expect(view.scroll).toBeLessThanOrEqual(view.width);
      expect(view.left).toEqual(["85%", "96.1%", "50%", "100%"]);
      expect(view.text).toMatch(/Gemini models[\s\S]+Weekly\s+85%\s+left\s+T3 Code read \d\d:\d\d · refreshes/);
      expect(view.text).not.toContain("Not reported");
      expect(view.text.match(/T3 Code read/g)).toHaveLength(1);
    }
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);

// Owner 5 Dec 08:26, first screenshot: account b at 0% left, last read 18 h ago and held since (no request through
// tokenlayer), reset in 19 h. The recorded line stopped on the reading and left an empty stretch to Now.
const heldB = (body: any) => {
  const b = body.accounts[1], obs = now - 18 * 3600_000, reset = new Date(now + 19 * 3600_000).toISOString();
  b.weekly = { ...b.weekly, state: "held", pct: 100, status: "rejected", observed_at: new Date(obs).toISOString(), reset_at: reset, age_s: 18 * 3600,
    words: "Unchanged since 14:14: no Claude request has gone through tokenlayer to this account since then" };
  b.read_at = b.weekly.observed_at;
  const mine = body.history.filter((r: any) => r.credential === b.credential && Date.parse(r.read_at) < obs);
  // Its week ran down to empty before the reading, and the usual week has nothing to predict from it (as in the screenshot).
  body.history = [...body.history.filter((r: any) => r.credential !== b.credential),
    ...mine.map((r: any, i: number) => ({ ...r, pct: Math.max(0, 100 - (mine.length - i) * 3), reset_at: reset })),
    { ...mine.at(-1), hour: new Date(Math.floor(obs / 3600_000) * 3600_000).toISOString(), read_at: b.weekly.observed_at, pct: 100, reset_at: reset }];
  const f = body.forecast.accounts.find((a: any) => a.credential === b.credential) ?? body.forecast.accounts[1];
  f.weekly = { method: "hour-of-week", points: null, cause: "stale", reason: "no reading in the last 10 minutes", last_at: b.weekly.observed_at,
    history_days: 30, hour_weeks: 0, next: "a reading newer than 10 minutes", measured: f.weekly?.measured,
    rough: { method: "recent-pace", points: null, cause: "stale", reason: "only one reading in the last 24 h of this reset cycle" } };
};
const TOOLBAR = `JSON.stringify((() => {
  const r = (s) => document.querySelector(s).getBoundingClientRect();
  const groups = { tabs: r('#provider-tabs'), show: r('#show-mode'), view: r('#forecast-view'), range: r('.range') };
  const intact = ['#provider-tabs .tab', '#show-mode button', '#forecast-view button', '.range > *', '#burn-window button']
    .map(s => [...document.querySelectorAll(s)].filter(x => x.offsetParent).map(x => { const b = x.getBoundingClientRect(); return Math.round(b.top + b.height / 2); }))
    .filter(t => t.length);
  return { jump: !!document.getElementById('jump-accounts'), rows: [...new Set(Object.values(groups).map(g => Math.round(g.top + g.height / 2)))].length,
    splitGroups: intact.filter(ts => new Set(ts).size > (ts.length > 4 ? 2 : 1)).length,
    rangeRight: Math.round(r('main .wrap').right - groups.range.right), gutter: Math.round(r('.list-filter').top - r('.controls').bottom),
    pace: !document.querySelector('#burn-group').hidden, burnTop: Math.round(r('#burn-group').top), viewTop: Math.round(groups.view.top),
    scroll: document.documentElement.scrollWidth, inner: innerWidth };
})())`;
for (const width of [1920, 1440, 390])
test.skipIf(!chrome)(`Usage limits controls share one row when they fit and wrap by group, with no Accounts jump, at ${width} px`, async () => {
  const server = serveOverview();
  const b = shared;
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
    await b.goto(`http://127.0.0.1:${server.port}/`);
    // The bar down to the search field, for the PR's before/after.
    const shot = async (name: string) => {
      if (!process.env.D2_SHOTS) return;
      const end = JSON.parse(await b.evaluate(`JSON.stringify(document.querySelector('.list-filter').getBoundingClientRect())`));
      const pic = await b.send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width, height: end.bottom + 12, scale: 1 } });
      await Bun.write(join(process.env.D2_SHOTS, `toolbar-${name}-${width}.png`), Buffer.from(pic.data, "base64"));
    };
    // Both views are read before any check, so a failing run still leaves both pictures.
    const usual = await until(b, `${CLAUDE}?.querySelector('svg.chart path') ? ${TOOLBAR} : "{}"`, (m) => "rows" in m);
    await shot("usual");
    await b.evaluate(`document.querySelector('#forecast-view [data-view=pace]').click(); true`);
    const pace = await until(b, TOOLBAR, (m) => m.pace);
    await shot("pace");
    expect(usual.jump).toBe(false);
    expect(usual.splitGroups).toBe(0); // no group breaks across lines
    expect(usual.scroll).toBeLessThanOrEqual(usual.inner);
    // The dates keep to the right edge on whichever row they land; a phone starts them at the left, as before.
    if (width > 760) expect(usual.rangeRight).toBeLessThanOrEqual(1);
    // The status line under the controls is the gutter: no second gap above it.
    expect(usual.gutter).toBeLessThanOrEqual(30);
    if (width === 1920) expect(usual.rows).toBe(1);
    // At 1920 px Recent pace fits with its dates and lookback on the same row.
    expect(pace.splitGroups).toBe(0);
    expect(pace.scroll).toBeLessThanOrEqual(pace.inner);
    if (width === 1920) expect([pace.rows, pace.burnTop === pace.viewTop]).toEqual([1, true]);
    // The account switch in the Claude card stays reachable from the keyboard.
    await b.evaluate(`${CLAUDE}.querySelector('.acct-switch .chip:not([aria-pressed=true])').focus(); true`);
    expect(await b.evaluate(`document.activeElement.classList.contains('chip')`)).toBe(true);
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);

for (const width of [1440, 390])
test.skipIf(!chrome)(`a held account's line runs from its real reading to Now, marked held, at ${width} px`, async () => {
  const server = serveOverview(false, undefined, () => null, undefined, null, {}, { inject: heldB });
  const b = shared;
  const HELD = `JSON.stringify((() => {
    const card = ${CLAUDE}, svg = card.querySelector('svg.chart'), run = svg && svg.querySelector('path.held-run');
    const dot = svg && [...svg.querySelectorAll(':scope > circle')].find(c => c.getAttribute('r') === '4');
    const nowLine = svg && [...svg.querySelectorAll(':scope > line')].find(l => l.getAttribute('stroke') === 'rgba(255,255,255,0.24)');
    const d = run ? run.getAttribute('d').match(/-?[\\d.]+/g).map(Number) : null;
    return { selected: card.querySelector('.acct-switch [aria-pressed=true]')?.textContent, d,
      dot: dot ? [+dot.getAttribute('cx'), +dot.getAttribute('cy')] : null, now: nowLine ? +nowLine.getAttribute('x1') : null,
      legend: card.querySelector('.legend')?.innerText ?? "", text: card.innerText, label: !!svg?.querySelector('text.held-label'),
      ring: (c => c ? [+c.getAttribute('cx'), +c.getAttribute('cy')] : null)(svg?.querySelector('circle.held-end')),
      scroll: document.documentElement.scrollWidth, inner: innerWidth };
  })())`;
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width, height: 1000, deviceScaleFactor: 1, mobile: width < 600 });
    await b.goto(`http://127.0.0.1:${server.port}/`);
    await until(b, `${CLAUDE}?.querySelector('.acct-switch') && ${CLAUDE}.querySelector('svg.chart path') ? "{\\"ok\\":1}" : "{}"`, (m) => m.ok);
    await b.evaluate(`${CLAUDE}.querySelectorAll('.acct-switch .chip')[2].click(); true`);
    const m = await until(b, HELD, (x) => x.selected === "b" && !!x.dot && x.now !== null);
    if (process.env.D2_SHOTS) {
      const r = JSON.parse(await b.evaluate(`JSON.stringify(${CLAUDE}.getBoundingClientRect())`));
      const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
        clip: { x: 0, y: r.y + (await b.evaluate("scrollY")), width, height: r.height, scale: 1 } });
      await Bun.write(join(process.env.D2_SHOTS, `held-${width}.png`), Buffer.from(shot.data, "base64"));
    }
    expect(m.text).toContain("Unchanged since 14:14");
    expect(m.d).not.toBeNull();
    // From the real reading's dot (its own time, not moved) to the Now line, at 0% left.
    expect(m.d.length).toBe(4);
    expect(Math.abs(m.d[0] - m.dot[0])).toBeLessThan(0.6);
    expect(Math.abs(m.d[1] - m.dot[1])).toBeLessThan(0.6);
    expect(Math.abs(m.d[2] - m.now)).toBeLessThan(0.6);
    expect(m.d[3]).toBe(m.d[1]);
    expect(m.legend).toMatch(/Held since \w{3} \d\d:\d\d, no requests/);
    // Named on the chart, and ended by a hollow ring at Now (a carried level), apart from the filled reading dot.
    expect(m.label).toBe(width === 1440); // on a phone 18 h is too narrow for the word; the ring and legend carry it
    expect(m.ring && Math.abs(m.ring[0] - m.now) < 0.6 && m.ring[1] === m.d[3]).toBe(true);
    expect(m.scroll).toBeLessThanOrEqual(m.inner);
    if (width === 1440) {
      // Hover halfway along the held stretch: the tooltip says held, and since when.
      const at = JSON.parse(await b.evaluate(`JSON.stringify((() => { const s = ${CLAUDE}.querySelector('svg.chart'), r = s.getBoundingClientRect();
        return { x: r.left + (${(m.d[0] + m.d[2]) / 2}) * r.width / s.viewBox.baseVal.width, y: r.top + r.height / 2 }; })())`));
      await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
      const tip = await until(b, `JSON.stringify({ t: ${CLAUDE}.querySelector('.tip.on')?.textContent ?? "" })`, (x) => !!x.t);
      expect(tip.t).toMatch(/· 0% left · held, unchanged since \w{3} \d\d:\d\d$/);
      if (process.env.D2_SHOTS) {
        const r = JSON.parse(await b.evaluate(`JSON.stringify(${CLAUDE}.querySelector('.chart-wrap').getBoundingClientRect())`));
        const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
          clip: { x: 0, y: r.y + (await b.evaluate("scrollY")) - 10, width, height: r.height + 20, scale: 1 } });
        await Bun.write(join(process.env.D2_SHOTS, `held-hover-${width}.png`), Buffer.from(shot.data, "base64"));
      }
    }
    await b.evaluate(`document.querySelector('#show-mode [data-mode=drain]').click(); true`);
    const drain = await until(b, HELD, (x) => !!x.d);
    expect(Math.abs(drain.d[2] - drain.now)).toBeLessThan(0.6);
    // Dispatch on the chart's real hit target. A quarter hour before the observation is
    // after the last possible hourly midpoint, even when recorded samples exist.
    const hoverDrain = (hoursAfter: number) => b.evaluate(`(() => {
      const svg = ${CLAUDE}.querySelector('svg.chart'), rect = svg.getBoundingClientRect();
      const hit = svg.querySelector('rect[fill="transparent"]');
      const x = ${drain.d[0]} + ${hoursAfter} * (${drain.d[2]} - ${drain.d[0]}) / 18;
      hit.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse',
        clientX: rect.left + x * rect.width / svg.viewBox.baseVal.width }));
      return ${CLAUDE}.querySelector('.tip.on')?.textContent ?? '';
    })()`);
    expect(await hoverDrain(1)).toContain("held, no requests since");
    expect(await hoverDrain(-0.25)).toBe("");
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    server.stop(true);
  }
}, 30_000);

for (const width of [1440, 390])
test.skipIf(!chrome)(`reset capacity is inferred or measured with a future reset at ${width} px`, async()=>{
 const b=shared;
 const {meter,pace,outlook,resetGain}=await import('../../src/dashboard/overview');
 const {seasonalPath}=await import('../../src/forecast/seasonal');
 const {roughPath}=await import('../../src/forecast/rough');
 for(const scene of ['inferred','measured']) {
  const server=serveOverview(false,undefined,()=>null,undefined,null,{}, {inject(body:any){
   const account=body.accounts[1], burn=body.burn.find((r:any)=>r.credential===account.credential);
   const at=Math.floor((now-2*HOUR_MS)/1000)*1000;
   const reading={utilization:1,status:'rejected',reset:String(at/1000),observed_at:new Date(now-3*HOUR_MS).toISOString()};
   const recovery=scene==='measured'?{utilization:0,reset:at+168*HOUR_MS,observedAt:now-60000,source:'usage'}:undefined;
   const m=meter(reading,now,undefined,recovery);
   if(process.env.RESET_BASE) Object.assign(m,{state:'reset-since',pct:null,basis:null,reset_at:new Date(at).toISOString(),words:'No reading since its reset'});
   const p=pace([],m,now);
   account.weekly=m;account.fable=m;account.read_at=m.observed_at;
   // The incident's last measured cycle: used up before the reset, then no header readings.
   body.history=body.history.filter((r:any)=>r.credential!==account.credential).concat([24,12,3].map(h=>({
    credential:account.credential,hour:new Date(now-h*HOUR_MS).toISOString(),read_at:new Date(now-h*HOUR_MS).toISOString(),pct:100,fable_pct:100,reset_at:new Date(at).toISOString()})));
   for(const window of ['weekly','fable']) burn[window]={...p,outlook:outlook(m,p,now),next_reset:resetGain(m,p,now),pace_24h:{...p,next_reset:resetGain(m,p,now)}};
   const forecast=body.forecast.accounts.find((r:any)=>r.credential===account.credential);
   const rows=seasonalMeter({from:now-29*24*HOUR_MS,to:at-30*60000,firstReset:at,everyMin:10,rate:()=>.4}).map(r=>({...r,available:r.at}));
   if(scene==='measured' && !process.env.RESET_BASE) rows.push({at:now-60000,available:now-60000,pct:0,reset:at+168*HOUR_MS});
   const inferred=!process.env.RESET_BASE && scene==='inferred'?{at,reset:at+168*HOUR_MS}:undefined;
   const options={claude:true,freshMinutes:10,horizonHours:240,inferred};
   for(const window of ['weekly','fable']) forecast[window]={...seasonalPath(rows,now,options),rough:roughPath(rows,now,options)};
  }});
  try {
   await b.send('Emulation.setDeviceMetricsOverride',{width,height:1100,deviceScaleFactor:1,mobile:width<600});
   await b.goto(`http://127.0.0.1:${server.port}/`);
   await until(b,`${CLAUDE}?.querySelector('.acct-switch') ? '{"ok":1}' : '{}'`,(m:any)=>m.ok);
   for(const viewName of ['account','pool']) {
    await b.evaluate(`${CLAUDE}.querySelectorAll('.acct-switch .chip')[${viewName==='account'?2:0}].click(); true`);
    const view=await until(b,`JSON.stringify({text:${CLAUDE}.innerText,inferred:!!${CLAUDE}.querySelector('path.inferred-run'),predicted:${CLAUDE}.querySelectorAll('path[stroke-dasharray]').length,scroll:document.documentElement.scrollWidth,width:innerWidth})`,(m:any)=>m.text.includes(process.env.RESET_BASE?'No reading':viewName==='account'?'100%':'Both accounts'));
    if(!process.env.RESET_BASE) {
     expect(view.text).not.toContain('none since its reset');
     expect(view.text).not.toContain('passed; no reading since');
     if(scene==='inferred') {expect(view.text).toContain('inferred');expect(view.inferred).toBe(true);}
     if(viewName==='account' && scene==='measured') expect(view.text).toContain('Measured');
     expect(view.predicted).toBeGreaterThan(0);
     expect(view.text).not.toContain('No prediction yet');
    }
    expect(view.scroll).toBeLessThanOrEqual(view.width);
    if(process.env.D2_SHOTS){
     const r=JSON.parse(await b.evaluate(`JSON.stringify(${CLAUDE}.getBoundingClientRect())`));
     const shot=await b.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:r.y+await b.evaluate('scrollY'),width,height:r.height,scale:1}});
     await Bun.write(join(process.env.D2_SHOTS,`reset-${process.env.RESET_BASE ? "before-" : ""}${scene}-${viewName}-${width}.png`),Buffer.from(shot.data,'base64'));
    }
   }
  }finally{await b.send('Page.navigate',{url:'about:blank'});server.stop(true);}
 }
},30000);

// Routing forecast regression: the same masked fixture in Both accounts and the waiting account,
// Recent pace and Usual week. U2_BASE captures the untouched base without regrading its old behaviour.
for (const width of [1440, 390])
  test.skipIf(!chrome)(`fill-first forecast spillover fixture at ${width} px`, async () => {
    const h = 3600_000, bReset = process.env.W10_EARLY ? 30 : 123;
    const server = serveOverview(false, undefined, () => null, undefined, null, {}, { inject(body) {
      delete body.prediction; // This scenario injects legacy forecast lines. The recorded replay below covers shared predictions.
      body.routing = { mode: 'off', applied: 'OFF' };
      for (const [i, a] of body.accounts.entries()) {
        a.label = i ? 'Account B' : 'Account A'; a.role = 'all models (by priority)'; a.route_rank=i; a.blocked=null;
        a.weekly = { ...a.weekly, pct: i ? 0 : 77, state: i ? process.env.W5_INFERRED ? 'inferred-full' : 'held' : 'fresh', inferred_from: i ? new Date(now-h).toISOString() : null,
          reset_at: new Date(now + (i ? bReset : 92)*h).toISOString(), observed_at: new Date(now).toISOString() };
        const b = body.burn.find((x:any)=>x.credential===a.credential);
        b.weekly = { ...b.weekly, per_hour:i ? null : 1, pace_24h:{per_hour:i ? null : 1},
          run_out:i ? null : new Date(now+23*h).toISOString(), next_reset:{pct:i ? 0 : 100,projected:true},
          outlook:{kind:i ? 'unknown' : 'runs-out'} };
        for(const row of body.history.filter((x:any)=>x.credential===a.credential)) row.pct=i ? 0 : Math.max(0,77-(now-Date.parse(row.read_at))/h);
        const f=body.forecast.accounts.find((x:any)=>x.credential===a.credential).weekly;
        Object.assign(f,{points:[{t:now,v:i ? 0 : 77},{t:now+23*h,v:i ? 60*23/bReset : 100},{t:now+(i ? bReset : 92)*h,v:i ? 60 : 100}],
          stop:{at:now+(i ? bReset : 92)*h,why:'reset'},weeks:{min:2,max:3},history_days:30});
      }
    } });
    const b=shared;
    const {identifier}=await b.send('Page.addScriptToEvaluateOnNewDocument',{source:`Date.now = () => ${now};`});
    try {
      await b.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<600});
      await b.goto(`http://127.0.0.1:${server.port}/?forecast=pace&pace=7d`);
      const shows=(view:string)=>until(b, `${CLAUDE}?.querySelector('svg.chart path') ? JSON.stringify({view:document.querySelector('#forecast-view [aria-pressed="true"]')?.dataset.view,busy:document.querySelector('#limits-region')?.getAttribute('aria-busy'),text:${CLAUDE}.innerText}) : "{}"`,
        m=>m.view===view && m.busy!=='true' && m.text.includes(view==='pace' ? 'Recent pace, last 7 d' : 'Usual week'));
      expect((await shows('pace')).view).toBe('pace'); // from the address, before any click
      // Force the slower CI response order: the view picker commits only after its read resolves.
      await b.evaluate(`{ const fetchNow=window.fetch; window.fetch=async (...args)=>{ await new Promise(r=>setTimeout(r,150)); return fetchNow(...args); }; } true`);
      // Every click asks for the view that is not shown, so the page cannot pass before it has answered that click.
      for(const account of ['pool',labelHash('b')]) for(const view of ['usual','pace']) {
        await b.evaluate(`document.querySelector('#forecast-view [data-view=${view}]').click(); true`);
        const selected=await shows(view);
        expect(selected.view).toBe(view);
        expect(selected.busy).not.toBe('true');
        await b.evaluate(`${CLAUDE}.querySelector('[data-acct="${account}"]').focus(); ${CLAUDE}.querySelector('[data-acct="${account}"]').click(); true`);
        const m=JSON.parse(await b.evaluate(CLAUDE_VIEW));
        expect(m.scroll).toBeLessThanOrEqual(m.width);
        if(process.env.U2_BASE && view==='pace' && account!=='pool') expect(m.predicted).toBe(0);
        else expect(m.predicted).toBeGreaterThan(0);
        if(!process.env.U2_BASE) {
          expect(m.text).toContain('fill-first, hub order');
          expect(m.text).toContain('Account B waiting behind Account A');
          expect(m.text).not.toContain('held flat');
          if(view==='pace') {
            expect(m.text).not.toContain('Pace unknown');
            expect(m.text).toContain('Recent pace, last 7 d');
            if(account!== 'pool') expect(m.text).toContain(process.env.W10_EARLY ? '+7%' : '+69%');
          } else if(account!=='pool') {
            expect(m.text).toContain(process.env.W5_BASE ? '+0%' : '+60%');
            expect(m.text).not.toContain('+69%');
          }
        }
        if(process.env.W10_EARLY && view==='usual' && account==='pool' && !process.env.W10_BASE) {
          expect(m.text).toContain('+60%');
          expect(m.text).not.toContain("at today's level");
        }
        if(process.env.D2_SHOTS) {
          const r=JSON.parse(await b.evaluate(`JSON.stringify(${CLAUDE}.getBoundingClientRect())`));
          const shot=await b.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,
            clip:{x:0,y:r.y+await b.evaluate('scrollY'),width,height:r.height,scale:1}});
          await Bun.write(join(process.env.D2_SHOTS,`fill-first-${view}-${account==='pool' ? 'pool' : 'idle'}-${width}.png`),Buffer.from(shot.data,'base64'));
        }
        // Moving the chart into the past must not erase the future reset's gain.
        await b.evaluate(`document.querySelector('#range-prev').click(); true`);
        const prev=JSON.parse(await b.evaluate(CLAUDE_VIEW));
        if(!process.env.W10_BASE) {
          expect(prev.text).toContain(view==='usual' ? account==='pool' ? process.env.W10_EARLY ? '+60%' : '+100%' : '+60%'
            : account==='pool' ? process.env.W10_EARLY ? '+7%' : '+100%' : process.env.W10_EARLY ? '+7%' : '+69%');
          expect(prev.text).not.toContain('gain unknown');
        }
        if(process.env.D2_SHOTS) {
          const r=JSON.parse(await b.evaluate(`JSON.stringify(${CLAUDE}.getBoundingClientRect())`));
          const shot=await b.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,
            clip:{x:0,y:r.y+await b.evaluate('scrollY'),width,height:r.height,scale:1}});
          await Bun.write(join(process.env.D2_SHOTS,`fill-first-${view}-${account==='pool' ? 'pool' : 'idle'}-previous-${width}.png`),Buffer.from(shot.data,'base64'));
        }
        await b.evaluate(`document.querySelector('#range-today').click(); true`);
      }
    } finally {
      await b.send('Page.navigate',{url:'about:blank'});
      await b.send('Page.removeScriptToEvaluateOnNewDocument',{identifier}); server.stop(true);
    }
  },30_000);

// r8: a rolled inferred zero must never steal a measured zero's line, even with a later reset.
for (const width of [1440, 390])
test.skipIf(!chrome)(`Meter review fixes: measured zero binding and all-expired copy at ${width} px`, async () => {
  const stamp = now, at = (delta: number) => new Date(stamp + delta).toISOString();
  const H = HOUR_MS, card = `document.querySelector('#limits article[data-lab=cursor]')`;
  const rows = [
    { id: 'totalPercentUsed', window: '7d', pct: 0, resets_at: at(H) },
    { id: 'autoPercentUsed', window: '7d', pct: 80, resets_at: at(-H) },
    { id: 'apiPercentUsed', window: '7d', pct: 0, resets_at: at(H/2) },
  ];
  const f = { method: 'hour-of-week', points: null, current_reset: at(H), cause: 'short-history', reason: 'needs two earlier weeks',
    rough: { method: 'recent-pace', origin: stamp, points: [{t:stamp,v:0},{t:stamp+H,v:10}], stop: {at:stamp+H,why:'reset'},
      rate_per_hour: 10, lookback_hours: 24, span_hours: 20, readings: 120, anchor: 'fresh' } };
  const servers = [
    ['binding', serveOverview(true, undefined, () => null, undefined, null, { cursor: { pct: 0, window: '7d', resets_at: at(H),
      observed_at: at(-60_000), stale: false, windows: rows, forecasts: {'7d':f} } })],
    ['expired', serveOverview(true, undefined, () => null, undefined, null, { cursor: { pct: 80, window: 'session', resets_at: at(-H),
      observed_at: at(-2*H), stale: false, windows: rows.map(w=>({...w,window:'session',resets_at:at(-H)})) } })],
  ] as const;
  const { identifier } = await shared.send('Page.addScriptToEvaluateOnNewDocument', { source: `Date.now = () => ${stamp};` });
  try {
    await shared.send('Emulation.setDeviceMetricsOverride', {width,height:1000,deviceScaleFactor:1,mobile:width<600});
    const results: {scene:string; m:any; text:string}[] = [];
    for (const [scene,server] of servers) {
      await shared.goto(`http://127.0.0.1:${server.port}/`);
      const m = await until(shared, `JSON.stringify({text:${card}?.innerText, head:${card}?.querySelector('.read')?.innerText,
        dots:${card}?.querySelectorAll('svg.chart path[stroke-dasharray="0.5 4.5"]').length,
        legend:${card}?.querySelector('.legend')?.innerText, rect:${card}?.getBoundingClientRect().toJSON(), scroll:document.documentElement.scrollWidth})`, x=>!!x.text?.includes('Allowances'));
      // Wait for the actual load commit and its fade, not just the first card's DOM.
      const settled = await until(shared, `JSON.stringify({busy:document.querySelector('#limits').closest('.busy-region')?.getAttribute('aria-busy'), opacity:getComputedStyle(document.querySelector('#limits')).opacity})`, x=>x.busy!=='true' && Number(x.opacity)===1);
      expect(settled.busy).not.toBe('true');
      expect(Number(settled.opacity)).toBe(1);
      // Capture before assertions so old-source runs preserve adverse evidence too.
      if (process.env.D2_SHOTS) {
        const shot = await shared.send('Page.captureScreenshot', {format:'png',captureBeyondViewport:true,
          clip:{x:0,y:m.rect.y+await shared.evaluate('scrollY'),width,height:m.rect.height,scale:1}});
        await Bun.write(join(process.env.D2_SHOTS,`review-${scene}-${width}.png`),Buffer.from(shot.data,'base64'));
      }
      let text = m.text;
      if (scene==='expired') {
        await shared.evaluate(`${card}.querySelector('.allowances summary').click()`);
        text = await shared.evaluate(`${card}.innerText`);
      }
      results.push({scene,m,text});
    }
    for (const {scene,m,text} of results) {
      expect(m.scroll).toBeLessThanOrEqual(width);
      expect(m.text).not.toContain('100% left 100% left');
      if (scene==='binding') {
        expect(m.dots).toBe(1);
        expect(m.text).toContain('Tightest limit, all models');
        expect(m.text).not.toContain('another allowance of this length');
      } else {
        expect(m.head).toContain('100% left · inferred from reset');
        expect(m.head).not.toContain('No reading');
        expect(text).toContain('next reset unknown');
        expect(text).not.toContain('reset time unknown');
      }
    }
  } finally {
    await shared.send('Page.removeScriptToEvaluateOnNewDocument',{identifier});
    await shared.send('Page.navigate',{url:'about:blank'});
    for (const [,s] of servers) s.stop(true);
  }
},30_000);

// R1 fixes: hold the fixture and browser clock equal in both old/new captures.
for (const width of [1440,390]) test.skipIf(!chrome)(`routing review cooldown and unknown serving pace at ${width} px`,async()=>{
 const H=3600000;
 const b=shared;
 const pin=await b.send('Page.addScriptToEvaluateOnNewDocument',{source:`Date.now=()=>${now};`});
 try {
  for(const scene of ['cooldown','unknown']) {
   const server=serveOverview(false,undefined,()=>null,undefined,null,{}, {inject(body){
    body.routing={mode:'off',applied:'OFF'};
    for(const [i,a] of body.accounts.entries()) {
     Object.assign(a,{label:i?'Account B':'Account A',route_rank:i,role:'all models (by priority)',blocked:scene==='cooldown'&&i?'disabled':null,status:scene==='cooldown'&&i?'disabled':'active',
      cooldown_until:scene==='cooldown'&&!i?new Date(now+120000).toISOString():null,
      weekly:{...a.weekly,pct:i?0:10,state:'fresh',observed_at:new Date(now).toISOString(),reset_at:new Date(now+160*H).toISOString()}});
     const burn=body.burn.find((x:any)=>x.credential===a.credential);
     Object.assign(burn.weekly,{per_hour:scene==='unknown'&&!i?null:i?0:1,pace_24h:{per_hour:scene==='unknown'&&!i?null:i?0:1},outlook:{kind:!i&&scene==='unknown'?'unknown':'runs-out'}});
     for(const row of body.history.filter((x:any)=>x.credential===a.credential))row.pct=i?0:10;
    }
   }});
   try {
    await b.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<600});
    await b.goto(`http://127.0.0.1:${server.port}/?forecast=pace&pace=1h`);
    const m=await until(b,`${CLAUDE}?.querySelector('svg.chart path') ? ${CLAUDE_VIEW} : "{}"`,m=>!!m.pressed);
    expect(m.scroll).toBeLessThanOrEqual(m.width);
    if(!process.env.U2_BASE) {
     if(scene==='unknown'){expect(m.text).toContain('Pool demand unknown');expect(m.text).not.toContain('Not by');expect(m.predicted).toBe(0);}
     else {expect(m.text).not.toMatch(/Pool empty\s+Now/);expect(m.predicted).toBeGreaterThan(0);}
    }
    if(process.env.D2_SHOTS) {
     const r=JSON.parse(await b.evaluate(`JSON.stringify(${CLAUDE}.getBoundingClientRect())`));
     const shot=await b.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:r.y+await b.evaluate('scrollY'),width,height:r.height,scale:1}});
     await Bun.write(join(process.env.D2_SHOTS,`review-${scene}-${width}.png`),Buffer.from(shot.data,'base64'));
    }
   }finally{await b.send('Page.navigate',{url:'about:blank'});server.stop(true);}
  }
 }finally{await b.send('Page.removeScriptToEvaluateOnNewDocument',{identifier:pin.identifier});}
},30000);

for (const width of [1440,390]) test.skipIf(!chrome)(`routing blocked pool fixture at ${width} px`, async()=>{
 const server=serveOverview(false,undefined,()=>null,undefined,null,{}, {inject(body){
  body.routing={mode:'off',applied:'OFF'};
  for(const [i,a] of body.accounts.entries()) {
   a.label=i?'Account B':'Account A'; a.blocked=i?'auth':'disabled'; a.status=i?'error':'disabled';
   if(process.env.W11_COOLING && !i) {a.blocked=null;a.status='active';a.cooldown_until=new Date(now+120000).toISOString();}
   a.route_rank=i; a.weekly={...a.weekly,pct:0,state:'fresh',observed_at:new Date(now).toISOString(),reset_at:new Date(now+48*3600000).toISOString()};
   body.burn.find((x:any)=>x.credential===a.credential).weekly.per_hour=1;
  }
 }});
 const b=shared;
 try {
  await b.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<600});
  await b.goto(`http://127.0.0.1:${server.port}/?forecast=pace&pace=7d`);
  const m=await until(b,`${CLAUDE}?.querySelector('svg.chart path') ? ${CLAUDE_VIEW} : "{}"`,m=>m.text?.includes('Recent pace, last 7 d'));
  expect(m.scroll).toBeLessThanOrEqual(m.width);
  if(!process.env.W5_BASE) {
   if(process.env.W11_COOLING) {
    expect(m.text).not.toMatch(/Pool empty\s+Now/);
    expect(m.text).toContain('Account A cooling until');
   } else {expect(m.text).toContain('no account can serve: Account A disabled, Account B signed out');expect(m.text).toMatch(/Pool empty\s+Now/);}
  }
  if(process.env.D2_SHOTS) {
   const r=JSON.parse(await b.evaluate(`JSON.stringify(${CLAUDE}.getBoundingClientRect())`));
   const shot=await b.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:r.y+await b.evaluate('scrollY'),width,height:r.height,scale:1}});
   await Bun.write(join(process.env.D2_SHOTS,`routing-blocked-${width}.png`),Buffer.from(shot.data,'base64'));
  }
 } finally {await b.send('Page.navigate',{url:'about:blank'});server.stop(true);}
},30000);

// The real overview handler supplies the replay. The fixture server only transports its result.
test.skipIf(!chrome)("Claude replay fixture shows the routed pool and usual-week fallback", async () => {
  const clock = process.env.W9_CLOCK ? Number(process.env.W9_CLOCK) : Date.now();
  const { dashboard, writer, now: at } = await replayRecordedClaude({ clock });
  const server = serveOverview(false, undefined, () => null, undefined, null, {}, {
    inject(body) { Object.assign(body, dashboard); },
  });
  const b = shared;
  const { identifier } = await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `Date.now = () => ${at};` });
  try {
    for (const width of [1440, 390]) for (const theme of ["light", "dark"]) {
      await b.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }, { name: "prefers-reduced-motion", value: "reduce" }] });
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await b.goto(`http://127.0.0.1:${server.port}/`);
      const pool = await until(b, `${CLAUDE}?.querySelector('.acct-switch') ? ${CLAUDE_VIEW} : "{}"`, m => !!m.pressed);
      if (process.env.W9_SHOTS) {
        await b.evaluate(`${CLAUDE}.scrollIntoView(); true`);
        await until(b, `JSON.stringify({ loaded: document.fonts.status === "loaded" })`, m => m.loaded);
        const r = JSON.parse(await b.evaluate(`JSON.stringify(${CLAUDE}.getBoundingClientRect())`));
        const height = width === 390 ? 1280 : 900;
        expect(r.height).toBeLessThanOrEqual(height);
        const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
          clip: { x: 0, y: r.y + (await b.evaluate("scrollY")), width, height, scale: 1 } });
        await Bun.write(join(process.env.W9_SHOTS, `${width}-${theme}.png`), Buffer.from(shot.data, "base64"));
      }
      // Before captures are taken from a base checkout. The assertions below are expected to fail there.
      if (process.env.W9_CAPTURE_BASE) {
        expect(pool.text).toContain("No prediction yet");
        expect(pool.predicted).toBe(0);
        continue;
      }
      expect(pool.scroll).toBeLessThanOrEqual(pool.width);
      expect(pool.text).toContain("Rough estimate, weekly limit, both accounts");
      expect(pool.text).toContain("Fill-first in hub order");
      expect(pool.text).not.toContain("Pool demand unknown");
      expect(pool.text).toContain("0 usable earlier weeks at this hour");
      expect(pool.text).toContain("missing readings for one or both hours");
      expect(pool.text).toContain(await b.evaluate(`"Runs out " + TL.dayHm(${Date.parse(writer.claude.pool_empty_at!)})`));
      expect(pool.predicted).toBeGreaterThan(0);
      await b.evaluate(`${CLAUDE}.querySelector('[data-acct="${labelHash("b")}"]').click(); true`);
      const idle = await until(b, CLAUDE_VIEW, m => m.pressed?.[2] === "true");
      expect(idle.text).toContain(await b.evaluate(`"Runs out " + TL.dayHm(${Date.parse(writer.accounts[1]!.projected_weekly_empty_at!)})`));
      expect(idle.predicted).toBeGreaterThan(0);
    }
  } finally {
    await b.send("Page.navigate", { url: "about:blank" });
    await b.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await b.send("Emulation.setEmulatedMedia", { features: [] });
    server.stop(true);
  }
}, 30_000);

for (const width of [1440, 390])
test.skipIf(!chrome)(`Claude keeps its own rough forecast when the shared estimate has no line at ${width} px`, async () => {
  const { dashboardPrediction } = await import("../../src/dashboard/claude-prediction");
  const { meter } = await import("../../src/dashboard/overview");
  const { roughPath } = await import("../../src/forecast/rough");
  const reset = Math.floor((now - 2 * HOUR_MS) / 1000) * 1000;
  const nextReset = reset + 168 * HOUR_MS;
  const observed = reset - HOUR_MS;
  const rows = [0, 1].map(i => ({
    at: observed - (1 - i) * HOUR_MS, available: observed - (1 - i) * HOUR_MS, pct: 90 + i * 10, reset,
  }));
  const rough = roughPath(rows, now, { claude: true, freshMinutes: 10, horizonHours: 168,
    inferred: { at: reset, reset: nextReset } });
  expect(rough).toMatchObject({ anchor: "inferred", rate_per_hour: 10 });

  const b = shared;
  const { identifier } = await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `Date.now = () => ${now};` });
  const views = [];
  try {
    await b.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
    for (const routing of [{ mode: "off", applied: "OFF" }, { mode: "off", applied: "APPLYING" }]) {
      const id = labelHash("b");
      const prediction = dashboardPrediction([
        { id: labelHash("a"), rank: 0, enabled: true, used: 80, reset: nextReset, observed: now, measured: true, cool: null, rows: [] },
        { id, rank: 1, enabled: true, used: 0, reset: nextReset, observed, measured: false, cool: null, rows },
      ], routing, now, true);
      expect(prediction).toMatchObject({ basis: routing.applied === "OFF" ? "routed" : "own-pace", points: null });
      expect(prediction.accounts.find(a => a.id === id)).toMatchObject({ points: null, rate: null });
      const server = serveOverview(false, undefined, () => null, undefined, null, {}, { inject(body) {
        const account = body.accounts.find((a: any) => a.credential === id);
        account.read_at = new Date(observed).toISOString();
        account.weekly = meter({ utilization: 1, status: "rejected", reset: String(reset / 1000),
          observed_at: account.read_at }, now);
        body.forecast.accounts.find((a: any) => a.credential === id).weekly =
          { points: null, reason: "needs two earlier weeks", rough };
        body.routing = routing;
        body.prediction = prediction;
      } });
      try {
        await b.goto(`http://127.0.0.1:${server.port}/?forecast=usual`);
        await until(b, `JSON.stringify({ ready: !!${CLAUDE}?.querySelector(".acct-switch") &&
          document.querySelector("#limits-region")?.getAttribute("aria-busy") !== "true" })`, m => m.ready);
        await b.evaluate(`${CLAUDE}.querySelector('[data-acct="${id}"]').click(); true`);
        const view = await until(b, CLAUDE_VIEW, m => m.pressed?.[2] === "true");
        views.push(view);
        if (process.env.CLAUDE_ROUGH_SHOTS && routing.applied === "OFF") {
          await b.evaluate(`${CLAUDE}.scrollIntoView(); true`);
          await until(b, `JSON.stringify({ loaded: document.fonts.status === "loaded" })`, m => m.loaded);
          const r = JSON.parse(await b.evaluate(`JSON.stringify(${CLAUDE}.querySelector(".acct-view").getBoundingClientRect())`));
          const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
            clip: { x: 0, y: r.y + await b.evaluate("scrollY"), width, height: r.height, scale: 1 } });
          await Bun.write(join(process.env.CLAUDE_ROUGH_SHOTS, `claude-rough-${width}.png`), Buffer.from(shot.data, "base64"));
        }
      } finally {
        await b.send("Page.navigate", { url: "about:blank" });
        server.stop(true);
      }
    }
    for (const view of views) {
      expect(view.text).toContain("Rough estimate, weekly limit");
      expect(view.text).toContain("prior measured pace");
      expect(view.text).not.toContain("Usual week, weekly limit\nNo prediction yet");
      expect(view.predicted).toBeGreaterThan(0);
      expect(view.scroll).toBeLessThanOrEqual(view.width);
    }
  } finally {
    await b.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await b.send("Emulation.setEmulatedMedia", { features: [] });
  }
}, 30_000);

// ---------- the Agents page of today (agents.js), over invented conversations (fixtures/agents.ts) ----------
const AGENTS_NOW = SATURDAY + 37 * 60_000;
function serveAgents(scene: AgentScene = "usual") {
  let young = false; // a server that has just started
  const state = { older: null as null | ReturnType<typeof Promise.withResolvers<void>>, asked: 0, paths: [] as string[], fail: false, down: false, bad: false, gate: null as null | ReturnType<typeof Promise.withResolvers<void>> };
  let at = AGENTS_NOW;
  const server = serve(async (r) => {
    const { pathname } = new URL(r.url);
    state.paths.push(pathname);
    if (pathname === "/api/agents-page") {
      state.asked++;
      if (state.gate) await state.gate.promise;
      if (state.fail) return Response.json({ error: "Store unavailable (render test)" }, { status: 503 });
    }
    const headers = new Headers(r.headers);
    headers.set("Tailscale-User-Login", "fixture");
    if (pathname === "/api/agents-page") while (!ready) { ready = !(await dashboard.ask(pathname)).headers.get("X-Tokenlayer-Pending"); await Bun.sleep(1); }
    return dashboard.handler(new Request(r, { headers }));
  });
  // Unless it is `young`, the server has been up for a while: it has read every day before the page asks.
  let ready = false;
  const early = (sql: string) => Number(/slot \* 300 >= (\d+)/.exec(sql)?.[1] ?? Infinity) * 1000 < at - 3 * 864e5;
  const make = (name: AgentScene) => { ready = young; return agentsDashboard({ scene: name, origin: server.url.origin, now: () => at, before: async (sql) => {
    if (state.down || state.bad && early(sql)) throw Error("Store unavailable (render test)"); // the whole store, or its older days
    if (young && early(sql)) await state.older!.promise;
  } }); };
  let dashboard = make(scene);
  return { url: server.url.origin + "/agents", state, stop: () => { state.gate?.resolve(); state.older?.resolve(); server.stop(true); }, swap: (name: AgentScene, later = 0) => { at += later; dashboard = make(name); },
    restart() { young = true; state.older = Promise.withResolvers<void>(); dashboard = make("usual"); },
    hold() { state.gate = Promise.withResolvers<void>(); }, release() { state.gate?.resolve(); state.gate = null; } };
}
type AgentsView = Record<"both" | "m1" | "m4", { left: string; note: string; old: boolean; peak: string | null; scale: string[]; val: string | null; unread: number; wait: number; still: number; soft: string | null; said: string }> &
  { updated: string; stale: boolean; at: string | null; ruler: string[]; days: string; wide: number; now: boolean; earlier: boolean; later: boolean; span: string; search: string; focus: string };
const AGENTS_VIEW = `JSON.stringify({ ...Object.fromEntries([...document.querySelectorAll(".pool")].map((c) => [c.dataset.p, {
    left: c.querySelector(".left").innerText.replace(/\\s+/g, " ").trim(), note: c.querySelector(".note").innerText.replace(/\\s+/g, " ").trim(), old: !!c.querySelector(".left .old"),
    peak: c.querySelector(".plot .peak")?.textContent ?? null, scale: [...c.querySelectorAll(".plot text.y")].map((t) => t.textContent), val: c.querySelector(".val")?.innerText ?? null,
    unread: c.querySelectorAll(".unread").length, wait: c.querySelectorAll(".wait:not(.still)").length, still: c.querySelectorAll(".wait.still").length, soft: c.querySelector(".plot .soft")?.textContent ?? null, said: c.querySelector(".plot").getAttribute("aria-valuetext") }])),
  updated: document.getElementById("updated").innerText, stale: document.getElementById("updated").classList.contains("stale"), at: document.getElementById("at").hidden ? null : document.getElementById("at").textContent,
  ruler: [...document.querySelectorAll(".limits .d")].map((d) => d.innerText.replace(/\\s+/g, " ")), days: document.getElementById("shown").textContent, wide: document.documentElement.scrollWidth - innerWidth,
  now: !document.getElementById("to-now").hidden, earlier: document.getElementById("earlier").getAttribute("aria-disabled") === "false", later: document.getElementById("later").getAttribute("aria-disabled") === "false",
  span: document.querySelector("#agents-span [aria-pressed=true]").textContent, search: location.search, focus: document.activeElement?.id || document.activeElement?.closest(".pool")?.id || "" })`;
const agentsView = (ok: (m: AgentsView) => boolean) => until(shared, AGENTS_VIEW, (m) => !!m.both && ok(m)) as Promise<AgentsView>;
const agentsRead = async () => JSON.parse(await shared.evaluate(AGENTS_VIEW)) as AgentsView;
const press = (id: string) => shared.evaluate(`document.querySelector(${JSON.stringify(id)}).click(); true`);
function agentsTest(name: string, body: (s: ReturnType<typeof serveAgents>) => Promise<void>, o: { scene?: AgentScene; width?: number; ms?: number } = {}) {
  test.skipIf(!chrome)("Agents per Mac: " + name, async () => {
    const s = serveAgents(o.scene), width = o.width ?? 1440;
    const { identifier } = await shared.send("Page.addScriptToEvaluateOnNewDocument", { source: `Date.now = () => ${AGENTS_NOW};
      { const every = setInterval; window.setInterval = (f, ms) => { if (ms === 60e3) window.minute = f; return every(f, ms); }; }` });
    try {
      await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
      await body(s);
    } finally {
      s.release();
      await shared.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await shared.send("Page.navigate", { url: "about:blank" });
      s.stop();
    }
  }, o.ms ?? 30_000);
}
// Any two words on the page that touch, and any that leave their card or the window.
const AGENTS_TOUCH = `(() => {
  const seen = (e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none" ? r : null; };
  const all = [...document.querySelectorAll(".top h1, .top .updated, .top .btn, #agents-span, .when .each, .weeks button, .limits .d:not(.under), #at, .pool h2, .left b, .left span, .note > span, .plot text, .val")]
    .filter((e) => e.textContent.trim() || e.matches("button")).map((e) => [e, seen(e)]).filter(([, r]) => r);
  const name = (e) => (e.id || e.className.baseVal || e.className || e.tagName) + ":" + e.textContent.trim().slice(0, 24), out = [];
  all.forEach(([a, p], i) => {
    if (p.left < -0.5 || p.right > innerWidth + 0.5) out.push(name(a) + " leaves the window");
    for (const [b, q] of all.slice(i + 1)) if (p.left < q.right - 0.5 && q.left < p.right - 0.5 && p.top < q.bottom - 2.5 && q.top < p.bottom - 2.5) out.push(name(a) + " on " + name(b));
  });
  return JSON.stringify(out);
})()`;

// A fixture can reuse a previous server's port, so Chrome may already have its versioned scripts.
async function loadWithoutCachedScripts(url: string) {
  await shared.send("Network.clearBrowserCache");
  await shared.goto(url);
}

agentsTest("three cards say how many work now, the last hour and a usual one, from one small answer and without overview.js", async (s) => {
  await loadWithoutCachedScripts(s.url);
  const m = await agentsView((x) => x.both.left.startsWith("9"));
  expect(m.both).toMatchObject({ left: "9 working now", note: expect.stringMatching(/^\d+ in the last hour usually \d+$/), scale: [expect.stringMatching(/^\d+$/), "0", "10"], unread: 0 });
  expect([m.m1.left, m.m4.left, m.updated, m.span, m.now, m.earlier, m.later]).toEqual(["3 working now", "6 working now", "Updated 17:37", "7d", false, true, false]);
  for (const c of [m.both, m.m1, m.m4]) expect(c.peak).toMatch(/^\d+ (Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d\d:00$/); // written on its own bar
  expect(m.ruler.at(-1)).toBe("Now");
  expect(s.state.paths.filter((p) => p.startsWith("/api/") || p.endsWith(".js")).sort()).toEqual(["/agents.js", "/api/agents-page", "/months.js", "/shell.js"]);
});

agentsTest("the kept answer is drawn while the next one is on its way, which then lands in the same elements", async (s) => {
  await shared.goto(s.url);
  await agentsView((m) => m.both.left.startsWith("9"));
  s.swap("zero");
  s.hold();
  const asked = s.state.asked;
  await shared.goto(s.url);
  const kept = await agentsRead(); // no waiting: what the page holds at its load event, with the request still open
  expect([kept.both.left, kept.updated, kept.both.peak !== null]).toEqual(["9 working now", "Updated 17:37", true]);
  await until(shared, `"{}"`, () => s.state.asked > asked);
  await shared.evaluate(`window.first = document.querySelector("#card-m1 .plot"); window.first.focus(); true`);
  s.release();
  const m = await agentsView((x) => x.both.left.startsWith("0"));
  expect([m.both.left, m.m1.note.startsWith("0 in the last hour usually"), m.focus]).toEqual(["0 working now", true, "card-m1"]);
  expect(await shared.evaluate(`window.first === document.querySelector("#card-m1 .plot")`)).toBe(true);
});

agentsTest("a server that has just started: today's numbers at once, its older days a moving band until they are read, a kept week left standing", async (s) => {
  s.restart();
  await shared.goto(s.url);
  const first = await agentsView((m) => m.both.left.startsWith("9"));
  expect([first.both.left, first.both.wait, first.both.still + first.both.unread, first.both.note, first.updated]).toEqual(["9 working now", 1, 0, "17 in the last hour", "Updated 17:37"]);
  await shared.evaluate(`document.querySelector("#card-m1 .plot").focus(); document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })); true`);
  expect((await agentsView((m) => m.at !== null)).m1.val).toBe("Reading…");
  await shared.evaluate(`document.activeElement.blur(); true`);
  s.state.older!.resolve();
  const full = await agentsView((m) => m.both.note.includes("usually") && m.both.wait === 0);
  expect(full.earlier).toBe(true);
  s.restart(); // the browser holds the whole week now
  const asked = s.state.asked;
  await shared.goto(s.url);
  await until(shared, `"{}"`, () => s.state.asked > asked + 1); // it has the short answer, and has come back for more
  expect(await agentsRead()).toMatchObject({ both: { left: "9 working now", unread: 0, wait: 0, peak: full.both.peak }, earlier: true });
});

agentsTest("days that could not be read say so, beside today's numbers", async (s) => {
  s.state.bad = true;
  s.restart();
  await shared.goto(s.url);
  const m = await agentsView((x) => x.both.still === 1);
  expect(m).toMatchObject({ stale: false, both: { left: "9 working now", wait: 0, unread: 0, soft: "Could not be read" }, m1: { still: 1, soft: "Could not be read" } });
  await shared.evaluate(`document.querySelector("#card-m1 .plot").focus(); document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })); true`);
  expect((await agentsView((x) => x.at !== null)).m1.val).toBe("Could not be read");
  expect(await shared.evaluate(`getComputedStyle(document.querySelector("#card-m1 .wait.still")).animationName`)).toBe("none");
});

agentsTest("a Refresh whose new count fails says at once that the numbers are the old ones", async (s) => {
  await shared.goto(s.url);
  await agentsView((m) => m.both.left.startsWith("9") && !m.stale);
  await until(shared, `JSON.stringify(document.getElementById("refresh-now").getAttribute("aria-busy"))`, (busy) => busy === "false");
  s.state.down = true; // the server itself answers, with 200 and the answer it still has
  await press("#refresh-now");
  expect(await agentsView((m) => m.stale)).toMatchObject({ updated: "Updated 17:37", both: { left: "9 working now" } });
  s.state.down = false;
  await press("#refresh-now");
  await agentsView((m) => !m.stale);
});

agentsTest("a first load that fails says No reading and no number; one that fails later keeps the numbers with their time", async (s) => {
  s.hold();
  await shared.goto(s.url);
  const wait = await agentsRead();
  expect([wait.both.left, wait.updated, wait.both.scale, wait.both.wait]).toEqual(["", "Reading…", [], 1]);
  s.state.fail = true;
  s.release();
  const none = await agentsView((m) => m.stale);
  expect([none.updated, none.both.left, none.m1.left, none.m4.note, none.earlier, none.m1.still, none.m1.soft]).toEqual(["No reading", "No reading", "No reading", "", false, 1, "Could not be read"]);
  s.state.fail = false;
  await press("#refresh-now");
  await agentsView((m) => m.both.left.startsWith("9") && !m.stale);
  s.state.fail = true;
  await press("#refresh-now");
  expect(await agentsView((m) => m.stale)).toMatchObject({ updated: "Updated 17:37", both: { left: "9 working now" } });
  // Twenty minutes on, with no newer answer: the number is from then, and nothing claims to be now.
  await shared.evaluate(`Date.now = () => ${AGENTS_NOW + 25 * 60_000}; window.minute(); true`);
  const old = await agentsView((m) => m.both.old);
  expect(old.both).toMatchObject({ left: "9 at 17:37", note: "" });
  expect([old.both.still, old.both.wait]).toEqual([1, 0]); // the hour that began since then
});

for (const [scene, want] of Object.entries({
  late: { m1: { left: "1 at 13:17", note: "No word from this Mac since 13:17", old: true, unread: 1 }, both: { left: "6 working now", note: expect.stringMatching(/ M1 not counted$/), unread: 1 }, m4: { unread: 0 } },
  never: { m1: { left: "No reading", note: "Nothing from this Mac in the last 30 days", scale: [], unread: 1 }, both: { left: "6 working now", note: expect.stringMatching(/ M1 not counted$/), unread: 1 }, m4: { unread: 0 } },
  none: { m1: { left: "No reading" }, m4: { left: "No reading" }, both: { left: "No reading", note: "", peak: null } },
  zero: { m1: { left: "0 working now" }, both: { left: "0 working now", note: expect.stringMatching(/^0 in the last hour usually/) } },
  young: { m1: { left: "3 working now", note: "5 in the last hour" }, both: { note: "17 in the last hour", unread: 1 }, earlier: false },
} as Record<AgentScene, object>))
  agentsTest(`the state "${scene}" in words`, async (s) => {
    await shared.goto(s.url);
    expect(await agentsView((m) => m.updated === "Updated 17:37" && !m.stale)).toMatchObject(want);
  }, { scene: scene as AgentScene });

agentsTest("one hand reads all three cards: by pointer, by keyboard, and gone again", async (s) => {
  await shared.goto(s.url);
  await agentsView((m) => m.both.left.startsWith("9"));
  const box = JSON.parse(await shared.evaluate(`JSON.stringify(document.querySelector("#card-m4 .plot").getBoundingClientRect())`));
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + 48 + (box.width - 48) * (150.5 / 168), y: box.y + 60 });
  const m = await agentsView((x) => x.at !== null);
  expect(m.at).toMatch(/^Sat 00:00 to 01:00$/); // the 151st of 168 bars, the last one from 17:00
  expect([m.both.val, m.m1.val, m.m4.val]).toEqual([expect.stringMatching(/^\d+ working(\n\d+ on both Macs)?$/), expect.stringMatching(/^\d+$/), expect.stringMatching(/^\d+$/)]);
  expect(m.m4.said).toBe(`Sat 00:00 to 01:00: ${m.m4.val}`);
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  expect((await agentsView((x) => x.at === null)).m1.val).toBeNull();
  await shared.evaluate(`document.getElementById("later").focus(); true`);
  await keyPress(shared, "Tab", 9);
  expect(await agentsView((x) => x.at !== null)).toMatchObject({ at: "Sat 17:00 to now", focus: "card-both" });
  for (const [key, code, at] of [["ArrowLeft", 37, "Sat 16:00 to 17:00"], ["PageUp", 33, "Fri 16:00 to 17:00"], ["Home", 36, "Sat 18:00 to 19:00"], ["End", 35, "Sat 17:00 to now"], ["ArrowRight", 39, "Sat 17:00 to now"]] as const) {
    await keyPress(shared, key, code);
    expect((await agentsView((x) => x.at === at)).at).toBe(at);
  }
  await keyPress(shared, "Escape", 27);
  const gone = await agentsView((x) => x.at === null);
  expect(gone.both.said).toMatch(/^9 working now, \d+ in the last hour, usually \d+, most \d+, /);
});

agentsTest("earlier weeks: the arrows, the way back to now, the oldest week, and 30 days", async (s) => {
  await shared.goto(s.url);
  const today = await agentsView((m) => m.both.left.startsWith("9"));
  const asked = s.state.asked;
  await press("#earlier");
  const back = await agentsView((m) => m.now);
  expect([back.later, back.earlier, back.both.left, back.ruler.includes("Now")]).toEqual([true, true, "9 working now", false]); // the number stays today's
  expect(back.days).toMatch(/^\d+ \w{3} to \d+ \w{3}$/);
  expect(back.both.peak).not.toBe(today.both.peak);
  for (let i = 0; i < 3; i++) await press("#earlier");
  const oldest = await agentsView((m) => !m.earlier);
  expect(oldest.both.unread).toBe(1); // before what the store keeps
  await press("#earlier"); // it stops there
  expect((await agentsRead()).ruler).toEqual(oldest.ruler);
  await shared.evaluate(`document.getElementById("to-now").focus(); true`);
  await press("#to-now");
  const now = await agentsView((m) => !m.now);
  expect([now.ruler, now.both.peak, now.focus, now.days]).toEqual([today.ruler, today.both.peak, "earlier", "Now"]);
  expect(s.state.asked).toBe(asked); // every week was already here
  await press("#earlier");
  await press('#agents-span [data-value="30d"]');
  const month = await agentsView((m) => m.span === "30d");
  expect([month.now, month.earlier, month.later, month.search, month.ruler.at(-1)]).toEqual([false, false, false, "?span=30d", "Now"]);
  expect(month.both.peak).toMatch(/^\d+ \w{3} \d+ \w{3}, (00:00 to 06:00|06:00 to 12:00|12:00 to 18:00|18:00 to (00:00|now))$/); // a bar is six hours
  await shared.goto(s.url + "?span=30d"); // a saved link opens the same span
  expect((await agentsView((m) => m.both.left.startsWith("9"))).span).toBe("30d");
  await press('#agents-span [data-value="7d"]');
  expect((await agentsView((m) => m.span === "7d")).search).toBe("");
});

agentsTest("September is Sep in every date, as each month has three letters", async (s) => {
  // Every date is one of September to this page, in the words its Chrome has for that month: "Sept" for short.
  const { identifier } = await shared.send("Page.addScriptToEvaluateOnNewDocument", { source: `{ const Real = Intl.DateTimeFormat, september = Date.UTC(${new Date(AGENTS_NOW).getUTCFullYear()}, 8, 15);
    Intl.DateTimeFormat = function (l, o = {}) { const f = new Real(l, o); return o.month === "short" || o.month === "long" ? { format: () => f.format(september) } : f; }; }` });
  try {
    await shared.goto(s.url);
    await agentsView((m) => m.both.left.startsWith("9"));
    await press("#earlier");
    const week = await agentsView((m) => m.now);
    expect([week.days, week.ruler[0]]).toEqual([expect.stringMatching(/^\d+ Sep to \d+ Sep$/), expect.stringMatching(/^\d+ Sep$/)]);
    await press('#agents-span [data-value="30d"]');
    const month = await agentsView((m) => m.span === "30d");
    expect(month.ruler.slice(0, -1).filter((d) => !/^\d+ Sep$/.test(d))).toEqual([]);
    expect(month.both.peak).toMatch(/ \d+ Sep, /);
  } finally { await shared.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }); }
});

agentsTest("going back, the days say their month, and the arrows stay with them on every width", async (s) => {
  await shared.goto(s.url);
  expect((await agentsView((m) => m.both.left.startsWith("9"))).ruler.join()).not.toMatch(/[A-Z][a-z]{2} \d+ [A-Z][a-z]{2}|^\d/);
  for (let i = 0; i < 4; i++) {
    await press("#earlier");
    const { ruler } = await agentsRead(), said = ruler.filter((d) => /^\d+ [A-Z][a-z]{2}$/.test(d));
    expect([i, ruler[0]]).toEqual([i, said[0]!]); // the first day shown
    expect(said.slice(1).every((d) => d.startsWith("1 "))).toBe(true);
    expect(ruler.filter((d) => /^[A-Z][a-z]{2} 1$/.test(d))).toEqual([]); // no first of a month without its name
  }
  for (const width of [390, 900, 1440]) {
    await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 400, deviceScaleFactor: 1, mobile: width < 600 });
    const top = `JSON.stringify((() => { const r = (q) => document.querySelector(q).getBoundingClientRect(); return { y: scrollY, arrow: r("#earlier").top, foot: r("#earlier").bottom, ruler: r(".ruler").top, days: r(".ruler").bottom, card: r("#card-m4").top }; })())`;
    await shared.evaluate("scrollTo(0, 260); true");
    const at = await until(shared, top, (m) => m.y > 200);
    expect([width, at.arrow >= 0, at.foot <= at.days, at.ruler >= 0 && at.ruler < 60]).toEqual([width, true, true, true]);
    await shared.evaluate("scrollTo(0, 0); true");
  }
});

agentsTest("on a phone every chart says the top of the one scale", async (s) => {
  await shared.goto(s.url);
  const m = await agentsView((x) => x.both.left.startsWith("9"));
  const seen = JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll(".plot text.y")].map((t) => { const r = t.getBoundingClientRect(), p = t.closest(".plot").getBoundingClientRect(); return [t.textContent, r.width > 0 && r.left >= p.left - 1 && r.top >= p.top]; }))`));
  expect(seen).toEqual([m.both, m.m1, m.m4].flatMap((c) => [[c.scale[0], true], ["10", true]]));
  expect(new Set(seen.map(([n]: [string]) => n)).size).toBe(2); // the same top on all three, and 10
}, { width: 390 });

for (const width of [1440, 390])
  agentsTest(`the same height is the same number on every card, with a line at 10 and how long a bar is beside the spans, ${width} px`, async (s) => {
    const seen = async () => JSON.parse(await shared.evaluate(`JSON.stringify((() => { const each = document.querySelector(".when .each")?.getBoundingClientRect(), span = document.getElementById("agents-span").getBoundingClientRect();
      return { each: document.querySelector(".when .each")?.textContent ?? null, beside: !!each && each.left > span.right && each.left - span.right < 20 && each.top < span.bottom && each.bottom > span.top,
        cards: [...document.querySelectorAll(".pool")].map((c) => { const box = c.getBoundingClientRect(), foot = c.querySelector(".edge").getBoundingClientRect().top, line = c.querySelector(".mark")?.getBoundingClientRect().top, ten = [...c.querySelectorAll(".plot text.y")].find((t) => t.textContent === "10")?.getBoundingClientRect();
          const [, n] = c.querySelector(".peak").textContent.match(/^(\\d+)/), top = Math.min(...[...c.querySelectorAll(".tower")].map((b) => b.getBoundingClientRect().top));
          return { line: foot - line, ten: !!ten && Math.abs(ten.top + ten.height / 2 - line) < 4 && ten.right <= box.right, one: (foot - top) / n }; }) }; })())`));
    await shared.goto(s.url);
    await agentsView((m) => m.both.left.startsWith("9"));
    for (const [span, words] of [["7d", "1h bars"], ["30d", "6h bars"]]) {
      await press(`#agents-span [data-value="${span}"]`);
      const { cards, ...rest } = await seen();
      expect([span, rest, cards.map((c: any) => c.ten)]).toEqual([span, { each: words, beside: true }, Array(3).fill(span === "7d")]); // on the taller scale of 30 days it would lie on the axis
      if (span === "7d") for (const c of cards) { expect(Math.abs(c.line - cards[0].line)).toBeLessThan(0.2); expect(Math.abs(c.one * 10 - c.line)).toBeLessThan(1); }
    }
  }, { width });

agentsTest("no words touch and nothing moves sideways, from 360 to 1920 px, in every state", async (s) => {
  const wrong: string[] = [];
  const check = async (what: string) => { for (const t of JSON.parse(await shared.evaluate(AGENTS_TOUCH))) wrong.push(`${what}: ${t}`); if ((await agentsRead()).wide > 0) wrong.push(what + ": sideways"); };
  for (const scene of ["usual", "late", "young"] as const) {
    s.swap(scene);
    await shared.evaluate("localStorage.clear(); true").catch(() => {}); // about:blank has no store
    await shared.goto(s.url);
    await agentsView((m) => m.updated === "Updated 17:37" && !m.stale);
    for (const width of [360, 375, 390, 412, 430, 560, 600, 768, 900, 1024, 1100, 1280, 1440, 1920]) {
      await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await shared.send("Runtime.evaluate", { expression: "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))", awaitPromise: true });
      const act = async (what: string, run: string) => { await shared.evaluate(run + "; true"); await check(`${scene} ${width} ${what}`); };
      await act("now", "0");
      for (const [i, key] of [["middle", "PageUp"], ["first bar", "Home"], ["last bar", "End"]] as const)
        await act(i, `{ const p = document.querySelector("#card-both .plot"); p.dispatchEvent(new KeyboardEvent("keydown", { key: "${key}", bubbles: true })); }`);
      await act("30d", `document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); document.querySelector('#agents-span [data-value="30d"]').click()`);
      await act("a week back", `document.querySelector('#agents-span [data-value="7d"]').click(); document.getElementById("earlier").click()`);
      await shared.evaluate(`document.getElementById("to-now").click(); true`);
    }
  }
  expect(wrong).toEqual([]);
}, { ms: 60_000 });

/** How far the lines under a card's big number stand from its left edge, the furthest. Only Usage limits puts them at the right, on a phone. */
const NOTE_ASIDE = `Math.round(Math.max(...[...document.querySelectorAll(".pool .note")].map((n) => [...n.children].find((e) => e.getClientRects().length)).filter(Boolean)
  .map((e) => e.getBoundingClientRect().left - document.querySelector(".pool .left").getBoundingClientRect().left)))`;
agentsTest("a finger: a tap reads, moving sideways reads on, scrolling reads nothing; every button is 44 px", async (s) => {
  await shared.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 });
  try {
    await shared.goto(s.url);
    await agentsView((m) => m.both.left.startsWith("9"));
    expect(await shared.evaluate(NOTE_ASIDE)).toBe(0);
    const box = JSON.parse(await shared.evaluate(`JSON.stringify(document.querySelector("#card-both .plot").getBoundingClientRect())`)), x = box.x + box.width / 2, y = box.y + 70;
    const touch = (type: string, px?: number, py = y) => shared.send("Input.dispatchTouchEvent", { type, touchPoints: px === undefined ? [] : [{ x: px, y: py }] });
    await touch("touchStart", x); await touch("touchEnd");
    const first = (await agentsView((m) => m.at !== null)).at;
    await touch("touchStart", x); await touch("touchMove", x + 20); await touch("touchMove", x + 60); await touch("touchEnd");
    expect((await agentsView((m) => m.at !== null && m.at !== first)).both.val).toMatch(/^\d+ working/);
    await shared.evaluate(`document.querySelector("#agents-view h1").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); true`);
    await agentsView((m) => m.at === null);
    await touch("touchStart", x); await touch("touchMove", x, y - 30); await touch("touchMove", x, y - 80); await touch("touchEnd");
    expect((await agentsRead()).at).toBeNull();
    await press("#earlier");
    expect(JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll("#agents-view button")].map((b) => [b.id || b.textContent, b.getBoundingClientRect()]).filter(([, r]) => r.height < 44 || r.width < 44).map(([n]) => n))`))).toEqual([]);
  } finally { await shared.send("Emulation.setTouchEmulationEnabled", { enabled: false }); }
}, { width: 390 });

agentsTest("other days slide in for a pointer, and are just there by keyboard and with less motion", async (s) => {
  await shared.goto(s.url);
  await agentsView((m) => m.both.left.startsWith("9"));
  const moving = async (detail: number, id = "earlier") => JSON.parse(await shared.evaluate(`document.getElementById("${id}").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: ${detail} })); JSON.stringify(document.querySelectorAll("#days, .plot .data").values().toArray().flatMap((e) => e.getAnimations()).length)`));
  expect(await moving(1)).toBe(4);
  expect(await moving(0, "to-now")).toBe(0);
  await shared.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  try { expect(await moving(1)).toBe(0); } finally { await shared.send("Emulation.setEmulatedMedia", { features: [] }); }
});

// ---------- the Spend page of today (spend.js), over an invented history (fixtures/spend.ts) ----------
const SPEND_NOW = SATURDAY - 2 * 864e5 + 37 * 60_000, spendToday = israelDay(SPEND_NOW), spendWeek = spendMonday(spendToday); // a Thursday, 17:37
function serveSpend(scene: SpendScene = "usual") {
  type Gate = ReturnType<typeof Promise.withResolvers<void>>;
  const state = { paths: [] as string[], asked: [] as string[], anew: 0, fail: false, old: false, gates: new Map<string, Gate>(), login: "fixture" };
  let at = SPEND_NOW;
  setSystemTime(new Date(at)); // the server's clock and the store's are one: a store that is behind has its numbers marked as old
  const server = serve(async (r) => {
    const { pathname, search } = new URL(r.url), mine = pathname === "/api/spend-page";
    state.paths.push(pathname);
    if (mine) {
      state.asked.push(search);
      if (r.headers.get("X-Tokenlayer-Refresh") === "1") state.anew++;
      const gate = state.gates.get(search), fail = state.fail;
      const headers = new Headers(r.headers);
      headers.set("Tailscale-User-Login", state.login);
      const answer = fail ? Response.json({ error: "Spend source unavailable" }, { status: 503 }) : await dashboard.handler(new Request(r, { headers }));
      if (state.old) answer.headers.set("X-Tokenlayer-Old", "1");
      await gate?.promise; // the answer is made, and late
      return answer;
    }
    const headers = new Headers(r.headers);
    headers.set("Tailscale-User-Login", state.login);
    return dashboard.handler(new Request(r, { headers }));
  });
  const make = (name: SpendScene) => spendDashboard({ scene: name, origin: server.url.origin, now: () => at });
  let dashboard = make(scene);
  const release = () => { for (const g of state.gates.values()) g.resolve(); state.gates.clear(); };
  return { url: server.url.origin + "/spend", state, stop: () => { release(); server.stop(true); setSystemTime(); }, swap: (name: SpendScene, later = 0) => { at += later; setSystemTime(new Date(at)); dashboard = make(name); },
    get store() { return dashboard.state; },
    hold: (search: string) => { state.gates.set(search, Promise.withResolvers<void>()); }, release };
}
type SpendView = { title: string; big: string; none: boolean; cost: string; note: string; doubt: string; key: string[]; labels: string[]; bars: number; faint: number; split: number; soft: string | null; wait: number; still: number; unread: number; rows: string[][]; empty: string | null; blank: number; more: string | null;
  val: string | null; row: string | null; at: string | null; ruler: string[]; days: string; updated: string; stale: boolean; busy: boolean; wide: number; now: boolean; earlier: boolean; later: boolean; span: string; by: string; search: string; focus: string; panel: string | null; said: string };
const SPEND_VIEW = `JSON.stringify((() => { const $ = (id) => document.getElementById(id), words = (e) => e ? e.innerText.replace(/\\s+/g, " ").trim() : "", shown = (e) => e && !e.hidden ? words(e) : null, on = (id) => $(id).getAttribute("aria-disabled") === "false"; if (!$("card-total")) return {};
  return { title: words($("h-total")), big: words(document.querySelector(".left")), none: $("big").classList.contains("none"), cost: shown($("money")) ?? "", note: words($("note")), doubt: shown($("doubt")) ?? "", key: [...document.querySelectorAll("#key li")].map(words),
    labels: [...document.querySelectorAll("#plot :is(.peak, .soft)")].map((t) => t.textContent), bars: document.querySelectorAll("#plot g:has(> .part)").length, faint: [...document.querySelectorAll("#plot g:has(> .part), #plot .part")].filter((e) => getComputedStyle(e).opacity !== "1").length, split: Math.round($("by").getBoundingClientRect().top + scrollY), soft: document.querySelector("#plot .soft")?.textContent ?? null,
    wait: document.querySelectorAll("#plot .wait:not(.still)").length, still: document.querySelectorAll("#plot .wait.still").length, unread: document.querySelectorAll("#plot .unread").length,
    rows: [...document.querySelectorAll("#list [data-i]")].map((r) => [...r.children].filter((c) => !c.matches(".track")).map(words)), empty: words(document.querySelector("#list .empty")) || null, blank: document.querySelectorAll("#list .blank").length, more: shown($("more")),
    val: document.querySelector("#plot .val")?.innerText ?? null, row: $("row-val").hidden ? null : $("row-val").innerText, at: $("at").hidden ? null : $("at").textContent, ruler: [...document.querySelectorAll(".limits .d")].map(words), days: $("shown").textContent,
    updated: words($("updated")), stale: $("updated").classList.contains("stale"), busy: $("refresh-now").getAttribute("aria-busy") === "true", wide: document.documentElement.scrollWidth - innerWidth, now: !$("to-now").hidden, earlier: on("earlier"), later: on("later"),
    span: $("span").querySelector("[aria-pressed=true]").textContent, by: $("by").querySelector("[aria-pressed=true]").textContent, search: location.search, focus: document.activeElement?.id ?? "", panel: getComputedStyle($("prices")).visibility === "visible" ? words($("prices")) : null, said: $("plot").getAttribute("aria-valuetext") }; })())`;
const spendSees = (ok: (m: SpendView) => boolean) => until(shared, SPEND_VIEW, (m) => !!m.title && ok(m)) as Promise<SpendView>;
const spendRead = async () => JSON.parse(await shared.evaluate(SPEND_VIEW)) as SpendView;
const spendKey = (id: string, key: string) => shared.evaluate(`document.getElementById("${id}").dispatchEvent(new KeyboardEvent("keydown", { key: "${key}", bubbles: true, cancelable: true })); true`);
const spendDay = (back: number) => spendAddDays(spendWeek, back);
/** What an earlier week is called: its month once when both ends share it, and its year when that is not the fixture's. */
function spendWeekName(monday: string) {
  const sunday = spendAddDays(monday, 6), word = (day: string) => `${Number(day.slice(8))} ${new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" }).format(Date.parse(day))}`;
  return `${monday.slice(0, 7) === sunday.slice(0, 7) ? Number(monday.slice(8)) : word(monday)} to ${word(sunday)}${sunday.slice(0, 4) === spendToday.slice(0, 4) ? "" : " " + sunday.slice(0, 4)}`;
}
/** A list that grows or folds away brings or takes the scrollbar: the page hears of its new width a frame later, and then closes what is being read. */
const twoFrames = () => shared.send("Runtime.evaluate", { expression: "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))", awaitPromise: true });
function spendTest(name: string, body: (s: ReturnType<typeof serveSpend>) => Promise<void>, o: { scene?: SpendScene; width?: number; ms?: number } = {}) {
  test.skipIf(!chrome)("Spend by project: " + name, async () => {
    const s = serveSpend(o.scene), width = o.width ?? 1440;
    // The page's clock, its minute, and every handler it puts on.
    const { identifier } = await shared.send("Page.addScriptToEvaluateOnNewDocument", { source: `Date.now = () => ${SPEND_NOW};
      { const every = setInterval; window.setInterval = (f, ms) => { if (ms === 60e3) window.minute = f; return every(f, ms); }; }
      { window.handlers = 0; const add = EventTarget.prototype.addEventListener; EventTarget.prototype.addEventListener = function (...a) { window.handlers++; return add.apply(this, a); }; }` });
    try {
      await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
      await body(s);
    } finally {
      s.release();
      await shared.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await shared.send("Page.navigate", { url: "about:blank" });
      s.stop();
    }
  }, o.ms ?? 30_000);
}

spendTest("the total, its price, a bar a day and the projects, from one small answer and without overview.js", async (s) => {
  await loadWithoutCachedScripts(s.url);
  const m = await spendSees((x) => x.rows.length > 0);
  expect(m).toMatchObject({ title: "This week", big: expect.stringMatching(/^\d+\.\d B tokens$/), cost: expect.stringMatching(/^\$\d,\d{3}\+ at API prices$/), bars: 4, faint: 0, updated: "Updated 17:37", stale: false, span: "Week", by: "Agent", now: false, earlier: true, later: false, doubt: "" });
  expect(m.ruler).toEqual(Array.from({ length: 7 }, (_, i) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", timeZone: "UTC" }).format(Date.parse(spendDay(i))).replace(",", "").replace(/^(\d+) (\w+)$/, "$2 $1")));
  expect(m.key[0]).toMatch(/^Claude \d+\.\d B \d+%$/);
  expect(m.rows[0]).toEqual(["harbour", expect.stringMatching(/^\d+\.\d B$/), expect.stringMatching(/^\$[\d,]+$/)]);
  expect(m.rows.find(([n]) => n === "orchard")![2]).toEndWith("+"); // it also ran a model without a price
  expect(s.state.paths.filter((p) => p.startsWith("/api/") || p.endsWith(".js")).sort()).toEqual(["/api/spend-page", "/months.js", "/shell.js", "/spend.js"]);
  // Tokens without a project of their own stand below the projects; the button counts and adds up what it holds back.
  const none = ["No folder recorded", "Other folders"], names = (x: SpendView) => x.rows.map(([n]) => n!), { rows } = await (await fetch(s.url.replace("/spend", "/api/spend-page"))).json() as { rows: { project: string; tokens: number }[] };
  const hidden = rows.filter((r) => !r.project.startsWith("(") && !names(m).includes(r.project)), n = hidden.reduce((sum, r) => sum + r.tokens, 0);
  expect([names(m).slice(-2).sort(), hidden.length > 1, m.more]).toEqual([none, true, `Show ${hidden.length} smaller projects ${(n / 1e6).toFixed(n < 9.95e6 ? 1 : 0)} M`]);
  await press("#more");
  const all = await spendSees((x) => x.rows.length > m.rows.length);
  expect([all.more, all.rows.length, names(all).slice(-2).sort()]).toEqual(["Show fewer", rows.length, none]);
});

spendTest("the kept copy is drawn while the next answer is on its way, and is this login's own", async (s) => {
  await shared.goto(s.url);
  const first = await spendSees((m) => m.rows.length > 0);
  s.swap("one");
  s.hold("?span=week");
  await shared.goto(s.url);
  const kept = await spendRead(); // no waiting: what the page holds at its load event, with the request still open
  expect([kept.big, kept.rows, kept.updated]).toEqual([first.big, first.rows, "Updated 17:37"]);
  await shared.evaluate(`window.first = document.getElementById("plot"); window.first.focus(); true`);
  s.release();
  const m = await spendSees((x) => x.rows.length === 1);
  expect([m.focus, m.more, await shared.evaluate(`window.first === document.getElementById("plot")`)]).toEqual(["plot", null, true]);
  // Another login on this browser sees nothing of it, and it is gone from the store.
  s.state.login = "other";
  s.hold("?span=week");
  await shared.goto(s.url);
  expect(await spendRead()).toMatchObject({ big: "", rows: [], blank: 6, wait: 1, updated: "Reading…", busy: true });
  expect(await shared.evaluate(`Object.keys(localStorage).filter((k) => k.startsWith("tokenlayer.spend")).length`)).toBe(0);
});

spendTest("no fault of a kept copy stops the page's question", async (s) => {
  await shared.goto(s.url);
  const good = await spendSees((m) => m.rows.length > 0);
  await shared.evaluate(`{ const k = Object.keys(localStorage).find((k) => k.startsWith("tokenlayer.spend")), all = JSON.parse(localStorage.getItem(k)); all.week.periods[0].agents = {}; localStorage.setItem(k, JSON.stringify(all)); } true`);
  await shared.goto(s.url);
  expect((await spendSees((m) => m.rows.length > 0)).rows).toEqual(good.rows);
  // A whole copy, and a fault while it is drawn.
  const { identifier } = await shared.send("Page.addScriptToEvaluateOnNewDocument", { source: `{ const real = Element.prototype.replaceChildren; window.faults = 0; Element.prototype.replaceChildren = function (...a) { if (!window.faults++) throw Error("A fault (test)"); return real.apply(this, a); }; }` });
  try {
    await shared.goto(s.url);
    expect((await spendSees((m) => m.rows.length > 0)).rows).toEqual(good.rows);
    expect([await shared.evaluate("window.faults > 1"), s.state.asked.length]).toEqual([true, 3]);
  } finally { await shared.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }); }
});

spendTest("after midnight the numbers of yesterday carry the mark, and new ones are asked for at once", async (s) => {
  s.swap("usual", israelDayStartUtcMs(spendAddDays(spendToday, 1)) - 5000 - SPEND_NOW);
  await shared.goto(s.url);
  expect(await spendSees((m) => m.rows.length > 0)).toMatchObject({ updated: "Updated 23:59", stale: false, bars: 4 });
  s.hold("?span=week");
  s.swap("usual", 10_000);
  await shared.evaluate(`{ const real = Date.now; Date.now = () => real() + 10e3; } window.minute(); true`);
  expect(await spendRead()).toMatchObject({ stale: true, bars: 4 });
  s.release();
  expect(await spendSees((m) => !m.stale)).toMatchObject({ bars: 5, updated: "Updated 00:00" });
});

spendTest("last Monday's copy is not drawn as this week", async (s) => {
  await shared.goto(s.url);
  await spendSees((m) => m.rows.length > 0);
  s.hold("?span=week");
  const { identifier } = await shared.send("Page.addScriptToEvaluateOnNewDocument", { source: `{ const real = Date.now; Date.now = () => real() + ${3.5 * 864e5}; }` }); // Monday
  try {
    await shared.goto(s.url);
    expect(await spendRead()).toMatchObject({ title: "This week", big: "", rows: [], wait: 1 });
  } finally { await shared.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }); }
});

spendTest("earlier weeks: the arrows, the way back to now, the old address, and off for the longer ranges", async (s) => {
  await shared.goto(s.url);
  const today = await spendSees((m) => m.rows.length > 0);
  await press("#earlier");
  const last = await spendSees((m) => m.title === "Last week" && m.rows.length > 0);
  expect(last).toMatchObject({ bars: 7, now: true, later: true, earlier: true, search: "" });
  expect(last.big).not.toBe(today.big);
  expect(last.ruler[0]).toMatch(/^\d+ [A-Z][a-z]+$/); // the first day says its month
  await press("#earlier");
  const name = spendWeekName(spendDay(-14));
  expect((await spendSees((m) => m.title === name && m.rows.length > 0)).days).toBe(name);
  expect(s.state.asked).toEqual(["?span=week", `?week=${spendDay(-7)}`, `?week=${spendDay(-14)}`]);
  await press("#later");
  expect((await spendSees((m) => m.title === "Last week")).big).toBe(last.big);
  await shared.evaluate(`document.getElementById("to-now").focus(); true`);
  await press("#to-now");
  expect(await spendSees((m) => !m.now)).toMatchObject({ big: today.big, focus: "earlier", days: "Now" });
  expect(s.state.asked).toHaveLength(3); // every week was already here
  await press("#earlier");
  for (const [value, title, bars] of [["30d", "Last 30 days", 30], ["90d", "Last 90 days", 14], ["all", "Since", 7]] as const) {
    await press(`#span [data-value="${value}"]`);
    const m = await spendSees((x) => x.title.startsWith(title) && x.rows.length > 0);
    expect([value, m.earlier, m.later, m.now, m.search, Math.abs(m.bars - bars) <= 1, m.faint]).toEqual([value, false, false, false, "?span=" + value, true, 0]);
    await press("#earlier");
    expect((await spendRead()).title).toBe(m.title);
  }
  for (const old of ["?spend=lastweek", "?span=lastweek"]) {
    await shared.goto(s.url + old);
    expect(await spendSees((m) => m.rows.length > 0)).toMatchObject({ title: "Last week", big: last.big, span: "Week", now: true });
  }
  await shared.goto(s.url + "?span=90d&by=model"); // a saved link opens the same range and split
  expect(await spendSees((m) => m.rows.length > 0)).toMatchObject({ span: "90d", by: "Model" });
});

spendTest("backfilled weeks enable Earlier even with a saved current week", async (s) => {
  const { history } = await import("./fixtures/spend");
  const rows = history(spendToday, 25); // Thursday back through Monday three weeks ago
  s.store.rows = rows.filter(r => r.day >= spendDay(-7));
  await shared.goto(s.url);
  await spendSees(m => m.rows.length > 0 && !m.busy);
  expect(await shared.evaluate(`JSON.parse(localStorage[Object.keys(localStorage).find(k => k.startsWith("tokenlayer.spend.1."))]).week.first_day`)).toBe(spendDay(-7));
  s.swap("usual", 1000);
  s.store.rows = rows;
  await shared.goto(s.url + "?spend=lastweek");
  await spendSees(m => m.title === "Last week" && m.rows.length > 0 && !m.busy);
  await press("#refresh-now");
  const m = await spendSees(v => s.state.anew > 0 && !v.busy);
  expect(m.stale).toBe(false);
  expect(m.earlier).toBe(true);
  s.hold(`?week=${spendDay(-14)}`);
  await press("#earlier");
  expect(await spendSees(v => v.busy)).toMatchObject({ earlier: true, rows: [] });
});

for (const span of ["week", "90d"] as const) spendTest(`an agent with a count is not called "Not recorded yet" in the same bar, ${span}`, async (s) => {
  const { usage } = await import("./fixtures/spend"), far = spendDay(-28);
  // Codex under T3's own name and an upper-case model on Tuesday, under its own name on Thursday: the store dates it from Thursday.
  s.store.rows = span === "week" ? [usage(spendDay(0), "harbour", "claude-code", "claude-opus-5-5", 30e6), usage(spendDay(1), "harbour", "t3-code", "GPT-6.1-SOL", 20e6, { harness: "t3" }), usage(spendDay(3), "harbour", "codex-cli", "gpt-6.1-sol", 10e6)]
    // Codex begins in the middle of a week that is one bar.
    : [usage(spendAddDays(far, -7), "harbour", "claude-code", "claude-opus-5-5", 30e6), usage(far, "harbour", "claude-code", "claude-opus-5-5", 30e6), usage(spendAddDays(far, 2), "harbour", "codex-cli", "gpt-6.1-sol", 20e6), usage(spendDay(0), "harbour", "claude-code", "claude-opus-5-5", 30e6)];
  await shared.goto(s.url + (span === "week" ? "" : "?span=90d"));
  await spendSees((m) => m.rows.length > 0 && !m.busy);
  const read: string[] = [];
  await shared.evaluate(`document.getElementById("plot").focus(); true`);
  await spendKey("plot", "Home");
  for (let i = 0; i < (span === "week" ? 7 : 14); i++) { read.push((await spendRead()).val ?? ""); await spendKey("plot", "ArrowRight"); }
  const counted = read.filter((v) => /^Codex\n/m.test(v));
  expect(counted.length).toBe(span === "week" ? 2 : 1);
  expect(counted.filter((v) => v.includes("Not recorded yet"))).toEqual([]);
  // The bar before it still says so, and none after it does.
  expect(read.map((v) => v.includes("Not recorded yet: Codex")).lastIndexOf(true)).toBe(read.indexOf(counted[0]!) - 1);
});

spendTest("a saved week keeps Earlier open after backfill until older records are removed", async (s) => {
  const { history } = await import("./fixtures/spend");
  const rows = history(spendToday, 25), recent = rows.filter(r => r.day >= spendDay(-7));
  s.store.rows = recent;
  await shared.goto(s.url + "?spend=lastweek");
  expect(await spendSees(m => m.rows.length > 0 && !m.busy)).toMatchObject({ earlier: false });
  s.swap("usual", 1000);
  s.store.rows = rows;
  await press("#to-now");
  await spendSees(m => !m.now && m.rows.length > 0 && !m.busy);
  await press("#earlier");
  expect(await spendSees(m => m.title === "Last week" && !m.busy)).toMatchObject({ earlier: true });
  expect(s.state.asked).toHaveLength(2);
  s.swap("usual", 1000);
  s.store.rows = recent;
  await press("#refresh-now");
  expect(await spendSees(m => s.state.anew > 0 && !m.busy)).toMatchObject({ stale: false, earlier: false });
});

spendTest("the first week on record is where the arrows stop, and a week before it says so", async (s) => {
  await shared.goto(s.url);
  expect(await spendSees((m) => m.rows.length > 0)).toMatchObject({ earlier: false, unread: 1, bars: 3 }); // Monday is before the first record
  await shared.goto(s.url + "?spend=lastweek");
  expect(await spendSees((m) => m.big === "No record")).toMatchObject({ note: expect.stringMatching(/^The first one is of \d+ \w+ \d{4}$/), cost: "", soft: null, empty: "No project on record.", earlier: false, later: true, bars: 0 });
}, { scene: "young" });

spendTest("one hand reads the chart and the days; the split changes bars, legend and projects together", async (s) => {
  await shared.goto(s.url);
  const m = await spendSees((x) => x.rows.length > 0), box = JSON.parse(await shared.evaluate(`JSON.stringify((() => { const r = document.getElementById("plot").getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width }; })())`));
  const move = (x: number, y: number) => shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  const over = (i: number) => move(box.x + 48 + (box.w - 48) * (i + 0.5) / 7, box.y + 70);
  await over(1);
  const tuesday = await spendSees((x) => x.val !== null);
  expect([tuesday.at, tuesday.val!.split("\n")[0]]).toEqual([m.ruler[1]!, expect.stringMatching(/^\d+\.\d B tokens$/)]);
  // The legend's order, in every split: a day's parts, and a project's below.
  const parts = (val: string) => val.split("\n").filter((_, i) => i % 2), legend = (x: SpendView) => x.key.map((k) => k.replace(/ [\d.]+ [BMK]\b.*$/, ""));
  const ordered = (val: string, x: SpendView) => expect(parts(val)).toEqual(legend(x).filter((k) => parts(val).includes(k)));
  ordered(tuesday.val!, m);
  expect(parts(tuesday.val!).length).toBeGreaterThan(1);
  await over(3);
  expect((await spendSees((x) => x.at !== tuesday.at)).at).toBe(m.ruler[3] + " so far");
  await over(5);
  expect((await spendSees((x) => x.val === "Still to come")).at).toBe(m.ruler[5]!);
  await move(2, 2);
  await spendSees((x) => x.at === null && x.val === null);
  await press('#by [data-by="location"]');
  const where = await spendSees((x) => x.by === "Where");
  expect([where.search, where.key.some((k) => k.startsWith("In T3 ")), where.big]).toEqual(["?by=location", true, m.big]);
  await over(1);
  const places = (await spendSees((x) => x.val !== null)).val!;
  ordered(places, where);
  expect(parts(places).length).toBeGreaterThan(2);
  await move(2, 2);
  await press('#by [data-by="model"]');
  expect((await spendSees((x) => x.by === "Model")).key.map((k) => k.split(" ")[0])).toEqual(expect.arrayContaining(["Opus", "GPT"]));
  await over(1);
  expect((await spendSees((x) => x.val !== null)).val).toMatch(/claude-opus-5-5\n/); // exact versions
  await move(2, 2);
  // A project: its whole name, its parts and what has no price.
  const at = (i: number) => shared.evaluate(`JSON.stringify(document.getElementById("p-${i}").getBoundingClientRect())`).then((x: string) => JSON.parse(x));
  const long = m.rows.findIndex(([n]) => n === LONG_NAME), orchard = m.rows.findIndex(([n]) => n === "orchard");
  let r = await at(long); await move(r.x + 400, r.y + 15);
  expect((await spendSees((x) => x.row !== null)).row).toContain(LONG_NAME);
  r = await at(orchard); await move(r.x + 400, r.y + 15);
  expect((await spendSees((x) => !!x.row?.startsWith("orchard"))).row).toMatch(/Opus\n[\d.]+ [BM] \d+%[^]*\d+ M have no price yet$/);
  await move(2, 2);
  await spendSees((x) => x.row === null);
});

spendTest("every handler is put on once: regrouping, a refresh and a step back add none", async (s) => {
  await shared.goto(s.url);
  const m = await spendSees((x) => x.rows.length > 0), handlers = () => shared.evaluate("window.handlers") as Promise<number>, before = await handlers();
  expect(before).toBeGreaterThan(20);
  for (const by of ["location", "model", "agent"]) await press(`#by [data-by="${by}"]`);
  await press("#refresh-now");
  await until(shared, `"{}"`, () => s.state.anew === 1);
  await spendSees((x) => !x.busy);
  await press("#earlier");
  await spendSees((x) => x.title === "Last week" && x.rows.length > 0);
  await press("#to-now");
  await press('#span [data-value="30d"]');
  await spendSees((x) => x.bars === 30);
  await press("#more");
  await press('#span [data-value="week"]');
  await shared.evaluate("window.minute(); true");
  // The long list has gone and its scrollbar with it: the page hears of its new width a frame later, and then closes what is being read.
  await shared.send("Runtime.evaluate", { expression: "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))", awaitPromise: true });
  await spendKey("plot", "Home"); await spendKey("list", "ArrowDown");
  const now = await spendRead();
  expect([await handlers(), now.title, now.at !== null, now.row!.split("\n")[0]]).toEqual([before, m.title, true, m.rows[0]![0]!]);
});

spendTest("a refresh that fails keeps the numbers and never looks fine; a range that was never read has none", async (s) => {
  await shared.goto(s.url);
  const good = await spendSees((m) => m.rows.length > 0);
  s.state.fail = true;
  await press("#refresh-now");
  expect(await spendSees((m) => m.stale)).toMatchObject({ big: good.big, rows: good.rows, updated: "Updated 17:37", busy: false });
  await press('#span [data-value="90d"]');
  expect(await spendSees((m) => m.still === 1)).toMatchObject({ big: "No reading", cost: "", updated: "No reading", stale: true, key: [], rows: [], empty: "The projects could not be read.", blank: 0 });
  await press('#span [data-value="week"]');
  expect(await spendSees((m) => m.title === "This week")).toMatchObject({ big: good.big, stale: true }); // still not renewed
  s.state.fail = false;
  await press("#refresh-now");
  await spendSees((m) => !m.stale && !m.busy);
  // The server has only an older count: its numbers, with the mark.
  s.state.old = true;
  await press("#refresh-now");
  expect((await spendSees((m) => m.stale)).big).toBe(good.big);
});

spendTest("a late answer changes nothing: not over a newer one, and not on another range", async (s) => {
  s.hold("?span=week");
  await shared.goto(s.url);
  await until(shared, `"{}"`, () => s.state.asked.length === 1);
  const slow = s.state.gates.get("?span=week")!;
  s.state.gates.clear();
  s.swap("one", 60_000);
  await press("#refresh-now");
  expect((await spendSees((m) => m.rows.length > 0)).rows).toHaveLength(1);
  slow.resolve(); // the first question's answer, of a minute ago
  await Bun.sleep(80);
  expect((await spendRead()).rows).toHaveLength(1);
  // A range left before its answer came: the one on the page stays, and the other is there when it is looked at again.
  s.hold("?span=all");
  await press('#span [data-value="all"]');
  expect(await spendSees((m) => m.span === "All")).toMatchObject({ wait: 1, rows: [], big: "" });
  await press('#span [data-value="week"]');
  s.release();
  await until(shared, `localStorage.getItem(Object.keys(localStorage).find((k) => k.startsWith("tokenlayer.spend")))`, (k) => !!k.all);
  expect((await spendRead()).title).toBe("This week");
  await press('#span [data-value="all"]');
  expect((await spendRead()).rows).toHaveLength(1);
});

for (const [scene, want] of [
  ["none", { big: "No record", note: "", soft: null, cost: "", bars: 0, rows: [], empty: "No project on record.", more: null, earlier: false }],
  ["idle", { big: "0 tokens", cost: "", bars: 0, soft: "No tokens recorded", rows: [], empty: "No project with tokens in these days.", earlier: true }],
  ["one", { rows: [["harbour", expect.any(String), expect.any(String)]], more: null, bars: 4 }],
  ["late", { doubt: "No word from the M1 since Wed 15:37", stale: false, bars: 4 }],
  ["still", { doubt: "No change to these numbers since 08:37", stale: false }],
] as const) spendTest(`the state "${scene}"`, async (s) => {
  await shared.goto(s.url);
  expect(await spendSees((m) => m.updated === "Updated 17:37")).toMatchObject(want as object);
}, { scene });

spendTest("by keyboard: the hand, the projects, and the prices, which Escape closes", async (s) => {
  await shared.goto(s.url);
  const m = await spendSees((x) => x.rows.length > 0);
  await twoFrames();
  await spendKey("plot", "ArrowLeft"); // from today
  expect(await spendRead()).toMatchObject({ at: m.ruler[2], said: expect.stringMatching(/^\w+ \d+: [\d.]+ B tokens, .*Claude/) });
  await spendKey("plot", "Escape");
  expect(await spendRead()).toMatchObject({ at: null, said: expect.stringMatching(/^This week, [\d.]+ B tokens, most on /) });
  await spendKey("list", "End");
  expect((await spendRead()).row!.split("\n")[0]).toBe(m.rows.at(-1)![0]!);
  await spendKey("list", "Escape");
  expect((await spendRead()).row).toBeNull();
  await shared.evaluate(`document.getElementById("money").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })); true`);
  const { panel } = await spendSees((x) => x.panel !== null);
  expect(panel).toMatch(/claude-opus-5-5 [\d.]+ B \$[\d,]+.*gpt-reserve \d+ M no price.*The \+ means \d+ M tokens have no price yet\. Not what you pay: the plans are flat\. Prices from Anthropic, \d+ \w+ and OpenAI, \d+ \w+\.$/);
  await shared.evaluate(`document.querySelector("#prices a").focus(); true`);
  expect((await spendRead()).panel).not.toBeNull();
  await shared.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`);
  expect(await spendSees((x) => x.panel === null)).toMatchObject({ focus: "money" });
});

// Any two words on the page that touch, and any that leave their card or the window.
const SPEND_TOUCH = AGENTS_TOUCH.replace("#agents-span", "#span").replace(".plot text, .val", ".seg, .accts, .key li, .plot text, .plot .val, #row-val, .project .name, .project .n, .project .c, .more, .empty");
spendTest("no words touch and nothing moves sideways, from 360 to 1920 px, in every state", async (s) => {
  expect(SPEND_TOUCH).toContain("#row-val");
  const wrong: string[] = [], stands = new Map<string, number>(); // where Agent, Where and Model are, which no split may change
  const check = async (what: string, over = false) => {
    // The readouts lie over what they read: those are looked at for the window's edges only.
    for (const t of JSON.parse(await shared.evaluate(SPEND_TOUCH)) as string[]) if (!over || t.endsWith("leaves the window")) wrong.push(`${what}: ${t}`);
    const m = await spendRead();
    if (m.wide > 0) wrong.push(what + ": sideways");
    return m;
  };
  for (const scene of ["usual", "late", "young", "none"] as const) {
    s.swap(scene);
    await shared.evaluate("localStorage.clear(); true").catch(() => {}); // about:blank has no store
    await shared.goto(s.url);
    await spendSees((m) => m.updated === "Updated 17:37");
    for (const span of ["30d", "90d", "all", "week"]) { await press(`#span [data-value="${span}"]`); await spendSees((m) => m.updated === "Updated 17:37" && m.blank === 0); }
    for (const width of [360, 375, 390, 412, 430, 560, 600, 768, 900, 1024, 1100, 1280, 1440, 1920]) {
      await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await shared.send("Runtime.evaluate", { expression: "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))", awaitPromise: true });
      for (const by of ["agent", "location", "model"]) for (const span of ["30d", "90d", "all", "week"]) {
        // Two frames only where the width did change: 672 times would be 20 seconds.
        if (await shared.evaluate(`(() => { const wide = () => document.documentElement.clientWidth, was = wide(); document.querySelector('#by [data-by="${by}"]').click(); document.querySelector('#span [data-value="${span}"]').click(); return wide() !== was; })()`)) await twoFrames();
        const { split } = await check(`${scene} ${width} ${span} by ${by}`), at = `${scene} ${width} ${span}`;
        if (split !== (stands.get(at) ?? split)) wrong.push(`${at} by ${by}: the buttons move by ${split - stands.get(at)!} px`);
        stands.set(at, stands.get(at) ?? split);
        for (const key of ["Home", "End"]) { await spendKey("plot", key); await check(`${scene} ${width} ${span} by ${by} ${key}`, true); }
        await spendKey("plot", "Escape");
      }
      for (const key of ["ArrowDown", "End"]) { await spendKey("list", key); await check(`${scene} ${width} project ${key}`, true); }
      await spendKey("list", "Escape");
      await shared.evaluate("scrollTo(0, 0); true"); // the last project was scrolled to; the ruler lies over what scrolls under it
      if ((await spendRead()).earlier) { await press("#earlier"); await spendSees((m) => m.now && m.blank === 0); await twoFrames(); await check(`${scene} ${width} a week back`); await press("#to-now"); }
    }
  }
  expect([...new Set(wrong)]).toEqual([]);
}, { ms: 120_000 });

spendTest("the days stand right under their bars on a phone and above the card on a desktop, also after a turn of the window", async (s) => {
  const where = async () => JSON.parse(await shared.evaluate(`JSON.stringify((() => { const box = (e) => e.getBoundingClientRect(), days = [...document.querySelectorAll("#days .d")].map(box), plot = box(document.getElementById("plot")), card = box(document.querySelector(".pool")), mid = (r) => (r.left + r.right) / 2, step = box(document.getElementById("days")).width / 7;
    return { gap: Math.min(...days.map((d) => d.top)) - plot.bottom, above: Math.max(...days.map((d) => d.bottom)) <= card.top, inside: days.every((d) => d.bottom < card.bottom && d.left >= card.left && d.right <= card.right), off: Math.max(...days.map((d, i) => Math.abs(mid(d) - plot.left - (i + 0.5) * step))), n: days.length }; })())`));
  await shared.goto(s.url);
  await spendSees((m) => m.rows.length > 0);
  await twoFrames();
  const small = await where();
  expect(small).toMatchObject({ n: 7, inside: true, above: false });
  expect(small.gap).toBeGreaterThanOrEqual(-10); // the drawing keeps a few empty pixels under its bars
  expect(small.gap).toBeLessThan(12);
  expect(small.off).toBeLessThan(1);
  for (const span of ["30d", "90d", "all"]) {
    await press(`#span [data-value="${span}"]`);
    await spendSees((m) => m.updated === "Updated 17:37" && m.blank === 0);
    expect([span, JSON.parse(await shared.evaluate(`JSON.stringify((() => { const p = document.getElementById("plot").getBoundingClientRect(); return [...document.querySelectorAll("#days .d")].filter((d) => { const r = d.getBoundingClientRect(); return r.left < p.left - 0.5 || r.right > p.right + 0.5; }).map((d) => d.textContent); })())`))]).toEqual([span, []]);
  }
  await press('#span [data-value="week"]');
  await shared.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await twoFrames();
  expect(await where()).toMatchObject({ n: 7, above: true });
}, { width: 390 });

spendTest("on a phone a silent Mac is named under the price, at the left like it", async (s) => {
  await shared.goto(s.url);
  expect((await spendSees((x) => x.rows.length > 0)).doubt).toContain("No word from the M1");
  expect(await shared.evaluate(NOTE_ASIDE)).toBe(0);
}, { scene: "late", width: 390 });

spendTest("a finger: a tap reads, scrolling reads nothing; every button is 44 px", async (s) => {
  await shared.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 });
  try {
    await shared.goto(s.url);
    const m = await spendSees((x) => x.rows.length > 0);
    const box = JSON.parse(await shared.evaluate(`JSON.stringify(document.getElementById("plot").getBoundingClientRect())`)), x = box.x + box.width * 1.5 / 7, y = box.y + 70;
    const touch = (type: string, px?: number, py = y) => shared.send("Input.dispatchTouchEvent", { type, touchPoints: px === undefined ? [] : [{ x: px, y: py }] });
    await touch("touchStart", x); await touch("touchEnd");
    expect((await spendSees((v) => v.at !== null)).at).toBe(m.ruler[1]!);
    await touch("touchStart", x); await touch("touchMove", x + 20); await touch("touchMove", x + box.width / 7); await touch("touchEnd");
    expect((await spendSees((v) => v.at !== m.ruler[1])).at).toBe(m.ruler[2]!);
    await shared.evaluate(`document.querySelector("h1").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); true`);
    await touch("touchStart", x); await touch("touchMove", x, y - 30); await touch("touchMove", x, y - 80); await touch("touchEnd");
    expect((await spendRead()).at).toBeNull();
    await press("#earlier");
    await spendSees((v) => v.now);
    expect(JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll("#projects-view button")].filter((b) => !b.closest("[hidden]")).map((b) => [b.id || b.textContent, b.getBoundingClientRect()]).filter(([, r]) => r.height < 44 || r.width < 44).map(([n]) => n))`))).toEqual([]);
  } finally { await shared.send("Emulation.setTouchEmulationEnabled", { enabled: false }); }
}, { width: 390 });

spendTest("other days slide in for a pointer, and are just there by keyboard and with less motion", async (s) => {
  await shared.goto(s.url);
  await spendSees((m) => m.rows.length > 0);
  const moving = async (detail: number, id = "earlier") => JSON.parse(await shared.evaluate(`document.getElementById("${id}").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: ${detail} })); JSON.stringify([document.getElementById("days"), document.querySelector("#plot .data")].flatMap((e) => e.getAnimations()).length)`));
  expect(await moving(1)).toBe(2);
  expect(await moving(0, "to-now")).toBe(0);
  await shared.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  try { expect(await moving(1)).toBe(0); } finally { await shared.send("Emulation.setEmulatedMedia", { features: [] }); }
});

// ---------- the Usage limits page of today (limits.js), over invented readings (fixtures/limits.ts) ----------
/** One origin over a dashboard that can be swapped for another scene; `hold` keeps the next answers back until it is let go. */
function serveLimits(scene: SceneName = "usual", warm = true) {
  const posted: string[] = [], state = { asked: 0, fail: false, gate: null as null | ReturnType<typeof Promise.withResolvers<void>>,
    reply: null as null | ((body: any) => Response | Promise<Response>), // gets the real answer and sends its own
    earlier: [] as number[], anew: [] as number[], away: false as boolean | number, slow: null as null | Promise<void>, // the earlier days: asked up to, those a Refresh wants anew, failing (all, or the one up to this time), held back
    late: null as null | Promise<void>, made: [] as number[], // an earlier answer that is made at once and handed out later; those that were made
    silent: false }; // the hub does not answer
  const server = serve(async (r) => {
    const { pathname, searchParams } = new URL(r.url), before = searchParams.get("before");
    if (r.method === "POST") posted.push(pathname);
    if (before) {
      state.earlier.push(Number(before));
      if (r.headers.get("X-Tokenlayer-Refresh") === "1") state.anew.push(Number(before));
      await state.slow;
      if (state.away === true || state.away === Number(before)) return Response.json({ error: "Hub unavailable (render test)" }, { status: 503 });
    } else if (pathname === "/api/limits") {
      state.asked++;
      if (state.gate) await state.gate.promise;
      if (state.fail) return Response.json({ error: "Hub unavailable (render test)" }, { status: 503 });
    }
    const headers = new Headers(r.headers);
    headers.set("Tailscale-User-Login", "fixture");
    if (state.reply) headers.delete("Accept-Encoding");
    if (pathname === "/api/limits" && !state.silent) await dashboard.ready();
    const late = state.late, answer = await dashboard.handler(new Request(r, { headers }));
    if (before) { state.made.push(Number(before)); await late; }
    return pathname === "/api/limits" && !before && state.reply ? state.reply(await answer.json()) : answer;
  });
  // The server has had its average weeks since long before the page comes, unless a test is about the moment they arrive.
  const make = (name: SceneName) => {
    const d = limitsDashboard({ scene: name, origin: server.url.origin, silent: () => state.silent });
    let done: Promise<void> | undefined;
    return { ...d, ready: () => done ??= (async () => { for (let i = 0; warm && i < 100 && (await d.ask("/api/limits")).headers.has("X-Tokenlayer-Pending"); i++) await Bun.sleep(5); })() };
  };
  let dashboard = make(scene);
  return { url: server.url.origin + "/", posted, state, ask: (path: string, init?: RequestInit) => dashboard.ask(path, init), stop: () => { state.gate?.resolve(); server.stop(true); }, swap: (name: SceneName) => { dashboard = make(name); }, get store() { return dashboard.state; },
    hold() { state.gate = Promise.withResolvers<void>(); }, release() { state.gate?.resolve(); state.gate = null; } };
}
type LimitsView = Record<"claude" | "codex" | "antigravity" | "grok", { left: string; note: string; words: string[]; quiet: string[]; amber: string[]; val: string | null; panel: string | null; seg: string[] }> &
  { updated: string; at: string | null; focus: string; days: number; ruler: string[]; wide: number };
const LIMITS = `JSON.stringify({ ...Object.fromEntries([...document.querySelectorAll(".pool")].map((c) => [c.id, {
    left: c.querySelector(".left").innerText.replace(/\\s+/g, " ").trim(), note: c.querySelector(".note").innerText,
    words: [...c.querySelectorAll(".plot text:not(.y, .quiet)")].map((t) => t.textContent), quiet: [...c.querySelectorAll(".plot .quiet")].map((t) => t.textContent), amber: [...c.querySelectorAll(".plot .act")].map((t) => t.textContent), val: c.querySelector(".val")?.innerText ?? null,
    panel: getComputedStyle(c.querySelector(".pop")).visibility === "visible" ? c.querySelector(".pop").innerText : null,
    seg: [...c.querySelectorAll(".seg button")].map((x) => x.innerText.replace(/\\s+/g, " ") + (x.getAttribute("aria-pressed") === "true" ? "*" : "")) }])),
  updated: document.getElementById("updated").innerText, at: document.getElementById("at").hidden ? null : document.getElementById("at").textContent,
  focus: document.activeElement?.closest(".pool")?.id + " " + (document.activeElement?.className || document.activeElement?.innerText),
  days: document.querySelectorAll(".limits .d").length, ruler: [...document.querySelectorAll(".limits .d")].map((d) => d.textContent), wide: document.documentElement.scrollWidth - innerWidth })`;
const limitsView = (ok: (m: LimitsView) => boolean) => until(shared, LIMITS, (m) => !!m.claude && ok(m)) as Promise<LimitsView>;
const limitsRead = async () => JSON.parse(await shared.evaluate(LIMITS)) as LimitsView;
/** A minute passes and the page is looked at again: what makes a visible page ask for the next answer. */
const minuteLater = `{ const real = Date.now; Date.now = () => real() + 60e3; document.dispatchEvent(new Event("visibilitychange")); } true`;
const pageClock = (ms: number) => shared.evaluate(`{ const real = Date.now; Date.now = () => real() + ${ms}; } true`);
const pageMinute = () => shared.evaluate(`window.minute(); true`); // the page's own minute, without waiting for it
const lookAway = (away: boolean) => shared.evaluate(`${away ? `Object.defineProperty(document, "hidden", { configurable: true, get: () => true })` : "delete document.hidden"}; document.dispatchEvent(new Event("visibilitychange")); true`);
const keptAnswer = async () => JSON.parse(await shared.evaluate(`localStorage.getItem("tokenlayer.limits.1") ?? "null"`));
/** The page's words depend on the weekday and the hour, so both sides stand at one time (LIMITS_CLOCK picks another). */
const LIMITS_NOW = Number(process.env.LIMITS_CLOCK) || SATURDAY;
function limitsTest(name: string, body: (s: ReturnType<typeof serveLimits>) => Promise<void>, o: { scene?: SceneName; width?: number; ms?: number; warm?: boolean } = {}) {
  test.skipIf(!chrome)("Usage limits: " + name, async () => {
    const s = serveLimits(o.scene, o.warm), width = o.width ?? 1440;
    setSystemTime(LIMITS_NOW);
    const { identifier } = await shared.send("Page.addScriptToEvaluateOnNewDocument", { source: `Date.now = () => ${LIMITS_NOW};
      { const every = setInterval; window.setInterval = (f, ms) => { if (ms === 60e3) window.minute = f; return every(f, ms); }; }` });
    try {
      await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
      await body(s);
    } finally {
      s.release();
      setSystemTime();
      await shared.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await shared.send("Page.navigate", { url: "about:blank" });
      s.stop();
    }
  }, o.ms ?? 30_000);
}

limitsTest("the kept answer is drawn while the next one is still on its way, which then lands in the same elements", async (s) => {
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left === "66% left of 200%");
  s.swap("never");
  s.hold();
  const asked = s.state.asked;
  await shared.goto(s.url);
  // No waiting here: what the page holds at its load event, with the request still open.
  const kept = await limitsRead();
  expect(kept.claude).toMatchObject({ left: "66% left of 200%", note: "Burn 2.3%/h\navg 1.0", seg: ["All models 66%*", "Fable 131%"] });
  expect(kept.claude.words).toEqual(["Back Mon 04:18", "Empty Sun 22:00"]);
  expect(kept.updated).toBe("Updated 17:00");
  expect(kept.days).toBeGreaterThan(9);
  await until(shared, `"{}"`, () => s.state.asked > asked);
  await shared.evaluate(`window.first = document.getElementById("claude"); true`);
  s.release();
  expect((await limitsView((m) => m.claude.left === "193% left of 200%")).codex.left).toBe("97% left");
  expect(await shared.evaluate(`window.first === document.getElementById("claude")`)).toBe(true);
});

limitsTest("a new answer keeps the open panel, the address shown in it, the switch and the focus", async (s) => {
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  await shared.evaluate(`document.querySelector("#claude [data-limit=fable]").click(); document.querySelector("#claude .accts").click(); true`);
  await shared.evaluate(`{ const b = document.querySelectorAll("#claude .mail button")[1]; b.focus(); b.click(); } true`);
  const open = await limitsView((m) => !!m.claude.panel?.includes("@"));
  expect(open.claude.panel).toContain("south@lantern.example");
  expect(open.claude.panel).not.toContain("north@harbor.example");
  s.swap("never");
  await shared.evaluate(minuteLater);
  const after = await limitsView((m) => m.claude.left.startsWith("197%"));
  expect(after.claude.panel).toContain("south@lantern.example");
  expect(after.claude.panel).toContain("98%");
  expect(after.claude.seg[1]).toBe("Fable 197%*");
  expect(after.focus).toBe("claude Hide");
  // Closed, the address is gone from the page; it was never in the kept answer.
  await shared.evaluate(`document.querySelector("#codex h2").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); true`);
  await limitsView((m) => m.claude.panel === null);
  expect(await shared.evaluate(`document.body.textContent.includes("@") || JSON.stringify(localStorage).includes("@")`)).toBe(false);
});

limitsTest("a new answer keeps the readout at its time and gives it the new numbers", async (s) => {
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  const box = JSON.parse(await shared.evaluate(`JSON.stringify(document.querySelector("#codex .plot").getBoundingClientRect())`));
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + box.width * 0.9, y: box.y + 40 });
  const before = await limitsView((m) => m.at !== null);
  for (const id of ["claude", "codex", "antigravity", "grok"] as const) expect(before[id].val).toMatch(/^\d+%/);
  s.swap("never");
  await shared.evaluate(minuteLater);
  const after = await limitsView((m) => m.claude.left.startsWith("193%"));
  expect(after.at).toBe(before.at);
  expect(after.codex.val).toMatch(/^9\d%/);
  expect(after.codex.val).not.toBe(before.codex.val);
});

limitsTest("a fresh zero balance still shows its reading time in details", async (s) => {
  const { limit } = await import("../../src/limits/history");
  const at = LIMITS_NOW - 1000;
  s.state.reply = body => {
    const card = body.cards.find((c: any) => c.provider === "codex");
    const account = card.limits[0].each[0].account;
    card.limits[0] = limit("weekly", "Codex", [{ account, refills: false,
      rows: [{ at, left: 0, reset: LIMITS_NOW + 3_600_000 }] }], LIMITS_NOW);
    return Response.json(body);
  };
  await shared.goto(s.url);
  await limitsView(m => m.codex.left.startsWith("0%"));
  await press("#codex .accts");
  const m = await limitsView(v => v.codex.panel !== null);
  expect(m.codex.left).toStartWith("0%");
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" }).format(at);
  expect(m.codex.panel).toContain("Read " + time);
});

limitsTest("both accounts empty", async (s) => {
  await shared.goto(s.url);
  const m = await limitsView((v) => v.claude.left !== "");
  expect(m.claude).toMatchObject({ left: "0% left of 200%", note: "Back Sun 04:00", amber: ["Empty now"], seg: ["All models 0%*", "Fable 0%"] });
  expect(m.claude.words[0]).toBe("Back Sun 04:00");
  expect(m.claude.words[1]).toBe("Empty now");
  expect(m.claude.quiet).toHaveLength(2); // the second reset is two days on: its label moves aside of "Back"
  expect(m.antigravity).toMatchObject({ left: "58% left" });
  expect(m.antigravity.note).toMatch(/^Paused until \d\d:\d\d, 5-hour limit$/);
  await shared.evaluate(`document.querySelector("#claude [data-limit=fable]").click(); document.querySelector("#claude .accts").click(); true`);
  expect((await limitsView((v) => v.claude.panel !== null)).claude.panel).toContain("All models empty");
}, { scene: "empty" });

limitsTest("nothing runs out", async (s) => {
  await shared.goto(s.url);
  const m = await limitsView((v) => v.claude.left !== "");
  for (const id of ["claude", "codex", "antigravity", "grok"] as const) {
    expect(m[id].words.at(-1)).toMatch(/^Not empty by \w{3} \d+$/);
    expect(m[id].words.join()).not.toMatch(/Empty|Back/);
  }
  expect(m.codex.words[0]).toMatch(/^Resets .* 9\d% left · avg \d\d%$/);
}, { scene: "never" });

limitsTest("an unknown number says No reading, never 0, in the card, the switch and the readout", async (s) => {
  await shared.goto(s.url);
  const m = await limitsView((v) => v.codex.left !== "");
  // One of Claude's two accounts was never read: the other one's line stays, and the note says why there is no sum.
  for (const [id, note] of [["claude", "1 of 2 accounts read"], ["antigravity", ""]] as const) expect(m[id]).toMatchObject({ left: "No reading", note, words: [] });
  expect(m.claude.seg).toEqual(["All models –*", "Fable –"]);
  expect(m.grok.words).toEqual(["Reset not known"]);
  const box = JSON.parse(await shared.evaluate(`JSON.stringify(document.querySelector("#codex .plot").getBoundingClientRect())`));
  for (const [share, words, claude, grok] of [[0.1, "No reading", /^\d\d%$/, /^8\d%$/], [0.9, "Not known", /^Not known$/, /^Not known$/]] as const) {
    await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + 60 + (box.width - 60) * share, y: box.y + 40 });
    const r = await limitsView((v) => v.antigravity.val === words);
    expect(r.claude.val).toMatch(claude);
    expect(r.grok.val).toMatch(grok);
  }
}, { scene: "unknown" });

limitsTest("the first visit shows its empty frames in place, and says No reading only once the read failed", async (s) => {
  s.hold();
  s.state.fail = true;
  await shared.goto(s.url);
  const waiting = await limitsRead(), box = `JSON.stringify([...document.querySelectorAll(".pool")].map((c) => { const r = c.getBoundingClientRect(); return [r.top, r.height]; }))`;
  const frames = await shared.evaluate(box);
  expect([waiting.updated, waiting.claude.left, waiting.grok.left]).toEqual(["Reading…", "", ""]);
  s.release();
  const failed = await limitsView((m) => m.claude.left !== "");
  expect([failed.updated, failed.claude.left, failed.grok.left]).toEqual(["No reading", "No reading", "No reading"]);
  s.state.fail = false;
  await shared.evaluate(`document.getElementById("refresh-now").click(); true`);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  // Nothing jumps from the first frame to the numbers.
  expect(await shared.evaluate(box)).toBe(frames);
});

limitsTest("a failed read keeps the numbers and marks when they are from", async (s) => {
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  s.state.fail = true;
  await shared.evaluate(minuteLater);
  await until(shared, `JSON.stringify({ stale: !!document.querySelector("#updated.stale svg") })`, (m) => m.stale);
  const m = await limitsRead();
  expect(m.claude.left).toBe("66% left of 200%");
  expect(m.updated).toMatch(/^Updated \d\d:\d\d$/);
});

limitsTest("one Refresh also asks agy; a hidden page asks for nothing", async (s) => {
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  const idle = `JSON.stringify({ busy: document.getElementById("refresh-now").getAttribute("aria-busy") })`;
  await until(shared, idle, (m) => m.busy === "false");
  expect(await shared.evaluate(`document.querySelectorAll("main .refresh").length`)).toBe(1);
  await shared.evaluate(`document.getElementById("refresh-now").click(); true`);
  await until(shared, idle, (m) => m.busy === "false");
  expect(s.posted).toEqual(["/api/refresh"]);
  const asked = s.state.asked;
  await shared.evaluate(`Object.defineProperty(document, "hidden", { configurable: true, get: () => true }); true`);
  await shared.evaluate(minuteLater);
  await shared.evaluate(`window.minute(); true`); // the page's own minute, without waiting for it
  await Bun.sleep(150);
  expect(s.state.asked).toBe(asked);
  await shared.evaluate(`delete document.hidden; document.dispatchEvent(new Event("visibilitychange")); true`);
  await until(shared, `"{}"`, () => s.state.asked > asked);
  expect(s.state.asked).toBeGreaterThan(asked);
});

limitsTest("the keyboard: panel, switch and the line, moment to moment", async (s) => {
  const key = async (name: string, code: number, modifiers = 0) => {
    await shared.send("Input.dispatchKeyEvent", { type: "keyDown", key: name, code: name, windowsVirtualKeyCode: code, modifiers, ...(name === "Enter" ? { text: "\r" } : {}) });
    await shared.send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name, windowsVirtualKeyCode: code, modifiers });
  };
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  await shared.evaluate(`document.getElementById("refresh-now").focus(); true`);
  for (const id of ["earlier", "later"]) { await key("Tab", 9); expect(await shared.evaluate("document.activeElement.id")).toBe(id); }
  await key("Tab", 9);
  let m = await limitsRead();
  expect(m.focus).toBe("claude accts");
  expect(m.claude.panel).toContain("harbor.example");
  await key("Tab", 9);
  m = await limitsRead();
  expect([m.focus, !!m.claude.panel]).toEqual(["claude Show email", true]);
  await key("Escape", 27);
  m = await limitsRead();
  expect([m.focus, m.claude.panel]).toEqual(["claude accts", null]);
  await shared.evaluate(`document.querySelector("#claude [data-limit=fable]").focus(); true`);
  await key("Enter", 13);
  expect((await limitsView((v) => v.claude.left.startsWith("131%"))).claude.seg[1]).toBe("Fable 131%*");
  await key("Tab", 9);
  const said = () => shared.evaluate(`document.querySelector("#claude .plot").getAttribute("aria-valuetext")`);
  const seen = [await said()];
  for (const [name, code] of [["PageDown", 34], ["PageDown", 34], ["PageUp", 33], ["PageUp", 33], ["ArrowRight", 39], ["Home", 36]] as const) { await key(name, code); seen.push(await said()); }
  expect(seen[0]).toMatch(/: 131%$/);
  expect(seen[1]).toMatch(/^Sun \d+ \w+, 22:00: 0%, avg \d\d%$/); // All models is empty from here until harbor's week resets, so Fable too
  expect(seen[2]).toMatch(/: 100%, harbor\.example resets, \+5\d%, avg \d+%$/);
  expect(seen[3]).toBe(seen[1]);
  expect(seen[4]).toBe(seen[0]);
  expect(seen[5]).toMatch(/^Sat \d+ \w+, 18:00: 130%, avg \d+%$/);
  expect(seen[6]).toBe(seen[0]);
  for (const id of ["codex", "grok"] as const) expect((await limitsRead())[id].val).toMatch(/^\d+%$/);
  await key("Escape", 27);
  expect((await limitsRead()).at).toBeNull();
});

limitsTest("reduced motion moves nothing", async (s) => {
  await shared.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  try {
    await shared.goto(s.url);
    await limitsView((m) => m.claude.left.startsWith("66%"));
    const running = await shared.evaluate(`{ const b = document.querySelector("#claude [data-limit=fable]"), a = document.querySelector("#codex .accts");
      for (const x of [b, a]) x.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      JSON.stringify(document.getAnimations().map((x) => x.transitionProperty ?? "script")); }`);
    expect(JSON.parse(running).filter((p: string) => !/color|shadow|opacity|visibility/.test(p))).toEqual([]);
  } finally { await shared.send("Emulation.setEmulatedMedia", { features: [] }); }
});

limitsTest("old links land on the page, at their provider", async (s) => {
  for (const hash of ["#limits", "#codex", "#grok"]) {
    await shared.goto("about:blank");
    await shared.goto(s.url + hash);
    await limitsView((m) => m.claude.left.startsWith("66%"));
    if (hash === "#limits") expect(await shared.evaluate("location.hash")).toBe("");
    else expect(await shared.evaluate(`document.querySelector(":target")?.id`)).toBe(hash.slice(1));
  }
});

limitsTest("a late answer never replaces a newer one, on the page or in the store", async (s) => {
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  // The page's minute asks and is held up; Refresh asks after it and is answered first.
  const slow = Promise.withResolvers<void>();
  let held = 0;
  s.state.reply = async (body) => { held++; await slow.promise; return Response.json({ ...body, at: body.at + 1000 }); };
  await pageClock(60e3);
  await pageMinute();
  await until(shared, `"{}"`, () => held === 1);
  s.state.reply = (body) => Response.json({ ...body, at: body.at + 2000 });
  s.swap("never");
  await shared.evaluate(`document.getElementById("refresh-now").click(); true`);
  await limitsView((m) => m.claude.left.startsWith("193%"));
  const kept = await keptAnswer();
  slow.resolve();
  await Bun.sleep(150);
  expect((await limitsRead()).claude.left).toBe("193% left of 200%");
  expect(await keptAnswer()).toEqual(kept);
  // Asked last, but worked out before what is drawn.
  s.swap("usual");
  s.state.reply = (body) => Response.json({ ...body, at: body.at - 60e3 });
  const asked = s.state.asked;
  await pageClock(60e3);
  await pageMinute();
  await until(shared, `"{}"`, () => s.state.asked > asked);
  await Bun.sleep(150);
  expect((await limitsRead()).claude.left).toBe("193% left of 200%");
  expect(await keptAnswer()).toEqual(kept);
});

limitsTest("half an answer, or one of the wrong kind, changes nothing: the last good one stays, marked late", async (s) => {
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  const kept = await keptAnswer(), cards = `document.getElementById("cards").innerHTML`, drawn = await shared.evaluate(cards);
  const damage: Record<string, (b: any) => void> = {
    "only the Claude card": (b) => { b.cards = b.cards.slice(0, 1); },
    "a limit without left": (b) => { delete b.cards[1].limits[0].left; },
    "a limit is missing": (b) => { b.cards[0].limits.pop(); },
    "a burn without its number": (b) => { b.cards[1].limits[0].burn = {}; },
    "a burn that is a word": (b) => { b.cards[1].limits[0].burn = { per_h: "2" }; },
    "a point without a level": (b) => { b.cards.find((c: any) => c.provider === "grok").limits[0].future[0] = [b.at]; },
    "no resets": (b) => { b.cards.find((c: any) => c.provider === "antigravity").limits[1].resets = null; },
    "markup for a number": (b) => { b.cards[1].limits[0].capacity = '100"/><image class="in"/>'; },
    "a time that is none": (b) => { b.cards[0].limits[0].resets[0].t = Number.MAX_VALUE; },
    "no answer": (b) => { b.at = null; },
    "an address as an allowance": (b) => { b.cards.find((c: any) => c.provider === "grok").extra[0].label = "someone@example.com"; },
    "another kind of line": (b) => { b.cards[1].limits[0].past[0].kind = "guessed"; },
  };
  for (const [name, harm] of Object.entries(damage)) {
    s.state.reply = (body) => { body.at += 1000; for (const c of body.cards) for (const l of c.limits) if (l.left !== null) l.left = 1; harm(body); return Response.json(body); };
    await shared.evaluate(`document.getElementById("updated").classList.remove("stale"); document.getElementById("refresh-now").click(); true`);
    await until(shared, `JSON.stringify({ stale: !!document.querySelector("#updated.stale") && document.getElementById("refresh-now").getAttribute("aria-busy") === "false" })`, (m) => m.stale);
    expect([name, await shared.evaluate(cards) === drawn]).toEqual([name, true]);
    expect([name, await keptAnswer()]).toEqual([name, kept]);
  }
  s.state.reply = null;
  s.swap("never");
  await shared.evaluate(`document.getElementById("refresh-now").click(); true`);
  await limitsView((m) => m.claude.left.startsWith("193%"));
}, { ms: 60_000 });

limitsTest("words from the answer are only ever text", async (s) => {
  const evil = '"><img class="in" src="/favicon.ico"><b class="in">x</b>';
  s.state.reply = (body) => {
    const [claude, codex, grok] = body.cards, who = claude.who ?? body.who;
    for (const id of Object.keys(who)) who[id].name = evil;
    claude.name = claude.limits[0].label = codex.limits[0].label = evil;
    grok.extra[0].label = evil;
    body.cards.push({ ...codex, provider: evil });
    return Response.json(body);
  };
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  await shared.evaluate(`for (const b of document.querySelectorAll(".accts")) b.click(); document.querySelector("#claude .plot").focus(); true`);
  const box = JSON.parse(await shared.evaluate(`JSON.stringify(document.querySelector("#claude .plot").getBoundingClientRect())`));
  for (const m of (await keptAnswer()).cards[0].limits[0].resets.slice(0, 1))
    await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + 48 + (box.width - 48) * (4 * 24 * 36e5 + m.t - LIMITS_NOW) / (14 * 24 * 36e5), y: box.y + 40 });
  expect((await limitsView((m) => m.claude.val !== null)).claude.panel).toContain(evil);
  expect(await shared.evaluate(`document.querySelectorAll(".in").length + ":" + document.querySelectorAll(".pool").length`)).toBe("0:4");
});

limitsTest("looked at again, the page asks at once when its answer is older than 15 s", async (s) => {
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  await until(shared, `JSON.stringify({ busy: document.getElementById("refresh-now").getAttribute("aria-busy") })`, (m) => m.busy === "false");
  const asked = s.state.asked;
  await lookAway(true);
  await pageClock(10e3);
  await lookAway(false);
  await Bun.sleep(100);
  expect(s.state.asked).toBe(asked);
  await lookAway(true);
  await pageClock(6e3);
  await lookAway(false);
  await until(shared, `"{}"`, () => s.state.asked > asked);
  expect(s.state.asked).toBe(asked + 1);
});

limitsTest("a hidden page asks for nothing: not at its first load, and not between two tries", async (s) => {
  const { identifier } = await shared.send("Page.addScriptToEvaluateOnNewDocument", { source: `Object.defineProperty(document, "hidden", { configurable: true, get: () => true });` });
  try { await shared.goto(s.url); } finally { await shared.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }); }
  await Bun.sleep(150);
  expect(s.state.asked).toBe(0);
  // The server says a newer answer is on its way, so the page would come back for it.
  s.state.reply = (body) => Response.json({ ...body, at: body.at - 30e3 }, { headers: { "X-Tokenlayer-Pending": "1" } });
  await lookAway(false);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  await until(shared, `"{}"`, () => s.state.asked >= 2);
  await lookAway(true);
  await Bun.sleep(50); // one that was already on its way
  const asked = s.state.asked;
  await Bun.sleep(1800);
  expect(s.state.asked).toBe(asked);
});

limitsTest("without an answer the Now line and the ruler go on with the clock, over midnight too; the readings stay at their times", async (s) => {
  const where = `JSON.stringify((() => { const x = (e) => { const r = e.getBoundingClientRect(); return r.left + r.width / 2; }, plot = document.querySelector("#codex .plot");
    return { now: x(document.querySelector(".is-now")), line: x(document.getElementById("now-line")), today: x(plot.querySelector(".today")), dot: x(plot.querySelector(".dot")),
      ring: x(plot.querySelector(".ring")), days: [...document.querySelectorAll(".limits .d:not(.is-now)")].map((d) => d.textContent), first: x(document.querySelector(".limits .d:not(.is-now)")), hour: document.getElementById("days").clientWidth / 336 }; })())`;
  await shared.goto(s.url);
  await limitsView((m) => m.codex.left.startsWith("37%"));
  const before = JSON.parse(await shared.evaluate(where)), { words } = (await limitsRead()).codex;
  s.state.fail = true;
  await pageClock(8 * 36e5); // 17:00 on Saturday to 01:00 on Sunday
  await pageMinute();
  const after = JSON.parse(await shared.evaluate(where));
  for (const k of ["now", "line", "today"]) expect(Math.abs(after[k] - before[k])).toBeLessThan(1.5); // Now keeps its place, the times move past it
  for (const k of ["dot", "ring", "first"]) expect(Math.abs(before[k] - after[k] - 8 * before.hour)).toBeLessThan(1.5);
  expect(after.days.at(-1)).not.toBe(before.days.at(-1));
  const m = await limitsRead();
  expect([m.codex.left, m.codex.words]).toEqual(["37% left", words]);
  expect(m.updated).toBe("Updated Sat 17:00");
});

limitsTest("a kept account whose reset has passed names its next one, not the old time", async (s) => {
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  await shared.evaluate(`document.querySelector("#claude .accts").click(); true`);
  expect((await limitsView((m) => m.claude.panel !== null)).claude.panel).toContain("Resets Mon 04:18");
  s.state.fail = true;
  await pageClock(40 * 36e5); // Monday 09:00
  await pageMinute();
  const m = await limitsRead(), monday = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", day: "numeric" }).format(LIMITS_NOW + 9 * 24 * 36e5);
  expect(m.claude.panel).toContain(`Resets Mon ${monday}, 04:18`);
  expect(m.claude.panel).not.toContain("Resets Mon 04:18");
  expect(m.claude.words.join()).not.toContain("Back Mon 04:18");
  // The vendor's plan rows have no forecast behind them: once passed, that is all that is known of them.
  await shared.evaluate(`document.querySelector("#grok .accts").click(); true`);
  await pageClock(48 * 36e5);
  await pageMinute();
  const { panel } = (await limitsView((v) => v.grok.panel !== null)).grok;
  expect(panel).toContain("Reset passed");
  expect(panel).not.toContain("Reset not known");
});

limitsTest("an empty card kept from an outage names no pace", async (s) => {
  s.state.reply = (body) => { body.cards[0].stale_since = body.at; return Response.json(body); };
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("0%"));
  await shared.evaluate(`document.querySelector("#claude .accts").click(); true`);
  const { claude } = await limitsView((m) => m.claude.panel !== null);
  expect(claude.panel).toMatch(/(Read \d\d:\d\d|No reading)$/);
  expect(claude.panel).not.toMatch(/burn/i);
}, { scene: "empty" });

limitsTest("two tabs: an answer older than the one in the store does not replace it there", async (s) => {
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  const kept = await keptAnswer(), newer = { ...kept, at: kept.at + 120e3 }; // another tab has asked since
  await shared.evaluate(`localStorage.setItem("tokenlayer.limits.1", ${JSON.stringify(JSON.stringify(newer))}); true`);
  const next = async (ms: number, left: string) => {
    s.state.reply = (body) => { body.at = kept.at + ms; body.cards[1].limits[0].left = ms / 1000; return Response.json(body); };
    await shared.evaluate(`document.getElementById("refresh-now").click(); true`);
    await limitsView((m) => m.codex.left === left);
  };
  await next(60e3, "60% left");
  expect(await keptAnswer()).toEqual(newer);
  await next(121e3, "121% left");
  expect((await keptAnswer()).at).toBe(kept.at + 121e3);
});

limitsTest("a second finger changes nothing, and a finger that went up or down opens nothing, also without a pointercancel", async (s) => {
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  // Pointer events by hand: a real vertical swipe always ends in a pointercancel here, and not on every phone.
  const pointer = (type: string, id: number, share: number, down = 60, on = "#codex .plot") => shared.evaluate(`{ const plot = document.querySelector("${on}"), r = plot.getBoundingClientRect();
    plot.dispatchEvent(new PointerEvent("pointer${type}", { bubbles: true, pointerType: "touch", pointerId: ${id}, isPrimary: ${id === 1}, clientX: r.left + r.width * ${share}, clientY: r.top + ${down} })); true }`);
  const at = async () => (await limitsRead()).at;
  await pointer("down", 1, 0.6);
  for (const down of [70, 90, 110]) await pointer("move", 1, 0.6, down);
  await pointer("up", 1, 0.6, 110);
  expect(await at()).toBeNull();
  await pointer("down", 1, 0.6);
  await pointer("up", 1, 0.6, 110); // no movement was reported in between
  expect(await at()).toBeNull();
  await pointer("down", 1, 0.5);
  await pointer("move", 1, 0.6);
  const read = await at();
  expect(read).not.toBeNull();
  for (const on of ["#codex .plot", "#claude .plot", ".title"]) {
    for (const [type, share] of [["down", 0.8], ["move", 0.9], ["up", 0.9], ["down", 0.8], ["cancel", 0.8]] as const) await pointer(type, 2, share, 60, on);
    expect([on, await at()]).toEqual([on, read]);
  }
  await pointer("move", 1, 0.7); // the first one still reads
  expect(await at()).not.toBe(read);
  await pointer("up", 1, 0.7);
  expect(await at()).not.toBeNull();
}, { width: 390 });

limitsTest("a finger: scrolling over a chart opens nothing and closes what was open; a tap or a sideways drag reads it", async (s) => {
  await shared.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  try {
    await shared.goto(s.url);
    await limitsView((m) => m.claude.left.startsWith("66%"));
    const middle = async () => JSON.parse(await shared.evaluate(`JSON.stringify((() => { const r = document.querySelector("#codex .plot").getBoundingClientRect(); return { x: r.left + r.width * 0.6, y: r.top + 60 }; })())`));
    const place = `JSON.stringify({ scrollY, page: document.documentElement.scrollHeight, window: innerHeight, painted: performance.getEntriesByType("paint").length > 0 })`;
    // The page's place once it is ok, or after 5 s as it is then: the assertion that follows says what was there.
    const placed = (ok: (m: any) => boolean) => { const end = performance.now() + 5000; return until(shared, place, (m) => ok(m) || performance.now() > end); };
    // The chart is brought into view first, so the finger comes down on it whatever the fonts make of the page's height.
    // A page just loaded can answer before its first paint, and Chrome may drop a finger that comes down before that.
    const show = async () => { await shared.evaluate(`document.querySelector("#codex .plot").scrollIntoView({ block: "center" }); true`); await placed((m) => m.painted); };
    const finger = (type: string, x?: number, y?: number) => shared.send("Input.dispatchTouchEvent", { type, touchPoints: x === undefined ? [] : [{ x, y }] });
    const swipe = async () => {
      const from = await middle(), before = JSON.parse(await shared.evaluate(place));
      const on = await shared.evaluate(`!!document.elementFromPoint(${from.x}, ${from.y})?.closest("#codex .plot")`);
      const said = (after = before) => JSON.stringify({ before, after, from, on });
      expect(on && before.page - before.window - before.scrollY > 160, `a finger on the chart, with room to scroll: ${said()}`).toBe(true);
      // The finger's own steps: Input.synthesizeScrollGesture moves nothing in headless Chrome on Linux. It rests before it lifts (see below).
      await finger("touchStart", from.x, from.y);
      for (const dy of [20, 40, 60, 80, 100, 120, 140, 160, 160, 160]) { await finger("touchMove", from.x, from.y - dy); await Bun.sleep(30); }
      await finger("touchEnd");
      // Chrome scrolls beside the page's own thread; the page can learn its place later.
      const moved = (m: any) => m.scrollY > before.scrollY + 50, after = await placed(moved);
      expect(moved(after), `the page scrolled under the finger: ${said(after)}`).toBe(true);
    };
    await show();
    await swipe();
    expect(await shared.evaluate(`document.querySelectorAll(".val").length + ":" + document.getElementById("limits").classList.contains("reading")`)).toBe("0:false");
    const at = await middle();
    await finger("touchStart", at.x, at.y);
    expect((await limitsRead()).at).toBeNull(); // not before it is known what the finger wants
    await finger("touchEnd");
    const tapped = await limitsView((m) => m.at !== null);
    for (const id of ["claude", "codex", "grok"] as const) expect(tapped[id].val).toMatch(/^\d+%/);
    await finger("touchStart", at.x, at.y);
    // The finger rests before it lifts. Lifted in full motion it is a flick to Chrome, which then now and then ends the
    // next scroll early, while that finger is still down: 3 of 14 swipes came to 27 to 122 px instead of 160.
    for (const dx of [10, 20, 40, 40, 40]) { await finger("touchMove", at.x + dx, at.y + 2); await Bun.sleep(30); }
    await finger("touchEnd");
    // It stands where the finger left, and stays.
    await until(shared, `JSON.stringify(document.querySelector("#codex .hand").getBoundingClientRect().left)`, (x) => Math.abs(x - at.x - 40) < 12);
    expect((await limitsRead()).at).not.toBe(tapped.at);
    await show();
    expect((await limitsRead()).at).not.toBeNull(); // still open: it is the finger that closes it
    await swipe();
    expect((await limitsView((m) => m.at === null)).codex.val).toBeNull();
  } finally { await shared.send("Emulation.setTouchEmulationEnabled", { enabled: false }); }
}, { width: 390 });

limitsTest("Reset not known is said only when the vendor named none: not after an hour offline, not on a card kept for three", async (s) => {
  await shared.goto(s.url);
  const all = (m: LimitsView) => (["claude", "codex", "antigravity", "grok"] as const).flatMap((id) => m[id].words).join();
  const fresh = await limitsView((m) => m.claude.left.startsWith("66%"));
  s.state.fail = true;
  await pageClock(90 * 60e3);
  await pageMinute();
  expect(all(await limitsRead())).toBe(all(fresh));
  // The server answers again, but the vendors' store has failed since: their cards are the old ones.
  s.state.fail = false;
  s.state.reply = (body) => { for (const c of body.cards) if (c.provider !== "claude") c.stale_since = body.at + 60e3; body.at += 3 * 36e5; return Response.json(body); };
  await pageClock(90 * 60e3);
  await pageMinute();
  const m = await limitsView((v) => v.updated === "Updated 20:00");
  expect(all(m)).toBe(all(fresh));
  expect(m.grok.note).toMatch(/^Read 16:\d\d$/);
  // At Now the readout says the card's own number, however old it is.
  await shared.evaluate(`document.querySelector("#grok .plot").focus(); true`);
  await shared.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Home", code: "Home", windowsVirtualKeyCode: 36 });
  expect((await limitsView((v) => v.grok.val !== null)).grok.val).toBe("74%");
});

limitsTest("every later reset has its time where there is room; amber is only for the next two days", async (s) => {
  await shared.goto(s.url);
  const m = await limitsView((v) => v.claude.left.startsWith("66%"));
  // Two accounts: which jump is whose size. The next one is named already.
  expect(m.claude.quiet).toHaveLength(2);
  for (const q of m.claude.quiet) expect(q).toMatch(/^\w{3}( \d+,)? \d\d:\d\d \+\d+%( · avg \d+% left)?$/);
  expect(m.claude.quiet.filter((q) => q.includes("avg"))).toEqual(["Thu 04:00 +100% · avg 59% left"]); // the reset its dots end at
  expect(m.codex.quiet).toHaveLength(1);
  expect(m.codex.quiet[0]).toMatch(/^\w{3} \d+, 03:42$/);
  expect(m.claude.amber).toEqual(["Empty Sun 22:00"]); // in 29 h
  expect(m.antigravity.amber).toEqual(["33% left"]); // in 47 h
  expect(m.grok.words[0]).toMatch(/^Resets Wed 02:12 \d+% left · avg \d+%$/); // in 81 h
  expect(m.grok.amber).toEqual([]);
});

limitsTest("accounts: only their own button opens them, over the facts and never over the chart; Grok's 74% stands there once", async (s) => {
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  const point = async (at: string) => { const p = JSON.parse(await shared.evaluate(`JSON.stringify((() => { const r = document.querySelector("${at}").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })())`));
    await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...p }); };
  for (const quiet of ["#claude h2", "#claude .left b"]) { await point(quiet); await Bun.sleep(200); expect((await limitsRead()).claude.panel).toBeNull(); }
  for (const id of ["claude", "codex", "antigravity", "grok"] as const) {
    await point(`#${id} .accts`);
    const m = await limitsView((v) => v[id].panel !== null);
    const [pop, plot, inside] = JSON.parse(await shared.evaluate(`JSON.stringify((() => { const p = document.querySelector("#${id} .pop").getBoundingClientRect(); return [p.right, document.querySelector("#${id} .plot").getBoundingClientRect().left, p.top >= 0 && p.bottom <= innerHeight]; })())`));
    expect([id, pop <= plot, inside]).toEqual([id, true, true]);
    if (id === "grok") expect(m.grok.panel!.match(/74%/g)).toHaveLength(1);
    await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });
    await limitsView((v) => v[id].panel === null);
  }
});

for (const width of [430, 390, 360])
  limitsTest(`the ruler names the day a card speaks of, also right beside Now, ${width} px`, async (s) => {
    await shared.goto(s.url);
    const m = await limitsView((v) => v.claude.left.startsWith("66%")), sunday = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", day: "numeric" }).format(LIMITS_NOW + 24 * 36e5);
    expect(m.claude.words).toContain("Empty Sun 22:00");
    if (width >= 390) expect(m.claude.quiet).toEqual([expect.stringMatching(/^(Thu 04:00|Mon \d+, 04:18)( \+100%)?( · avg \d+% left)?$/)]);
    expect(m.ruler.some((d) => d.startsWith("Su") && d.endsWith(sunday))).toBe(true);
  }, { width });

// ---------- the dotted line of an average week ----------
/** Per card: the dotted lines, whether they lie under the dashed one and start where it does, how far above the axis they end, and their words. */
const dotted = async () => JSON.parse(await shared.evaluate(`JSON.stringify(Object.fromEntries([...document.querySelectorAll(".pool")].map((c) => {
  const p = c.querySelector(".line.usual"), n = c.querySelector(".line.next"), ring = c.querySelector("circle.usual"), end = p?.getPointAtLength(p.getTotalLength()), start = p?.getPointAtLength(0), dash = n?.getPointAtLength(0);
  return [c.id, { lines: c.querySelectorAll(".line.usual").length, under: !!p && !!(p.compareDocumentPosition(n) & 4), start: !!p && Math.hypot(start.x - dash.x, start.y - dash.y) < 0.2,
    ends: p ? Math.round(c.querySelector(".edge").getBBox().y - end.y) : null, ring: !!p && !!ring && Math.hypot(ring.cx.baseVal.value - end.x, ring.cy.baseVal.value - end.y) < 0.2,
    usual: [...c.querySelectorAll(".plot .usual:not(path, circle)")].map((t) => t.textContent), stroke: p && getComputedStyle(p).stroke, note: c.querySelector(".note").innerText }]; })))`)) as
  Record<"claude" | "codex" | "antigravity" | "grok", { lines: number; under: boolean; start: boolean; ends: number | null; ring: boolean; usual: string[]; stroke: string | null; note: string }>;

limitsTest("an average week is a dotted line from the same point, under the dashed one, that says itself where it ends", async (s) => {
  await shared.goto(s.url);
  const m = await limitsView((v) => v.claude.left.startsWith("144%")), d = await dotted();
  for (const id of ["claude", "codex", "antigravity", "grok"] as const) expect([id, d[id]]).toEqual([id, { lines: 1, under: true, start: true, ring: true, ends: expect.any(Number),
    usual: [expect.stringMatching(/^ · avg /)], stroke: "rgb(134, 134, 134)", note: expect.stringMatching(/^Burn \d\.\d%\/h\s+avg \d\.\d$/) }]); // one grey on every card
  expect([d.claude.ends, d.claude.usual, d.codex.ends, d.codex.usual]).toEqual([0, [" · avg Wed"], 0, [" · avg Tue"]]);
  expect(d.antigravity.ends).toBeGreaterThan(5);
  expect([d.antigravity.usual, d.grok.usual]).toEqual([[" · avg 11% left"], [expect.stringMatching(/^ · avg \d+%$/)]]);
  expect(m.claude.words).toContain("Empty Tue 11:00 · avg Wed");
  expect(m.claude.amber).toEqual([]);
}, { scene: "busy" });

limitsTest("the readout says both paces up to where the average ends, and stops there; the panel says of how many weeks", async (s) => {
  await shared.goto(s.url);
  await limitsView((v) => v.claude.left.startsWith("144%"));
  const box = JSON.parse(await shared.evaluate(`JSON.stringify(document.querySelector("#claude .plot").getBoundingClientRect())`));
  const read = async (share: number, ok: (val: string) => boolean) => {
    await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + 48 + (box.width - 48) * share, y: box.y + 60 });
    return (await limitsView((v) => v.claude.val !== null && ok(v.claude.val))).claude.val;
  };
  expect(await read(0.45, (v) => v.includes("avg"))).toMatch(/^\d+%\navg \d+%$/);
  expect(await read(0.2, (v) => !v.includes("avg"))).toMatch(/^\d+%$/); // what was read has one number
  expect(await read(0.62, (v) => v.startsWith("0%"))).toBe("0%"); // past the end of the dots
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });
  await shared.evaluate(`document.querySelector("#claude .plot").focus(); true`);
  const key = async (name: string, code: number) => { await shared.send("Input.dispatchKeyEvent", { type: "keyDown", key: name, code: name, windowsVirtualKeyCode: code }); return limitsRead(); };
  await key("Home", 36);
  expect((await key("PageDown", 34)).at).toMatch(/^Tue \d+ \w+, 11:00$/);
  const end = await key("PageDown", 34);
  expect([end.at, end.claude.val]).toEqual([expect.stringMatching(/^Wed \d+ \w+, 0\d:00$/), "0%\navg 0%"]);
  await key("Escape", 27);
  await shared.evaluate(`document.querySelector("#claude .accts").click(); true`);
  expect((await limitsView((v) => v.claude.panel !== null)).claude.panel).toContain("Avg: last 4 weeks");
  await pageMinute();
  expect(await shared.evaluate(`document.querySelector("#claude .plot").getAttribute("aria-valuetext")`)).toMatch(/empty about Tue 11:00, back .*, avg empty about Wed 0\d:00$/);
}, { scene: "busy" });

limitsTest("both lines end close together: one ring and one sentence within six hours, else the same sentence with the average's own end", async (s) => {
  await shared.goto(s.url);
  const m = await limitsView((v) => v.claude.left.startsWith("90%")), d = await dotted();
  // Within six hours of each other: one ring and one word, for the average's own hour would only be read twice.
  expect([m.grok.words.at(-1), d.grok.ends, await shared.evaluate(`document.querySelectorAll("#grok .ring").length`)]).toEqual(["Empty Sun 05:00 · avg too", 0, 1]);
  expect(d.antigravity.usual).toEqual([" · avg Sun 23:00"]); // the same day: the hour tells them apart
  expect(d.codex.usual).toEqual([" · avg Mon"]);
  await shared.evaluate(`document.querySelectorAll("#antigravity .seg button")[1].click(); true`); // here the average ends first, and is still said last
  expect((await limitsRead()).antigravity.words.at(-1)).toMatch(/^Empty .* · avg \w{3}( \d\d:\d\d)?$/);
}, { scene: "close" });

for (const width of [1440, 390])
  limitsTest(`a quiet day after a busy week: the dashed line lasts, the average runs out and says so, ${width} px`, async (s) => {
    await shared.goto(s.url);
    const m = await limitsView((v) => v.claude.left.startsWith("95%")), d = await dotted(), says = (day: string) => [` · avg empty ${day}`];
    for (const [id, day] of [["claude", "Tue"], ["codex", "Mon"], ["antigravity", "Mon"]] as const) {
      expect([id, d[id].lines, d[id].ring, d[id].ends, d[id].usual]).toEqual([id, 1, true, 0, says(day)]);
      expect(m[id].words).toEqual(expect.arrayContaining([expect.stringMatching(/^Not empty by Tue \d+ · avg empty \w{3}$/), expect.stringMatching(/^Resets /)]));
      expect(m[id].amber).toEqual([]); // the average's end is not one
    }
    // Grok's month has 20 days to go, further than the ruler: dots to its end, where nothing ends, and no second sentence.
    expect([d.grok.lines, d.grok.start, d.grok.usual, m.grok.words]).toEqual([1, true, [], [expect.stringMatching(/^Not empty by Tue \d+$/)]]);
    expect(await shared.evaluate(`document.querySelectorAll("#grok .ring").length`)).toBe(0);
    expect(await shared.evaluate(`document.querySelector("#grok .plot").getAttribute("aria-valuetext")`)).toMatch(/, avg not empty by Tue \d+$/);
  }, { scene: "weekend", width });

limitsTest("a month's meter that runs out today but lasts on average: the same sentence says until when", async (s) => {
  s.state.reply = (body) => { const l = body.cards.find((c: any) => c.provider === "grok").limits[0], t = body.at + 40 * 36e5; l.empty_at = t; l.future = [l.future[0], [t, 0], [l.future.at(-1)[0], 0]]; return Response.json(body); };
  await shared.goto(s.url);
  const m = await limitsView((v) => v.grok.words.some((w) => w.startsWith("Empty")));
  expect(m.grok.words).toEqual([expect.stringMatching(/^Empty Mon 09:00 · avg after Tue \d+$/)]);
}, { scene: "weekend" });

for (const width of [1440, 390]) limitsTest(`an average end that has passed is not said with the one still ahead, ${width} px`, async (s) => {
  s.state.reply = (body) => { const l = body.cards.find((c: any) => c.provider === "grok").limits[0], [at, left] = l.future[0], ends = (t: number) => [[at, left], [t, 0], [l.future.at(-1)[0], 0]];
    l.empty_at = body.at + 4 * 36e5; l.future = ends(l.empty_at); l.average.empty_at = body.at + 2 * 6e4; l.average.future = [[at, left], [l.average.empty_at, 0]]; return Response.json(body); };
  await shared.goto(s.url);
  const seen = async () => ({ words: (await limitsRead()).grok.words.filter((w) => w.startsWith("Empty")), usual: await shared.evaluate(`document.querySelectorAll("#grok .ring.usual").length`) });
  await limitsView((v) => v.grok.words.some((w) => w.startsWith("Empty")));
  expect(await seen()).toEqual({ words: ["Empty Sat 21:00 · avg too"], usual: 0 });
  await pageClock(3 * 60e3); // the same answer, three minutes on
  await pageMinute();
  await twoFrames();
  expect(await seen()).toEqual({ words: ["Empty Sat 21:00"], usual: 1 });
}, { scene: "close", width });

limitsTest("the readout has a ring on the dots for its second number, and none where both lines are at the same height", async (s) => {
  await shared.goto(s.url);
  await limitsView((v) => v.claude.left.startsWith("144%"));
  const box = JSON.parse(await shared.evaluate(`JSON.stringify(document.querySelector("#claude .plot").getBoundingClientRect())`));
  // Per card: how far the ring is from the dotted line, and how far above or below the dot of the first number; null: no ring.
  const rings = async (share: number) => {
    await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + 48 + (box.width - 48) * share, y: box.y + 60 });
    await limitsView((v) => v.claude.val !== null);
    return JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll(".pool")].map((c) => { const mid = (e) => { const r = e.getBoundingClientRect(), svg = c.querySelector(".plot svg").getBoundingClientRect(); return [r.left + r.width / 2 - svg.left, r.top + r.height / 2 - svg.top]; };
      const all = c.querySelectorAll(".meet-usual"), p = c.querySelector(".line.usual"); if (!all.length) return null;
      const [x, y] = mid(all[0]); let best = Infinity; for (let q = 0, far = p.getTotalLength(); q <= far; q += 0.5) { const at = p.getPointAtLength(q); best = Math.min(best, Math.hypot(at.x - x, at.y - y)); }
      return [all.length, best, Math.abs(y - mid(c.querySelector(".meet"))[1])]; }))`)) as ([number, number, number] | null)[];
  };
  const [claude, codex, antigravity] = await rings(0.36);
  for (const r of [codex, antigravity]) { expect(r![0]).toBe(1); expect(r![1]).toBeLessThan(1.5); expect(r![2]).toBeGreaterThanOrEqual(3.9); }
  expect(claude === null || claude[1] < 1.5).toBe(true);
  expect(await rings(0.29)).toEqual([null, null, null, null]); // just after Now
  expect(await rings(0.2)).toEqual([null, null, null, null]); // before it
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });
  await limitsView((v) => v.claude.val === null);
  expect(await shared.evaluate(`document.querySelectorAll(".meet-usual").length`)).toBe(0);
}, { scene: "busy" });

limitsTest("amber is for the dashed line only: 'avg too' is grey, as every other word of the average", async (s) => {
  await shared.goto(s.url);
  await limitsView((v) => v.claude.left.startsWith("90%"));
  const [whole, part, usual, amber] = JSON.parse(await shared.evaluate(`JSON.stringify((() => { const t = document.querySelector("#grok .plot text.act"), p = t.querySelector("tspan.usual"), fill = (e) => e && getComputedStyle(e).fill;
    return [t.firstChild.textContent, p?.textContent, fill(p) === fill(document.querySelector("#codex tspan.usual")), fill(t) !== fill(p)]; })())`));
  expect([whole, part, usual, amber]).toEqual(["Empty Sun 05:00", " · avg too", true, true]);
}, { scene: "close" });

limitsTest("on a phone the sentence is whole on every card: its end is inside the chart, and one ring stands where two would touch", async (s) => {
  const said = async (scene: SceneName, left: string) => { s.swap(scene); await shared.goto(s.url); await limitsView((v) => v.claude.left.startsWith(left));
    return JSON.parse(await shared.evaluate(`JSON.stringify(Object.fromEntries([...document.querySelectorAll(".pool")].map((c) => { const t = c.querySelector(".plot tspan.usual")?.parentNode, r = t?.getBoundingClientRect(), p = c.querySelector(".plot").getBoundingClientRect();
      return [c.id, { words: t?.textContent ?? null, inside: !t || r.left >= p.left - 0.5 && r.right <= p.right + 0.5, rings: c.querySelectorAll(".ring").length }]; })))`)); };
  expect(await said("weekend", "95%")).toMatchObject({ claude: { words: expect.stringMatching(/^Not empty by Tue \d+ · avg empty Tue$/), inside: true, rings: 1 }, codex: { words: expect.stringMatching(/ · avg empty Mon$/), inside: true } });
  expect(await said("busy", "144%")).toMatchObject({ antigravity: { words: "Back Wed 21:00 · avg 11% left", inside: true, rings: 2 }, claude: { words: "Empty Tue 11:00 · avg Wed", inside: true, rings: 2 } });
  expect(await said("close", "90%")).toMatchObject({ codex: { words: "Empty Sun 20:00 · avg Mon", inside: true, rings: 1 }, grok: { words: "Empty Sun 05:00 · avg too", inside: true, rings: 1 } });
}, { scene: "weekend", width: 390 });

/** The page in another font: its own words are measured and drawn anew. */
const inFont = async (font: string) => {
  const w = await shared.evaluate("innerWidth") as number;
  await shared.evaluate(`document.documentElement.style.setProperty("--sans", ${JSON.stringify(font)}); true`);
  for (const width of [w + 1, w]) { await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 }); await twoFrames(); await twoFrames(); }
};
const WIDER = "Verdana, 'DejaVu Sans', sans-serif";
for (const width of [1440, 390]) limitsTest(`what an average week leaves is said at its reset, never under the axis, and no two words of a chart touch, ${width} px`, async (s) => {
  for (const [scene, left] of [["busy", "144%"], ["usual", "66%"], ["never", "193%"]] as const) {
    s.swap(scene);
    await shared.evaluate("localStorage.clear(); true").catch(() => {});
    await shared.goto(s.url);
    await limitsView((v) => v.claude.left.startsWith(left));
    await twoFrames();
    for (const font of ["", WIDER]) {
      if (font) await inFont(font);
      const m = JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll(".pool")].map((c) => { const box = (e) => e.getBoundingClientRect(), plot = box(c.querySelector(".plot")), foot = box(c.querySelector(".edge")).top, all = [...c.querySelectorAll(".plot .data text")].map((t) => [t.textContent, box(t)]);
        return { id: c.id, below: all.filter(([, r]) => r.top > foot).map(([w]) => w), above: all.filter(([, r]) => r.top <= foot).map(([w]) => w), out: all.filter(([, r]) => r.left < plot.left - 0.5 || r.right > plot.right + 0.5).map(([w]) => w),
          touch: all.flatMap(([w, a], i) => all.slice(i + 1).filter(([, b]) => a.left < b.right && b.left < a.right && a.top < b.bottom - 2.5 && b.top < a.bottom - 2.5).map(([x]) => w + " on " + x)) }; }))`));
      for (const c of m) {
        const at = { scene, font, id: c.id };
        expect({ ...at, below: c.below.filter((w: string) => /%/.test(w)), out: c.out, touch: c.touch }).toEqual({ ...at, below: [], out: [], touch: [] });
        expect(c.above.join()).not.toContain("unused");
      }
      const words = Object.fromEntries(m.map((c: any) => [c.id, c.above.join(" | ")]));
      if (scene === "busy") expect(words.antigravity).toMatch(/Wed 21:00 · avg 11% left/);
      if (scene === "busy" && (width > 390 || !font)) expect(words.grok).toMatch(/Wed 02:12 37% left · avg 44%/);
    }
  }
}, { scene: "busy", width });

limitsTest("the first answer is drawn without the average, which joins it without a jump; the kept answer has it at once", async (s) => {
  await shared.goto(s.url);
  await limitsView((v) => v.claude.left.startsWith("144%"));
  const box = `JSON.stringify([...document.querySelectorAll(".pool, .pool .plot, .pool .left, .pool .seg")].map((e) => { const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round); }))`;
  expect(Object.values(await dotted()).map((c) => c.lines)).toEqual([0, 0, 0, 0]);
  const first = await shared.evaluate(box);
  await until(shared, `JSON.stringify({ n: document.querySelectorAll(".line.usual").length })`, (v) => v.n === 4);
  expect(await shared.evaluate(box)).toBe(first);
  expect((await keptAnswer()).cards[0].limits[0].average).toMatchObject({ weeks: 4 });
  s.hold();
  await shared.goto(s.url);
  expect(Object.values(await dotted()).map((c) => c.lines)).toEqual([1, 1, 1, 1]);
}, { scene: "busy", warm: false });

limitsTest("no dots where nothing is forecast: both accounts empty, one week back; an answer kept from before still opens", async (s) => {
  await shared.goto(s.url);
  await limitsView((v) => v.claude.left.startsWith("0%"));
  const d = await dotted();
  expect([d.claude.lines, d.claude.usual, d.codex.lines, d.grok.lines]).toEqual([0, [], 0, 1]);
  expect(d.claude.note).not.toContain("avg");
  await step("earlier");
  await backView(readWith);
  expect(Object.values(await dotted()).map((c) => [c.lines, c.usual])).toEqual([[0, []], [0, []], [0, []], [0, []]]);
  await shared.evaluate(`{ const a = JSON.parse(localStorage.getItem("tokenlayer.limits.1")); for (const c of a.cards) for (const l of c.limits) delete l.average; localStorage.setItem("tokenlayer.limits.1", JSON.stringify(a)); } true`);
  s.hold();
  await shared.goto(s.url);
  expect([(await limitsRead()).grok.left, (await dotted()).grok.lines]).toEqual(["74% left", 0]);
}, { scene: "empty" });

limitsTest("switching fades the line and its words, not the axis; a dot stands where the readout meets the line", async (s) => {
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  const faded = await shared.evaluate(`{ const b = document.querySelector("#claude [data-limit=fable]"); b.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    const parts = document.getAnimations().filter((a) => !a.transitionProperty).map((a) => a.effect.target); JSON.stringify([parts.length, parts.every((p) => p.closest(".data") && !p.querySelector(".y, .today, .grid"))]); }`);
  expect(faded).toBe("[1,true]");
  await limitsView((m) => m.claude.left.startsWith("131%"));
  const box = JSON.parse(await shared.evaluate(`JSON.stringify(document.querySelector("#codex .plot").getBoundingClientRect())`));
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + box.width * 0.45, y: box.y + 40 });
  await limitsView((m) => m.at !== null);
  const off = JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll(".pool")].map((c) => { const d = c.querySelector(".meet").getBoundingClientRect(), svg = c.querySelector(".plot svg").getBoundingClientRect(), x = d.left + 4 - svg.left, y = d.top + 4 - svg.top;
    let best = Infinity; for (const p of c.querySelectorAll(".line")) for (let q = 0, far = p.getTotalLength(); q <= far; q++) { const at = p.getPointAtLength(q); best = Math.min(best, Math.hypot(at.x - x, at.y - y)); } return best; }))`));
  for (const d of off) expect(d).toBeLessThan(1.5);
});

limitsTest("the store holds only what the page draws, and nothing older than four days is drawn from it", async (s) => {
  s.state.reply = (body) => { body.note = "someone@example.com"; body.cards[0].seat = body.cards[0].limits[0].each[0].seat = "someone@example.com"; return Response.json(body); };
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  const kept = await keptAnswer(), text = JSON.stringify(kept);
  expect(text).not.toMatch(/@|seat|note|basis_h/);
  expect(Object.keys(kept)).toEqual(["at", "cards"]);
  for (const [days, left] of [[3.9, "66% left of 200%"], [4.1, ""]] as const) {
    await shared.evaluate(`localStorage.setItem("tokenlayer.limits.1", ${JSON.stringify(JSON.stringify({ ...kept, at: kept.at - days * 24 * 36e5 }))}); true`);
    s.hold();
    await shared.goto(s.url);
    expect((await limitsRead()).claude.left).toBe(left);
    s.release();
    await limitsView((m) => m.updated === "Updated 17:00");
  }
});

limitsTest("two accounts that change places keep the focus and the open address", async (s) => {
  const turned = (l: any) => { l.each.reverse(); };
  for (const [row, name] of [[0, "north@harbor.example"], [1, "south@lantern.example"]] as const) {
    s.state.reply = null;
    await shared.goto(s.url);
    await limitsView((m) => m.claude.left.startsWith("66%"));
    await shared.evaluate(`document.querySelector("#claude .accts").click(); { const b = document.querySelectorAll("#claude .mail button")[${row}]; b.focus(); b.click(); } true`);
    const open = await limitsView((m) => !!m.claude.panel?.includes(name));
    expect(open.claude.panel!.indexOf("harbor")).toBeLessThan(open.claude.panel!.indexOf("lantern"));
    s.state.reply = (body) => { body.at += 1000; body.cards[0].limits.forEach(turned); return Response.json(body); };
    await pageClock(60e3);
    await pageMinute();
    const after = await limitsView((m) => m.claude.panel === null || m.claude.panel.indexOf("lantern") < m.claude.panel.indexOf("harbor"));
    expect(after.claude.panel).toContain(name);
    expect(after.focus).toBe("claude Hide");
    await shared.evaluate(`localStorage.clear(); true`);
  }
});

limitsTest("an address shown is gone after a reload", async (s) => {
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  await shared.evaluate(`document.querySelector("#claude .accts").click(); document.querySelector("#claude .mail button").click(); true`);
  await limitsView((m) => !!m.claude.panel?.includes("@"));
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  await shared.evaluate(`document.querySelector("#claude .accts").click(); true`);
  const m = await limitsView((v) => v.claude.panel !== null);
  expect(m.claude.panel).toContain("Show email");
  expect(await shared.evaluate(`document.body.textContent.includes("@") || JSON.stringify(localStorage).includes("@")`)).toBe(false);
});

for (const width of [390, 1024])
  limitsTest(`every control is at least 44 px high and wide to a finger, ${width} px`, async (s) => {
    await shared.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    try {
      await shared.goto(s.url);
      await limitsView((m) => m.claude.left.startsWith("66%"));
      expect(await shared.evaluate(`matchMedia("(pointer: coarse)").matches`)).toBe(true);
      await shared.evaluate(`document.querySelector("#claude .accts").click(); true`);
      await limitsView((m) => m.claude.panel !== null);
      const small = JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll("main button, main .plot")].filter((b) => b.checkVisibility({ visibilityProperty: true })).map((b) => [b.className || b.id || b.textContent, b.offsetWidth, b.offsetHeight]).filter(([, w, h]) => w < 44 || h < 44))`));
      expect(small).toEqual([]);
    } finally { await shared.send("Emulation.setTouchEmulationEnabled", { enabled: false }); }
  }, { width });

// "wide": CI's Linux Chrome, and any machine without SF Pro, falls back to a wider face. The words must hold their places in it too.
for (const [scene, font, back] of [["usual", ""], ["empty", ""], ["never", ""], ["unknown", ""], ["busy", ""], ["close", ""], ["weekend", ""], ["busy", "wide"], ["close", "wide"], ["weekend", "wide"], ["usual", "wide"], ["empty", "wide"], ["never", "wide"], ["never", "", true], ["never", "wide", true]] as [SceneName, string, boolean?][])
  limitsTest(`every width, ${scene}${font && ", in a wide fallback font"}${back ? ", one week back" : ""}: no words meet, leave their card or push the page sideways`, async (s) => {
    const bad: string[] = [];
    for (const width of [1920, 1440, 1280, 1101, 1100, 1024, 900, 768, 761, 760, 430, 390, 375, 360]) {
      await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await shared.goto(s.url);
      await limitsView((m) => m.codex.left !== "");
      if (back) { await step("earlier"); await backView(readWith); }
      if (font) {
        await shared.evaluate(`{ const sheet = new CSSStyleSheet(); sheet.replaceSync('* { font-family: "DejaVu Sans", "Verdana", sans-serif !important; letter-spacing: .02em !important; }');
          document.adoptedStyleSheets = [sheet]; window.dispatchEvent(new Event("resize")); } true`);
        await pageMinute();
        expect(await shared.evaluate(`getComputedStyle(document.querySelector("#claude .note")).fontFamily`)).toContain("DejaVu Sans");
      }
      const found = JSON.parse(await shared.evaluate(`JSON.stringify((() => {
        const out = [], shown = (e) => getComputedStyle(e).display !== "none" && e.getBoundingClientRect().width > 0, meet = (a, b) => a.left < b.right && b.left < a.right && a.top + 2 < b.bottom && b.top + 2 < a.bottom;
        const days = [...document.querySelectorAll(".limits .d")].map((e) => e.getBoundingClientRect());
        if (days.some((a, i) => days.slice(i + 1).some((b) => meet(a, b)))) out.push("days meet");
        if (document.documentElement.scrollWidth > innerWidth) out.push("sideways scroll");
        const check = (when) => { for (const c of document.querySelectorAll(".pool")) {
          const box = c.getBoundingClientRect(), words = [...c.querySelectorAll(".plot text")].filter(shown).map((t) => t.getBoundingClientRect());
          const facts = [...c.querySelectorAll(".title, .left, .note, .seg")].filter(shown).map((t) => { const r = document.createRange(), e = t.getBoundingClientRect(); r.selectNodeContents(t); const { left, right, width } = r.getBoundingClientRect(); return { left, right, width, top: e.top, bottom: e.bottom }; }).filter((r) => r.width);
          const all = [...words, ...facts, ...[...c.querySelectorAll(".val")].map((v) => v.getBoundingClientRect())];
          if (all.some((r) => r.right > box.right || r.left < box.left || r.bottom > box.bottom || r.top < box.top)) out.push(c.id + " words outside the card" + when + " " + all.filter((r) => r.right > box.right || r.left < box.left || r.bottom > box.bottom || r.top < box.top).map((r) => [r.left - box.left, box.right - r.right, r.top - box.top, box.bottom - r.bottom].map(Math.round)).join("/"));
          if (words.some((a, i) => words.slice(i + 1).some((b) => meet(a, b)))) out.push(c.id + " labels meet");
          const today = c.querySelector(".today").getBoundingClientRect().left, svg = c.querySelector("svg.lab-mark ~ svg, .plot svg").getBoundingClientRect();
          const labels = c.querySelectorAll(".plot text:not(.y)");
          const lines = labels.length ? [...c.querySelectorAll(".plot .line")].map((p) => {
            const points = [];
            for (let q = 0, far = p.getTotalLength(); q <= far; q += 2) {
              const { x, y } = p.getPointAtLength(q);
              points.push({ x: x + svg.left, y: y + svg.top });
            }
            return points;
          }) : [];
          for (const t of labels) {
            const b = t.getBoundingClientRect();
            if (b.left < today && b.right > today && b.top < c.querySelector(".today").getBoundingClientRect().bottom) out.push(c.id + " words on the Now line: " + t.textContent);
            for (const points of lines) {
              if (points.some(({ x, y }) => x > b.left && x < b.right && y > b.top + 3 && y < b.bottom - 3)) out.push(c.id + " words on the line: " + t.textContent);
            }
          }
          if (facts.some((a) => words.some((b) => meet(a, b)))) out.push(c.id + " a fact meets a label " + facts.filter((a) => words.some((b) => meet(a, b))).map((a) => Math.round(a.right - a.left)));
          if (facts.some((a, i) => facts.slice(i + 1).some((b) => meet(a, b)))) out.push(c.id + " facts meet");
        } };
        check("");
        const press = (i) => { for (const seg of document.querySelectorAll(".seg")) seg.children[i].click(); };
        press(1);
        check(" on the other limit");
        press(0);
        const plot = document.querySelector("#claude .plot"), r = plot.getBoundingClientRect();
        for (const share of [0.02, 0.45, 0.64, 0.98]) {
          for (const type of ["pointerdown", "pointerup"]) plot.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "touch", clientX: r.left + r.width * share, clientY: r.top + 40 }));
          check(" in the readout at " + share);
        }
        return [...new Set(out)];
      })())`));
      bad.push(...found.map((x: string) => `${width}: ${x}`));
    }
    expect(bad).toEqual([]);
  }, { scene });

// ---------- going back in time ----------
const MONTHS = /Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec/;
type Back = { days: string[]; now: boolean; line: boolean; shown: string; focus: string; toNow: boolean; earlier: boolean; later: boolean; bands: number; still: number;
  cards: Record<string, { left: string; next: number; grid: string; line: [number, number] | null; dot: number; words: string[]; val: string | null }> };
const BACK = `JSON.stringify({ days: [...document.querySelectorAll(".limits .d[data-day]")].map((d) => d.dataset.day.split("/").reverse().join("-")), now: !!document.querySelector(".limits .is-now.d"), line: !document.getElementById("now-line").hidden && !!document.querySelector(".today"),
  shown: document.getElementById("shown").textContent, focus: document.activeElement?.id, toNow: !document.getElementById("to-now").hidden, bands: document.querySelectorAll(".pool .wait").length, still: document.querySelectorAll(".pool .wait.still").length,
  earlier: document.getElementById("earlier").getAttribute("aria-disabled") !== "true", later: document.getElementById("later").getAttribute("aria-disabled") !== "true",
  cards: Object.fromEntries([...document.querySelectorAll(".pool")].map((c) => { const lines = [...c.querySelectorAll(".line:not(.next)")].map((p) => p.getBBox()), plot = c.querySelector(".plot svg").clientWidth;
    return [c.id, { left: c.querySelector(".left").innerText.replace(/\\s+/g, " ").trim(), next: c.querySelectorAll(".line.next, .ring, .act").length, grid: [...c.querySelectorAll(".plot path.grid")].map((p) => p.getAttribute("d")).filter((d) => d.includes("V")).join(),
      line: lines.length ? [Math.min(...lines.map((b) => b.x)), Math.max(...lines.map((b) => b.x + b.width))].map(Math.round) : null, dot: c.querySelectorAll(".dot").length,
      words: [...c.querySelectorAll(".plot .data text")].map((t) => t.textContent), val: c.querySelector(".val")?.innerText ?? null }]; })) })`;
const backView = (ok: (m: Back) => boolean) => until(shared, BACK, (m) => !!m.cards.claude && ok(m)) as Promise<Back>;
const step = (id: "earlier" | "later" | "to-now") => shared.evaluate(`document.getElementById("${id}").click(); true`);
/** Waits for what the page has asked the server, whatever it shows meanwhile. */
const asksFor = async (ok: () => boolean) => {
  for (const end = performance.now() + 5000; !ok() && performance.now() < end;) await Bun.sleep(5);
  expect(ok()).toBe(true);
};
const readWith = (m: Back) => m.bands === 0 && m.shown !== "";
const dayOf = (t: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(t), WEEK_MS = 7 * 864e5;
const open66 = async (s: ReturnType<typeof serveLimits>) => { await shared.goto(s.url); await limitsView((m) => m.claude.left.startsWith("66%")); return backView((m) => m.days.length > 9); };

limitsTest("going back moves the ruler and all four cards one week, shows only what was read, and Now brings today back", async (s) => {
  const today = await open66(s), dated = (m: Back, weeks: number) => m.days.every((d) => { const t = Date.parse(d + "T12:00:00Z"); return t > LIMITS_NOW - 5 * 864e5 - weeks * WEEK_MS && t < LIMITS_NOW + 11 * 864e5 - weeks * WEEK_MS; });
  expect([today.toNow, today.later, today.earlier, today.shown, today.line]).toEqual([false, false, true, "", true]);
  expect(s.state.earlier).toEqual([]); // nothing earlier is asked for before he goes back
  await step("earlier");
  const one = await backView(readWith);
  expect(dated(one, 1)).toBe(true);
  expect([one.now, one.line, one.toNow, one.later]).toEqual([true, true, true, true]); // Now is still among these days
  await step("earlier");
  const two = await backView((m) => readWith(m) && !m.now);
  expect(dated(two, 2)).toBe(true);
  expect(two.days).toContain(dayOf(LIMITS_NOW - 2 * WEEK_MS + 864e5));
  expect(two.line).toBe(false); // no Now line where Now is not
  for (const m of [one, two]) for (const [id, c] of Object.entries(m.cards)) {
    expect([id, c.next, c.words]).toEqual([id, 0, []]); // no forecast, and no word of one
    expect(c.grid).toBe(m.cards.claude!.grid); // the same days at the same places in every card
    expect(c.left).toBe(today.cards[id]!.left); // the big number stays today's, in the same words
  }
  for (const c of Object.values(one.cards)) expect(c.dot).toBe(1);
  for (const id of ["claude", "codex", "grok"]) expect(two.cards[id]!.line![1] - two.cards[id]!.line![0]).toBeGreaterThan(740); // from edge to edge, resets and all
  await step("to-now");
  const again = await backView((m) => !m.toNow);
  expect({ ...again, shown: "", focus: "" }).toEqual({ ...today, focus: "" });
  expect(again.shown).toBe("Now");
}, { ms: 30_000 });

limitsTest("the first time something is seen to come at once and nothing jumps; the second time the days are just there", async (s) => {
  const place = `JSON.stringify([...document.querySelectorAll(".pool, .ruler, #earlier, #later, .pool .left b, .plot")].map((e) => { const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }))`;
  await open66(s);
  const before = await shared.evaluate(place), gate = Promise.withResolvers<void>();
  s.state.slow = gate.promise;
  // In the very same turn: the new days, and a band in every card where their line will be.
  const m: Back = JSON.parse(await shared.evaluate(`document.getElementById("earlier").click(); ${BACK}`));
  expect([m.bands, m.still, m.toNow]).toEqual([4, 0, true]);
  expect(await shared.evaluate(place)).toBe(before);
  const box = JSON.parse(await shared.evaluate(`JSON.stringify(document.querySelector("#codex .plot").getBoundingClientRect())`));
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + box.width * 0.3, y: box.y + 40 });
  expect((await backView((v) => v.cards.codex!.val !== null)).cards.codex!.val).toBe("Reading…");
  gate.resolve();
  const read = await backView(readWith);
  expect(read.cards.codex!.val).toMatch(/^\d+%$/); // the readout stayed where it was and has its number
  expect(await shared.evaluate(place)).toBe(before);
  const asked = s.state.earlier.length;
  await step("to-now");
  s.state.away = true;
  const second: Back = JSON.parse(await shared.evaluate(`document.getElementById("earlier").click(); ${BACK}`));
  expect([second.bands, second.cards.codex!.line]).toEqual([0, read.cards.codex!.line]);
  expect(s.state.earlier.length).toBe(asked);
  expect(asked).toBe(1);
});

limitsTest("stepping back and forth moves nothing on any card, with a number of three digits on each", async (s) => {
  s.state.reply = (body) => { body.cards.forEach((c: any, i: number) => { c.limits[0].left = i ? 100 : 139; }); return Response.json(body); };
  const where = `JSON.stringify(Object.fromEntries([...document.querySelectorAll(".pool")].flatMap((c) => ["", ".title", ".left", ".left b", ".left span", ".note", ".seg", ".plot"].flatMap((q) => {
    const e = q ? c.querySelector(q) : c, r = e?.getBoundingClientRect(); return r ? [[(c.id + " " + q).trim(), [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 10) / 10)]] : []; }))))`;
  const moved: string[] = [];
  for (const width of [390, 768, 1181, 1440]) {
    await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
    await shared.goto(s.url);
    await limitsView((m) => m.claude.left.startsWith("139%") && m.grok.left.startsWith("100%"));
    const before = JSON.parse(await shared.evaluate(where)) as Record<string, number[]>;
    expect(Object.keys(before)).toHaveLength(30); // four cards, two of them with a switch
    for (const [id, what] of [["earlier", "one week back"], ["earlier", "two weeks back"], ["later", "one week back again"], ["to-now", "now"]] as const) {
      await step(id);
      await backView((m) => m.bands === 0 && m.shown !== "");
      const after = JSON.parse(await shared.evaluate(where)) as Record<string, number[]>;
      for (const [part, at] of Object.entries(before)) if (String(after[part]) !== String(at)) moved.push(`${width} px, ${what}, ${part}: ${at} to ${after[part]}`);
    }
  }
  expect(moved).toEqual([]);
});

limitsTest("other days slide in for a pointer; a key in the middle of the slide ends it, and by keyboard they are just there", async (s) => {
  await open66(s);
  const moving = async (detail: number, id: string) => JSON.parse(await shared.evaluate(`document.getElementById("${id}").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: ${detail} }));
    JSON.stringify([document.getElementById("days"), ...document.querySelectorAll(".plot .data")].map((e) => e.getAnimations().length))`));
  expect(await moving(1, "earlier")).toEqual([1, 1, 1, 1, 1]); // the ruler and four charts
  // In one turn, so that the slide cannot have ended by itself.
  expect(JSON.parse(await shared.evaluate(`JSON.stringify([1, 0].map((detail) => { document.getElementById("earlier").dispatchEvent(new MouseEvent("click", { bubbles: true, detail })); return document.getElementById("days").getAnimations().length; }))`))).toEqual([1, 0]);
  expect(await moving(0, "to-now")).toEqual([0, 0, 0, 0, 0]);
});

limitsTest("every month has three letters: on the ruler of an earlier week, in the days said and in the readout", async (s) => {
  const year = new Date(LIMITS_NOW).getUTCFullYear(), all = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], mids = all.map((_, m) => Date.UTC(year, m, 15, 12));
  await open66(s);
  // The ruler's own helper, which Agents per Mac and Spend by project use as well.
  const said = (small: boolean) => shared.evaluate(`JSON.stringify((() => { const box = document.getElementById("days"), row = ${JSON.stringify(mids)}.map((at, i) => { const d = document.createElement("span"); d.className = "d"; d.style.left = i * 80 + 40 + "px"; d.at = at; return d; });
    box.append(...row); TLMonths(row, [Infinity, Infinity], ${small}); const out = row.map((d) => d.innerHTML); row.forEach((d) => d.remove()); return out; })())`).then(JSON.parse);
  expect(await said(false)).toEqual(all.map((m) => "15 " + m));
  expect(await said(true)).toEqual(all.map((m) => m + "<br>15"));
  // And the page itself, with its clock in the middle of September.
  await shared.evaluate(`Date.now = () => ${Date.UTC(year + 1, 8, 15, 12)}; window.minute(); true`);
  await shared.evaluate(`document.querySelector("#claude .plot").dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); true`);
  expect((await limitsRead()).at).toMatch(/^\w{3} \d+ Sep, /);
  await step("earlier");
  expect((await backView((m) => m.shown !== "")).shown).toMatch(/^\d+ Sep to \d+ Sep$/);
});

for (const weeks of [0, 1]) limitsTest(`at Now the hand says what the card says, also when that is nothing, ${weeks ? "one week back" : "today"}`, async (s) => {
  // Claude is withheld now; its last stored reading is 63%, some hours old.
  s.state.reply = (body) => {
    const l = body.cards[0].limits[0], last = body.at - 5 * 3600e3;
    Object.assign(l, { left: null, read_at: null, burn: null, future: [], resets: [], empty_at: null, unused_at_reset: null, each: [], past: [{ kind: "read", pts: [[last - 80 * 3600e3, 90], [last, 63]] }] });
    return Response.json(body);
  };
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left === "No reading" && m.codex.left === "37% left");
  if (weeks) { await step("earlier"); await backView(readWith); }
  const box = JSON.parse(await shared.evaluate(`JSON.stringify((() => { const p = document.querySelector("#claude .plot").getBoundingClientRect(), n = document.querySelector("#claude .today").getBoundingClientRect(); return { x: n.x, y: p.y + 60 }; })())`));
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + 1, y: box.y });
  const said = (await backView((v) => v.cards.claude!.val !== null)).cards;
  expect([said.claude!.val, said.codex!.val]).toEqual(["No reading", "37%"]);
  expect(await shared.evaluate(`document.querySelectorAll("#claude .meet").length`)).toBe(0); // and no point on a line that is not there
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  await backView((v) => v.cards.claude!.val === null);
  // By keyboard the chart begins at Now: a screen reader hears the same.
  await shared.evaluate(`document.querySelector("#claude .accts").focus(); true`);
  for (let i = 0; i < 6 && !(await shared.evaluate(`document.activeElement.matches("#claude .plot")`)); i++) await keyPress(shared, "Tab", 9);
  expect((await backView((v) => v.cards.claude!.val !== null)).cards.claude!.val).toBe("No reading");
  expect(await shared.evaluate(`document.querySelector("#claude .plot").getAttribute("aria-valuetext")`)).toMatch(/: No reading$/);
});

limitsTest("other accounts of the same size: the kept days, the oldest day and an answer on its way all go", async (s) => {
  let m = await open66(s);
  for (let i = 0; i < 9 && m.earlier; i++) { const { shown } = m; await step("earlier"); m = await backView((v) => readWith(v) && v.shown !== shown); }
  const asked = s.state.earlier.length, gate = Promise.withResolvers<void>();
  // Another Codex account signs in. An answer that names nobody in between changes nothing.
  s.state.reply = (body) => { body.cards[1].who = {}; return Response.json(body); };
  await shared.evaluate(minuteLater);
  await asksFor(() => s.state.asked > 1);
  await Bun.sleep(100);
  expect((await backView(() => true)).bands).toBe(0);
  expect(s.state.earlier.length).toBe(asked);
  s.state.reply = (body) => { body.cards[1].who.codex.handle = "e".repeat(32); return Response.json(body); };
  s.state.slow = gate.promise;
  await shared.evaluate(minuteLater);
  const other = await backView((v) => v.bands === 4);
  expect([other.earlier, other.cards.codex!.line]).toEqual([true, null]); // where its readings begin is not known yet
  await asksFor(() => s.state.earlier.length === asked + 1);
  // And another one while that is on its way: its answer is not waited for.
  s.state.reply = (body) => { body.cards[1].who.codex.handle = "f".repeat(32); return Response.json(body); };
  await shared.evaluate(minuteLater);
  await asksFor(() => s.state.earlier.length === asked + 2);
  expect(s.state.earlier.at(-1)).toBe(s.state.earlier.at(-2)!);
  gate.resolve();
  const read = await backView(readWith);
  expect([read.days, read.earlier]).toEqual([m.days, false]);
  expect(read.cards.claude!.line).toEqual(m.cards.claude!.line);
});

limitsTest("Refresh reads the shown earlier days again, and time does; what is drawn stays until the new answer is there", async (s) => {
  await open66(s);
  await step("earlier");
  await backView(readWith);
  await step("earlier");
  const seen = await backView((m) => readWith(m) && !m.now), gate = Promise.withResolvers<void>();
  expect([s.state.earlier.length, s.state.anew.length]).toEqual([2, 0]);
  const [first, second] = s.state.earlier as [number, number];
  s.state.slow = gate.promise;
  await shared.evaluate(`document.getElementById("refresh-now").click(); true`);
  await asksFor(() => s.state.anew.length === 1);
  expect((await backView(() => true)).cards).toEqual(seen.cards);
  gate.resolve();
  await asksFor(() => s.state.anew.length === 2);
  expect([...s.state.anew].sort()).toEqual([second, first].sort());
  await until(shared, `document.getElementById("refresh-now").getAttribute("aria-busy")`, (busy) => busy === false);
  // Ten minutes on, only the stretch with days a late row can still reach is asked for again. A failure leaves what is drawn.
  const asked = s.state.earlier.length;
  s.state.away = true;
  await pageClock(9 * 60e3);
  await pageMinute();
  await Bun.sleep(100);
  expect(s.state.earlier.length).toBe(asked);
  await pageClock(60e3);
  await pageMinute();
  await asksFor(() => s.state.earlier.length > asked);
  await Bun.sleep(100);
  const after = await backView(() => true);
  expect([after.bands, after.cards.codex!.line !== null, after.cards.codex!.words, [...new Set(s.state.earlier.slice(asked))]]).toEqual([0, true, [], [first]]);
});

limitsTest("steps past the oldest day, before it is known, end on the oldest week that has a reading", async (s) => {
  const gate = Promise.withResolvers<void>();
  await open66(s);
  s.state.slow = gate.promise;
  for (let i = 0; i < 8; i++) await step("earlier");
  gate.resolve();
  const m = await backView(readWith);
  expect(m.days).toContain(dayOf(LIMITS_NOW - 32 * 864e5)); // Claude's first readings are 33 days old
  expect([m.earlier, m.later, m.toNow]).toEqual([false, true, true]);
  expect(m.cards.claude!.line).not.toBeNull();
  await step("later"); // one press is one week, from what is shown
  expect((await backView((v) => readWith(v) && v.shown !== m.shown)).days).toContain(dayOf(LIMITS_NOW - 25 * 864e5));
});

limitsTest("a store without a reading turns Earlier off, and Refresh turns it on again once there is one", async (s) => {
  s.store.unread = true; // when each series began: nothing yet
  await open66(s);
  await step("earlier");
  await asksFor(() => s.state.earlier.length === 1);
  await backView((m) => !m.earlier && !m.toNow);
  await until(shared, `document.getElementById("refresh-now").getAttribute("aria-busy")`, (busy) => busy === false);
  await press("#refresh-now");
  await until(shared, `document.getElementById("refresh-now").getAttribute("aria-busy")`, (busy) => busy === false);
  expect((await backView(() => true)).earlier).toBe(false); // still nothing there
  s.store.unread = false;
  const anew = s.state.anew.length;
  await press("#refresh-now");
  await until(shared, `document.getElementById("refresh-now").getAttribute("aria-busy")`, (busy) => busy === false);
  expect([s.state.anew.length > anew, (await backView((m) => m.bands === 0)).earlier]).toEqual([true, true]);
  await step("earlier");
  const m = await backView(readWith);
  expect([m.toNow, m.cards.claude!.line![0] < 60, m.cards.claude!.words]).toEqual([true, true, []]);
});

limitsTest("the same account on another meter: an earlier line of the meter before is not drawn, held or on its way", async (s) => {
  await open66(s);
  await step("earlier");
  const seven = await backView(readWith), asked = s.state.earlier.length, gate = Promise.withResolvers<void>();
  expect(seven.cards.codex!.line![0]).toBeLessThan(60);
  s.state.late = gate.promise; // made under the 7-day meter, and let go under the other one
  await step("earlier");
  await asksFor(() => s.state.made.length === asked + 1);
  s.state.late = null;
  s.store.codexShort = true; // Codex reads its 5-hour window now: same account, same size
  setSystemTime(LIMITS_NOW + 60e3);
  await shared.evaluate(minuteLater);
  for (const end = performance.now() + 5000; (await keptAnswer()).at <= LIMITS_NOW && performance.now() < end;) await Bun.sleep(5);
  expect((await keptAnswer()).at).toBeGreaterThan(LIMITS_NOW);
  gate.resolve();
  const old = await backView((m) => readWith(m) && !m.now);
  expect([old.cards.codex!.line, old.cards.codex!.words]).toEqual([null, ["No reading"]]);
  expect(old.cards.grok!.line![0]).toBeLessThan(60); // the others were read again
  await step("later"); // the stretch that was already there is not of this meter either
  const near = await backView((m) => readWith(m) && m.now);
  expect(near.cards.codex!.line === null || near.cards.codex!.line![0] > 300).toBe(true);
});

/** Another tab's Refresh, past every gate: the server now reads Codex's 5-hour window (`short`) or its week. */
async function turnCodex(s: ReturnType<typeof serveLimits>, short: boolean) {
  s.store.codexShort = short;
  const meter = async () => ((await (await s.ask("/api/limits", { headers: { "X-Tokenlayer-Refresh": "1" } })).json()) as any).cards.find((c: any) => c.provider === "codex").limits[0].meter;
  for (const end = performance.now() + 5000; await meter() !== (short ? "codex 5h" : "codex 7d") && performance.now() < end;) await Bun.sleep(5);
  expect(await meter()).toBe(short ? "codex 5h" : "codex 7d");
}
const oldLine = (m: Back) => m.cards.codex!.line !== null && m.cards.codex!.line[0]! < 60;

limitsTest("earlier days of a meter the server went over to are not drawn under the one before: the cards are read again first", async (s) => {
  await turnCodex(s, true);
  await open66(s);
  await turnCodex(s, false); // the tab still shows the 5-hour one
  s.hold(); // its next main answer waits, so what stands there without it can be seen
  const asked = s.state.asked;
  await step("earlier");
  const without = await backView((m) => oldLine(m) || s.state.asked > asked);
  expect([oldLine(without), without.still]).toEqual([false, 0]); // neither drawn, nor called unreadable yet
  s.release();
  const m = await backView((v) => readWith(v) && oldLine(v));
  expect([m.cards.codex!.left, m.cards.codex!.words, s.state.asked - asked]).toEqual(["37% left", [], 1]);
});

limitsTest("earlier days of a meter the server has left again are not kept under the one the cards show", async (s) => {
  await turnCodex(s, true);
  await open66(s);
  await turnCodex(s, false);
  const gate = Promise.withResolvers<void>();
  s.state.late = gate.promise; // made of the week, handed out when the server is back
  await step("earlier");
  await asksFor(() => s.state.made.length === 1);
  s.state.late = null;
  await turnCodex(s, true);
  gate.resolve();
  const m = await backView(readWith);
  expect([oldLine(m), s.state.earlier.length]).toEqual([false, 2]);
  expect(m.cards.grok!.line![0]).toBeLessThan(60); // the other cards have their days
});

limitsTest("a server that goes on naming another meter for earlier days: one question more, then they could not be read", async (s) => {
  s.state.reply = (body) => { for (const c of body.cards) if (c.provider === "codex") c.limits[0].meter = "codex 1h"; return Response.json(body); };
  await open66(s);
  const asked = s.state.asked;
  await step("earlier");
  const m = await backView((v) => oldLine(v) || v.still === 4);
  expect(Object.values(m.cards).map((c) => c.words)).toEqual(Array(4).fill(["Could not be read"]));
  expect([s.state.asked - asked, s.state.earlier.length]).toEqual([1, 2]);
  await pageMinute(); // the same minute: the days are asked for as after any failure, the cards are not
  await asksFor(() => s.state.earlier.length === 3);
  await backView((v) => v.still === 4);
  expect([s.state.asked - asked, s.state.earlier.length]).toEqual([1, 3]);
});

limitsTest("the minute's new answer does not throw him back to now", async (s) => {
  await open66(s);
  await step("earlier");
  await step("earlier");
  const back = await backView((m) => readWith(m) && !m.now), asked = s.state.asked;
  s.swap("never");
  await shared.evaluate(minuteLater);
  await limitsView((m) => /^19[37]%/.test(m.claude.left)); // the number is today's
  expect(s.state.asked).toBeGreaterThan(asked);
  const after = await backView((m) => readWith(m));
  expect([after.days, after.now, after.toNow, after.cards.claude!.next]).toEqual([back.days, false, true, 0]);
  expect(after.cards.claude!.left).toMatch(/^19[37]% left of 200%$/);
});

limitsTest("earlier days that cannot be read say so in every card, keep today's numbers, and are asked for again", async (s) => {
  await open66(s);
  s.state.away = true;
  await step("earlier");
  const failed = await backView((m) => m.still === 4);
  for (const [id, c] of Object.entries(failed.cards)) expect([id, c.words]).toEqual([id, ["Could not be read"]]);
  expect(failed.cards.claude!.left).toBe("66% left of 200%");
  expect(failed.cards.claude!.line![0]).toBeGreaterThan(300); // the days that are known keep their line
  s.state.away = false;
  await pageMinute();
  const read = await backView(readWith);
  expect(read.cards.claude!.line![0]).toBeLessThan(60);
  expect(read.cards.claude!.words).toEqual([]);
});

limitsTest("the arrow stops at the oldest day any provider has; one without readings there says No reading, never 0", async (s) => {
  let m = await open66(s), steps = 0;
  while (m.earlier && steps < 9) { await step("earlier"); steps++; m = await backView((v) => readWith(v) && v.shown !== m.shown); }
  expect(steps).toBe(5); // Claude's readings begin 33 days ago, and the oldest view still holds that day
  expect(m.days).toContain(dayOf(LIMITS_NOW - 32 * 864e5));
  expect(m.cards.claude!.line).not.toBeNull();
  expect([m.cards.antigravity!.line, m.cards.antigravity!.words]).toEqual([null, ["No reading"]]);
  const box = JSON.parse(await shared.evaluate(`JSON.stringify(document.querySelector("#claude .plot").getBoundingClientRect())`));
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + box.width * 0.95, y: box.y + 40 });
  const read = await backView((v) => v.cards.claude!.val !== null);
  expect(read.cards.claude!.val).toMatch(/^\d+%$/);
  expect(read.cards.antigravity!.val).toBe("No reading");
  const asked = s.state.earlier.length;
  expect(asked).toBeLessThanOrEqual(steps); // one question a step at most
  await step("earlier"); // it does nothing more
  await Bun.sleep(50);
  expect((await backView(() => true)).days).toEqual(m.days);
  expect(s.state.earlier.length).toBe(asked);
});

for (const width of [1440, 390])
  limitsTest(`four steps back at once, ${width} px: the waiting band, then "Could not be read", stay inside the card`, async (s) => {
    // Of every card: how far its band ends from the chart's two sides, and how far its words are from the middle.
    const places = `JSON.stringify([...document.querySelectorAll(".pool")].map((c) => { const p = c.querySelector(".plot").getBoundingClientRect(), x0 = p.left + (parseFloat(getComputedStyle(c).getPropertyValue("--gut")) || 0), b = c.querySelector(".wait").getBoundingClientRect();
      return { band: [Math.round(b.left - x0), Math.round(p.right - b.right)], words: [...c.querySelectorAll(".plot .data text")].map((t) => { const r = t.getBoundingClientRect(); return Math.round((r.left + r.right) / 2 - (x0 + p.right) / 2); }) }; }))`;
    const gate = Promise.withResolvers<void>();
    await open66(s);
    s.state.slow = gate.promise;
    s.state.away = true;
    for (let i = 0; i < 4; i++) await step("earlier");
    expect(JSON.parse(await shared.evaluate(places))).toEqual(Array(4).fill({ band: [0, 0], words: [] })); // from side to side, and no further
    gate.resolve();
    for (const c of Object.values((await backView((v) => v.still === 4)).cards)) expect(c.words).toEqual(["Could not be read"]);
    for (const c of JSON.parse(await shared.evaluate(places))) {
      expect(c.band).toEqual([0, 0]);
      expect(Math.abs(c.words[0])).toBeLessThan(6);
    }
  }, { width });

limitsTest("going back, the first day shown and every 1st say their month; no two days touch, at any width and in a wide font", async (s) => {
  type Day = { day?: string; text: string; left: number; right: number };
  const bad: string[] = [], read = async () => JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll(".limits .d")].map((d) => { const r = d.getBoundingClientRect(); return { day: d.dataset.day, text: d.innerText.split(/\\s+/).join(" "), left: r.left, right: r.right }; }).sort((a, b) => a.left - b.left))`)) as Day[];
  let turns = 0;
  for (const font of ["", "wide "]) for (const width of [1920, 1440, 1101, 1100, 900, 761, 390, 360, 320]) {
    await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
    await open66(s);
    if (font) await shared.evaluate(`{ const sheet = new CSSStyleSheet(); sheet.replaceSync('* { font-family: "DejaVu Sans", "Verdana", sans-serif !important; letter-spacing: .02em !important; }'); document.adoptedStyleSheets = [sheet]; } true`);
    await pageMinute();
    if ((await read()).some((d) => MONTHS.test(d.text))) bad.push(`${font}${width}: a month today`);
    for (let weeks = 1; weeks <= 5; weeks++) {
      await step("earlier");
      await backView(readWith);
      const all = await read(), days = all.filter((d) => d.day), now = all.find((d) => !d.day), here = `${font}${width}, ${weeks} back: `;
      all.forEach((d, i) => { if (i && all[i - 1]!.right > d.left) bad.push(`${here}${all[i - 1]!.text} touches ${d.text}`); });
      if (all[0]!.left < 0 || all.at(-1)!.right > width) bad.push(here + "a day outside the page");
      if (!MONTHS.test(days[0]!.text)) bad.push(`${here}the first day is ${days[0]!.text}`);
      if (days.length < 7) bad.push(`${here}only ${days.length} days`);
      let said = days[0]!.day!.split("/")[1];
      days.forEach((d, i) => {
        const [date, month] = d.day!.split("/") as [string, string], beside = now && Math.min(Math.abs(now.left - d.right), Math.abs(d.left - now.right)) < 40;
        if (!d.text.split(" ").includes(String(Number(date)))) bad.push(`${here}${d.day} is called ${d.text}`);
        if (i === 0) return;
        if (MONTHS.test(d.text) !== (month !== said) && !beside) bad.push(`${here}${d.day} says ${d.text}`);
        if (MONTHS.test(d.text)) { said = month; turns++; }
      });
    }
  }
  expect(turns).toBeGreaterThan(20); // the control: five weeks back always hold a 1st
  expect(bad).toEqual([]);
}, { ms: 60_000 });

for (const touch of [false, true])
  limitsTest(`scrolled down${touch ? ", to a finger" : ""}: the arrows stay with the days, no card passes beside them, and they still work`, async (s) => {
    const read = `JSON.stringify((() => {
      const box = (e) => e.getBoundingClientRect(), hit = (x, y) => document.elementFromPoint(x, y), a = box(document.getElementById("earlier")), r = box(document.querySelector(".ruler")), w = box(document.querySelector(".weeks"));
      const u = document.getElementById("updated"), words = document.createRange();
      words.selectNodeContents(u);
      const b = box(words);
      return { y: scrollY, arrow: hit(a.left + a.width / 2, a.top + a.height / 2)?.closest("button")?.id, inView: a.top + a.height / 2 > 0 && a.top < 44, beside: Math.round(w.top - r.top), under: Math.round(r.top - w.bottom),
        card: [40, innerWidth / 2].some((x) => [2, w.height / 2, w.height - 2].some((y) => hit(x, w.top + y)?.closest(".pool"))), updated: u.contains(hit(b.left + b.width / 2, b.top + b.height / 2)) }; })())`;
    if (touch) await shared.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    try {
      for (const width of [1440, 1100, 900, 760, 390]) {
        await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 560, deviceScaleFactor: 1, mobile: width < 600 });
        await open66(s);
        const before = JSON.parse(await shared.evaluate(read));
        expect([width, before.updated, before.arrow]).toEqual([width, true, "earlier"]); // at the top nothing lies over "Updated"
        await shared.evaluate(`scrollTo(0, 400); true`);
        const after = JSON.parse(await shared.evaluate(read));
        expect([width, after.y, after.inView, after.arrow, after.card]).toEqual([width, 400, true, "earlier", false]);
        expect([width, width > 1100 ? after.beside : after.under]).toEqual([width, 0]); // on the ruler, or right above it
        await shared.evaluate(`{ const a = document.getElementById("earlier").getBoundingClientRect(); document.elementFromPoint(a.left + a.width / 2, a.top + a.height / 2).closest("button").click(); } true`);
        expect((await backView(readWith)).toNow).toBe(true);
      }
    } finally { if (touch) await shared.send("Emulation.setTouchEmulationEnabled", { enabled: false }); }
  }, { ms: 30_000 });

limitsTest("a hub silent since the server's start: only Claude's earlier weeks could not be read, and they come with the hub", async (s) => {
  s.state.silent = true;
  await shared.goto(s.url);
  await limitsView((m) => m.codex.left === "37% left");
  await step("earlier");
  const m = await backView((v) => v.shown !== "" && v.bands === 1);
  expect([m.still, m.cards.claude!.words]).toEqual([1, ["Could not be read"]]);
  for (const id of ["codex", "grok"]) expect([id, m.cards[id]!.line![0] < 60, m.cards[id]!.words]).toEqual([id, true, []]);
  s.state.silent = false;
  await shared.evaluate(`document.getElementById("refresh-now").click(); true`); // the stand-in server's clock stands still: only this makes it ask the hub again
  const read = await backView((v) => readWith(v) && v.cards.claude!.left.startsWith("66%"));
  expect([read.cards.claude!.line![0] < 60, read.cards.claude!.words]).toEqual([true, []]);
});

limitsTest("the hub comes back with the same accounts: Claude's missing days are asked for with the next minute's answer, once a minute, without Refresh", async (s) => {
  await open66(s);
  const named = (await (await fetch(s.url + "api/limits")).json()).cards[0];
  // The server starts anew while the hub is silent. The page goes on naming the same two accounts.
  s.state.silent = true;
  // Keep the page's first answer in flight through the first look back. The saved answer is already on screen.
  const first = Promise.withResolvers<void>();
  let held = false;
  s.state.reply = async (body) => {
    if (!held) { held = true; await first.promise; }
    body.cards[0] = named;
    return Response.json(body);
  };
  s.swap("usual");
  await shared.goto(s.url);
  await asksFor(() => held);
  await limitsView((m) => m.claude.left.startsWith("66%"));
  await step("earlier");
  await backView((m) => m.bands === 1 && m.still === 1);
  let clock = LIMITS_NOW;
  const asked = s.state.earlier.length, later = async (ms: number) => {
    setSystemTime(clock += ms);
    // The server gives its last answer at once and works out the next: have that one ready before the page asks.
    for (let i = 0; i < 100 && (await (await fetch(s.url + "api/limits")).json()).at < clock; i++) await Bun.sleep(5);
    await pageClock(ms);
    await lookAway(false);
    first.resolve();
    // A busy page ignores the look. Try again until it saves this answer, even if the pending request supplied it.
    for (const end = performance.now() + 5000; (await keptAnswer()).at < clock && performance.now() < end;) {
      await Bun.sleep(5);
      await lookAway(false);
    }
    expect((await keptAnswer()).at).toBe(clock);
    await Bun.sleep(60);
    return s.state.earlier.length - asked;
  };
  expect(await later(20e3)).toBe(0); // a newer answer, but the minute is not over
  expect(await later(40e3)).toBe(1); // asked again, and the hub is still silent
  expect((await backView((m) => m.bands === 1)).cards.claude!.words).toEqual(["Could not be read"]);
  s.state.silent = false;
  expect(await later(60e3)).toBe(2);
  const read = await backView(readWith);
  expect([read.cards.claude!.line![0] < 60, read.cards.claude!.words]).toEqual([true, []]);
  expect(await later(60e3)).toBe(2); // all there: nothing more to ask
  expect([s.state.anew, s.posted]).toEqual([[], []]); // nobody pressed Refresh
});

limitsTest("a stretch that keeps failing does not keep Refresh from the other one", async (s) => {
  await open66(s);
  await step("earlier");
  await backView(readWith);
  await step("earlier");
  const seen = await backView((m) => readWith(m) && !m.now), [newer, older] = s.state.earlier as [number, number];
  expect([s.state.earlier.length, newer > older]).toEqual([2, true]);
  s.state.away = older;
  await shared.evaluate(`document.getElementById("refresh-now").click(); true`);
  await asksFor(() => s.state.anew.includes(newer));
  await until(shared, `document.getElementById("refresh-now").getAttribute("aria-busy")`, (busy) => busy === false);
  expect((await backView((m) => m.bands === 0)).cards).toEqual(seen.cards); // what was read stays
  expect(s.state.anew.filter((b) => b === newer).length).toBe(1); // read once, and good again
  // The other one is still wanted: it is read as soon as it can be.
  s.state.away = false;
  const before = s.state.anew.length;
  await pageMinute();
  await asksFor(() => s.state.anew.length > before);
  expect(s.state.anew.slice(before)).toEqual([older]);
});

limitsTest("by keyboard the days are just there, by pointer they come from their side, with reduced motion they do not move", async (s) => {
  const press = async (name: string, code: number, text?: string) => {
    await shared.send("Input.dispatchKeyEvent", { type: "keyDown", key: name, code: name, windowsVirtualKeyCode: code, ...(text ? { text } : {}) });
    await shared.send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name, windowsVirtualKeyCode: code });
  };
  const moving = `document.getAnimations().filter((a) => !a.transitionProperty && a.animationName !== "wait" && a.playState === "running").length`;
  await open66(s);
  await shared.evaluate(`document.getElementById("earlier").focus(); true`);
  await press("Enter", 13, "\r");
  await backView(readWith);
  expect(await shared.evaluate(moving)).toBe(0);
  const pointer = (id: string) => `document.getElementById("${id}").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); ${moving}`;
  expect(await shared.evaluate(pointer("later"))).toBe(5); // the ruler and four lines, as one
  await shared.evaluate(pointer("earlier"));
  // Now goes with its use: the focus moves to the arrow beside it, not to nowhere.
  await shared.evaluate(`document.getElementById("to-now").focus(); true`);
  await press("Enter", 13, "\r");
  const now = await backView((m) => !m.toNow);
  expect([now.focus, now.later]).toEqual(["earlier", false]);
  await shared.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  try {
    // The ruler stays from draw to draw and may still have the two moves from before: only what this step starts counts.
    await until(shared, moving, (n) => n === 0);
    expect(await shared.evaluate(pointer("earlier"))).toBe(0);
  } finally { await shared.send("Emulation.setEmulatedMedia", { features: [] }); }
});

for (const touch of [false, true])
  limitsTest(`every width${touch ? ", to a finger" : ""}: the arrows meet no other control, day or card, and nothing pushes the page sideways`, async (s) => {
    const bad: string[] = [];
    if (touch) await shared.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    try {
      for (const width of [1920, 1440, 1280, 1101, 1100, 900, 761, 760, 390, 320]) {
        await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
        await open66(s);
        await step("earlier");
        await backView(readWith);
        bad.push(...JSON.parse(await shared.evaluate(`JSON.stringify((() => {
          const words = (e) => { const r = document.createRange(); r.selectNodeContents(e); return r; }, box = (e) => (e.id === "updated" ? words(e) : e).getBoundingClientRect(), meet = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5, out = [];
          const mine = ["to-now", "earlier", "later"].map((id) => document.getElementById(id));
          for (const e of [...document.querySelectorAll(".refresh, .updated, h1, .limits .d, .pool .accts, .pool .seg button, .plot")]) for (const b of mine) if (e.getClientRects().length && meet(box(e), box(b))) out.push(b.id + " on " + (e.id || e.className || e.tagName));
          mine.forEach((a, i) => { for (const b of mine.slice(i + 1)) if (meet(box(a), box(b))) out.push(a.id + " on " + b.id); });
          if (${touch}) for (const b of mine) if (box(b).width < 44 || box(b).height < 44) out.push(b.id + " is small");
          if (document.documentElement.scrollWidth > innerWidth) out.push("sideways scroll");
          return [...new Set(out)];
        })())`)).map((x: string) => `${width}: ${x}`));
      }
    } finally { if (touch) await shared.send("Emulation.setTouchEmulationEnabled", { enabled: false }); }
    expect(bad).toEqual([]);
  });

// ---------- the Claude routing page of today (route.js), over an invented hub (fixtures/routing.ts) ----------
const ROUTE_NOW = SATURDAY + 37 * 60_000;
type Gate = ReturnType<typeof Promise.withResolvers<void>>;
/** `hold` keeps back the answers that come next, each made at once and handed out when it is let go, so two can overtake. */
function serveRoute(scene: RouteScene = "usual") {
  const state = { paths: [] as string[], posted: [] as { path: string; body: any; token: string | null }[], asked: 0, long: 0, forced: 0, held: [] as Gate[], hold: false, fail: false, down: false, broken: "", deaf: false, refuse: false, post: null as Gate | null,
    /** The hub is silent as soon as the change that comes next is done. */
    thenDeaf: false, answered: [] as number[] };
  const server = serve(async (r) => {
    const { pathname, search } = new URL(r.url), headers = new Headers(r.headers);
    state.paths.push(pathname);
    headers.set("Tailscale-User-Login", "fixture");
    if (r.method === "POST") {
      state.posted.push({ path: pathname, body: await r.clone().json(), token: r.headers.get("X-CSRF-Token") });
      if (state.post) await state.post.promise;
      const done = state.refuse ? Response.json({ error: "Hub unavailable (render test)" }, { status: 502 }) : await dashboard.handler(new Request(r, { headers }));
      if (state.thenDeaf) state.deaf = true;
      state.answered.push(done.status);
      return done;
    }
    if (pathname !== "/api/routing-page") return dashboard.handler(new Request(r, { headers }));
    state.asked++;
    if (search === "?projects=30d") state.long++;
    if (r.headers.get("X-Tokenlayer-Refresh")) state.forced++;
    if (state.fail) return Response.json({ error: "Unavailable (render test)" }, { status: 503 });
    await dashboard.ready();
    const answer = await dashboard.handler(new Request(r, { headers }));
    if (state.hold) { const gate = Promise.withResolvers<void>(); state.held.push(gate); await gate.promise; }
    return answer;
  });
  const every: ReturnType<typeof routingDashboard>[] = [];
  // The server has been up for a while: it has read every part before the page asks.
  const make = (name: RouteScene) => {
    const d = routingDashboard({ scene: name, origin: server.url.origin, before: (sql) => { if (state.down || state.broken && sql.includes(state.broken)) throw Error("Store unavailable (render test)"); }, look: () => { if (state.deaf) throw Error("Hub unavailable (render test)"); } });
    let done: Promise<unknown> | undefined;
    every.push(d);
    return { ...d, ready: () => done ??= d.settled() };
  };
  let dashboard = make(scene);
  return { url: server.url.origin + "/routing", state, swap: (name: RouteScene) => { dashboard = make(name); }, get patched() { return dashboard.state.patched; }, get hub() { return dashboard.state; },
    letGo() { state.hold = false; for (const g of state.held.splice(0)) g.resolve(); }, stop() { this.letGo(); state.post?.resolve(); server.stop(true); for (const d of every) d.close(); } };
}
type RouteCard = { name: string; left: string; note: string; fable: string; on: boolean; words: string[]; soft: string[]; key: string; val: string | null; said: string; now: string | null; panel: string | null; bars: number };
type RouteView = { shut: string | null; cards: RouteCard[]; updated: string; stale: boolean; busy: boolean; at: string | null; span: string; search: string; days: string[]; wide: number; focus: string; kept: string;
  order: { name: string; state: string; since: string; press: string | null; busy: boolean; notice: string | null; error: string | null }; ask: string | null; rows: string[]; row: string | null; log: string };
const ROUTE_VIEW = `JSON.stringify((() => {
  const $ = (id) => document.getElementById(id), flat = (e) => e.innerText.replace(/\\s+/g, " ").trim(), shown = (id) => $(id).hidden ? null : flat($(id));
  return { shut: $("shut") && shown("shut"), cards: [...document.querySelectorAll(".pool[data-p]")].map((c) => ({ name: c.querySelector("h2").textContent, left: flat(c.querySelector(".left")), note: flat(c.querySelector(".note")), fable: flat(c.querySelector(".fable")), on: !c.classList.contains("waits"),
      words: [...c.querySelectorAll(".plot .data text:not(.soft)")].map((t) => t.textContent), soft: [...c.querySelectorAll(".plot .data .soft")].map((t) => t.textContent), key: flat(c.querySelector(".key")), val: c.querySelector(".val")?.innerText ?? null,
      said: c.querySelector(".plot").getAttribute("aria-valuetext"), now: c.querySelector(".plot").getAttribute("aria-valuenow"), panel: getComputedStyle(c.querySelector(".pop")).visibility === "visible" ? flat(c.querySelector(".pop")) : null, bars: c.querySelectorAll(".plot .part").length })),
    updated: flat($("updated")), stale: $("updated").classList.contains("stale"), busy: $("refresh-now").getAttribute("aria-busy") === "true", at: shown("at"), span: document.querySelector("#span [aria-pressed=true]").textContent, search: location.search,
    days: [...document.querySelectorAll("#days .d")].filter((d) => getComputedStyle(d).visibility !== "hidden").map(flat), wide: document.documentElement.scrollWidth - innerWidth, focus: document.activeElement.id || document.activeElement.className || document.activeElement.tagName, kept: Object.keys(localStorage).map((k) => localStorage[k]).join(),
    order: { name: flat($("order-h")), state: flat($("state")), since: flat($("since")), press: shown("power"), busy: $("power").getAttribute("aria-busy") === "true", notice: shown("notice"), error: shown("power-error") }, ask: $("ask").open ? flat($("ask")) : null,
    rows: [...document.querySelectorAll("#list .row[data-i]")].map(flat), row: shown("row-val"), log: flat($("log")) };
})())`;
const routeView = (ok: (m: RouteView) => boolean) => until(shared, ROUTE_VIEW, (m) => !!m.cards && ok(m)) as Promise<RouteView>;
const routeRead = async () => JSON.parse(await shared.evaluate(ROUTE_VIEW)) as RouteView;
const first24 = (m: RouteView) => m.cards[0]?.left === "24% left" && !m.busy;
/** A press of the mouse where the element is, as a person's. */
async function mouseOn(selector: string, press = true, x = 0.5, y = 0.5) {
  const p = JSON.parse(await shared.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width * ${x}, y: r.top + r.height * ${y} }); })()`));
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...p });
  if (press) for (const type of ["mousePressed", "mouseReleased"]) await shared.send("Input.dispatchMouseEvent", { type, ...p, button: "left", clickCount: 1 });
}
function routeTest(name: string, body: (s: ReturnType<typeof serveRoute>) => Promise<void>, o: { scene?: RouteScene; width?: number; ms?: number } = {}) {
  test.skipIf(!chrome)("Claude routing: " + name, async () => {
    setSystemTime(ROUTE_NOW); // first: the scene's log is written at this time
    const s = serveRoute(o.scene), width = o.width ?? 1440;
    const { identifier } = await shared.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.clock = ${ROUTE_NOW}; Date.now = () => window.clock;
      { const every = setInterval; window.setInterval = (f, ms) => { if (ms === 30e3) window.minute = f; return every(f, ms); }; }` });
    try {
      await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
      await body(s);
    } finally {
      s.letGo();
      setSystemTime();
      await shared.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await shared.send("Page.navigate", { url: "about:blank" });
      s.stop();
    }
  }, o.ms ?? 30_000);
}

routeTest("who serves, why, and what comes next, from one answer of its own", async (s) => {
  await loadWithoutCachedScripts(s.url);
  const m = await routeView(first24);
  expect(m.cards.map((c) => [c.name, c.left, c.note, c.fable, c.on, c.words, c.soft])).toEqual([
    ["north.example", "24% left", "Serving now its week ends first", "Fable 41% left", true, ["Back Mon 01:00", "Hands over Sun 16:00"].reverse(), []],
    ["south.example", "96% left", "Next about Sun 16:00", "Fable 98% left", false, ["Takes over Sun 16:00", "Hands over Thu 05:00"], ["Back Thu 05:00"]]]);
  expect(m.order).toEqual({ name: "Soonest reset goes first", state: "On", since: "since Thu 18:01", press: "Turn off", busy: false, notice: null, error: null });
  expect([m.updated, m.stale, m.span, m.days.includes("Now"), m.rows.length, m.rows[0]]).toEqual(["Updated 17:37", false, "Plan", true, 5, "Harbour lead: tide tables harbour, on the M1 21M"]);
  expect(s.state.paths.filter((p) => p.startsWith("/api/") || p.endsWith(".js")).sort()).toEqual(["/api/routing-page", "/route.js", "/shell.js"]);
  expect(m.cards[0]!.said).toBe("24% left, Serving now its week ends first, hands over Sun 16:00, back Mon 01:00");
});

routeTest("the kept answer is drawn while the next one is on its way, which then lands in the same elements; no title is kept", async (s) => {
  await shared.goto(s.url);
  const before = await routeView((m) => first24(m) && m.kept.includes("north.example"));
  for (const secret of ["Harbour", "tide", "lighthouse", "11111111", "@"]) expect(before.kept).not.toContain(secret);
  s.swap("first");
  s.state.hold = true;
  await shared.goto(s.url);
  const kept = await routeRead(); // no waiting: what the page holds at its load event, with the request still open
  expect([kept.cards.map((c) => c.left), kept.cards[0]!.words.length, kept.order.state, kept.updated, kept.rows]).toEqual([["24% left", "96% left"], 2, "On", "Updated 17:37", []]);
  await until(shared, `"{}"`, () => s.state.held.length === 1);
  await shared.evaluate(`window.first = document.querySelector(".pool .plot"); window.first.focus(); true`);
  s.letGo();
  const m = await routeView((x) => x.cards[0]!.left === "0% left");
  expect(m.cards.map((c) => c.note)).toEqual(["Empty now back Mon 00:55", "Serving now the other is empty"]);
  expect(await shared.evaluate(`window.first === document.querySelector(".pool .plot") && document.activeElement === window.first`)).toBe(true);
});

routeTest("a kept copy that is broken, or cannot be drawn, costs only itself: the page still asks", async (s) => {
  await shared.goto(s.url);
  await routeView((m) => first24(m) && m.kept.includes("north.example"));
  const { identifier } = await shared.send("Page.addScriptToEvaluateOnNewDocument", { source: `{
    const p = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
    Object.defineProperty(Element.prototype, "innerHTML", { ...p, set(v) { if (String(v).includes("UNDRAWABLE")) { window.faulted = true; throw Error("cannot be drawn (render test)"); } p.set.call(this, v); } }); }` });
  try {
    for (const [change, faulted] of [[`a.accounts[0].name = "UNDRAWABLE"`, true], [`a.accounts[0].left = "many"`, false], [`delete a.bars`, false]] as const) {
      await shared.evaluate(`{ const k = Object.keys(localStorage).find((x) => x.startsWith("tokenlayer.route")), a = JSON.parse(localStorage[k]); ${change}; localStorage[k] = JSON.stringify(a); } true`);
      const asked = s.state.asked;
      await shared.goto(s.url);
      const m = await routeView((x) => first24(x) && x.kept.includes("north.example"));
      expect([change, m.cards.length, m.stale, s.state.asked > asked, await shared.evaluate(`window.faulted === true`)]).toEqual([change, 2, false, true, faulted]);
    }
    // An answer that cannot be drawn is a failed read: the numbers stay with their mark, and the next minute asks again.
    await shared.evaluate(`{ const real = window.fetch; window.fetch = async (...q) => { window.fetch = real; const r = await real(...q);
      return new Response((await r.text()).replace(/"title":"[^"]*"/g, '"title":"UNDRAWABLE"'), { status: r.status, headers: r.headers }); }; } true`);
    await press("#refresh-now");
    expect((await routeView((x) => x.stale && !x.busy)).cards.map((c) => c.left)).toEqual(["24% left", "96% left"]);
    await shared.evaluate(`window.clock += 30e3; window.minute(); true`);
    await routeView((x) => !x.stale);
  } finally { await shared.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }); }
});

routeTest("two reads never overtake each other: the late answer of the first changes nothing", async (s) => {
  await shared.goto(s.url);
  await routeView(first24);
  s.state.hold = true;
  await shared.evaluate(`window.clock += 30e3; window.minute(); true`);
  await until(shared, `"{}"`, () => s.state.held.length === 1); // the old state is on its way
  const old = s.state.held.splice(0)[0]!;
  s.state.hold = false;
  s.swap("off");
  await press("#refresh-now");
  expect((await routeView((m) => m.order.state === "Off" && !m.busy)).cards[0]!.note).toBe("Serving now the hub's own order");
  old.resolve();
  await Bun.sleep(60);
  expect((await routeView(() => true)).order.state).toBe("Off");
});

routeTest("a first load that fails says No reading and no number; a refresh that fails keeps the numbers and says so", async (s) => {
  s.state.hold = true;
  await shared.goto(s.url);
  await until(shared, `"{}"`, () => s.state.held.length === 1);
  const wait = await routeRead();
  expect([wait.updated, wait.cards, wait.order.state, wait.order.press]).toEqual(["Reading…", [], "Reading…", null]);
  expect(await shared.evaluate(`document.getElementById("cards").textContent`)).not.toMatch(/\d/);
  s.state.fail = true;
  await shared.goto(s.url);
  const none = await routeView((m) => m.stale);
  expect([none.updated, none.order.state, none.order.press, none.days, none.rows]).toEqual(["No reading", "No reading", null, [], []]);
  expect(await shared.evaluate(`document.getElementById("cards").innerText.replace(/\\s+/g, " ").trim()`)).toBe("No reading The hub did not answer");
  s.state.fail = false;
  s.letGo();
  await press("#refresh-now");
  await routeView((m) => first24(m) && !m.stale);
  s.state.fail = true;
  await press("#refresh-now");
  expect(await routeView((m) => m.stale && !m.busy)).toMatchObject({ updated: "Updated 17:37", order: { state: "On" }, rows: expect.arrayContaining([expect.stringContaining("21M")]) });
  // Twenty minutes on, with no newer answer: the numbers are from then, and nobody "serves now".
  await shared.evaluate(`window.clock += 20 * 60e3; window.minute(); true`);
  const old = await routeView((m) => m.cards[0]!.left.includes("at"));
  expect(old.cards.map((c) => [c.left, c.note, c.on])).toEqual([["24% left at 17:37", "Served at 17:37", false], ["96% left at 17:37", "waited at 17:37", false]]);
  expect(old.order.since).toBe("read 17:37");
});

routeTest("a hub that stops answering, or a store that does, empties nothing that was read", async (s) => {
  await shared.goto(s.url);
  const good = await routeView(first24);
  for (const part of ["deaf", "down"] as const) {
    s.state[part] = true; // the server itself answers, with 200 and what it still has
    await press("#refresh-now");
    const m = await routeView((x) => x.stale && !x.busy);
    expect([part, m.cards.map((c) => c.left), m.order.state, m.rows]).toEqual([part, good.cards.map((c) => c.left), "On", good.rows]);
    s.state[part] = false;
    await press("#refresh-now");
    await routeView((x) => !x.stale && !x.busy);
  }
  // Only the bars cannot be read again: said where they stand, and not on the plan, whose numbers are new.
  s.state.broken = "AS errors429";
  await press("#refresh-now");
  await routeView((x) => !x.stale && !x.busy);
  await press('#span [data-value="7d"]');
  expect((await routeRead()).stale).toBe(true);
  s.state.broken = "";
  await press("#refresh-now");
  await routeView((x) => !x.stale && !x.busy);
  await press('#span [data-value="plan"]');
  // A dashboard that was started anew has nothing of its own yet: the page keeps what it had of the parts it cannot give.
  for (const part of ["deaf", "down"] as const) {
    s.state[part] = true;
    s.swap("usual");
    await press("#refresh-now");
    const m = await routeView((x) => x.stale && !x.busy);
    expect([part, "started anew", m.cards.map((c) => c.left), m.order.state, m.rows]).toEqual([part, "started anew", good.cards.map((c) => c.left), "On", good.rows]);
    s.state[part] = false;
    s.swap("usual");
    await press("#refresh-now");
    await routeView((x) => !x.stale && !x.busy);
  }
});

routeTest("one hand reads every card: by pointer, by keyboard, at Now exactly as the card says it, and gone again", async (s) => {
  await shared.goto(s.url);
  await routeView(first24);
  await mouseOn(".pool:nth-child(2) .plot", false, 0.7);
  const m = await routeView((x) => x.at !== null);
  expect(m.at).toMatch(/^Fri 1 Jan, \d\d:\d\d$/); // after Thursday 05:00, so north serves again
  expect(m.cards.map((c) => c.val)).toEqual([expect.stringMatching(/^\d+%\nserves$/), expect.stringMatching(/^100%\nwaits$/)]);
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  expect((await routeView((x) => x.at === null)).cards.map((c) => c.val)).toEqual([null, null]);
  await shared.evaluate(`document.querySelector(".pool .accts").focus(); true`);
  await keyPress(shared, "Tab", 9);
  expect(await shared.evaluate(`document.activeElement.textContent + document.activeElement.closest(".pop").className`)).toBe("Show emailpop at-once on"); // the open panel comes first
  await keyPress(shared, "Tab", 9);
  const now = await routeView((x) => x.focus === "plot" && x.at !== null);
  expect([now.at, ...now.cards.map((c) => c.val)]).toEqual(["Sat 26 Dec, 17:37", "24%\nServing now, its week ends first", "96%\nNext, about Sun 16:00"]);
  for (const [key, code, at, north, south] of [["PageDown", 34, "Sun 27 Dec, 16:00", "0%\nempty", "96%\nserves"], ["ArrowRight", 39, null, "0%\nempty", null], ["Home", 36, "Sat 26 Dec, 17:37", "24%\nServing now, its week ends first", null], ["End", 35, "Tue 5 Jan, 17:37", null, null], ["Home", 36, "Sat 26 Dec, 17:37", null, null], ["ArrowLeft", 37, "Sat 26 Dec, 16:37", expect.stringMatching(/^\d+%\nserved$/), "96%\nwaited"]] as const) {
    await keyPress(shared, key, code);
    const x = await routeView((v) => at === null ? v.at !== "Sun 27 Dec, 16:00" : v.at === at);
    if (north) expect([key, x.cards[0]!.val]).toEqual([key, north as string]);
    if (south) expect([key, x.cards[1]!.val]).toEqual([key, south]);
  }
  await keyPress(shared, "Escape", 27);
  expect((await routeView((x) => x.at === null)).cards[0]!.said).toStartWith("24% left, Serving now its week ends first");
});

routeTest("48h, 7d and 30d: what went through each account, by model, on one scale; a saved link opens the same span", async (s) => {
  await shared.goto(s.url);
  await routeView(first24);
  const asked = s.state.asked;
  for (const [span, words] of [["48h", "tokens"], ["7d", "14 rate limits"], ["30d", "Order off"]] as const) {
    await press(`#span [data-value="${span}"]`);
    const m = await routeView((x) => x.span === span && x.cards[0]!.bars > 0);
    expect([span, m.search, m.cards.map((c) => c.left)]).toEqual([span, "?span=" + span, ["24% left", "96% left"]]);
    expect(m.cards[0]!.key).toContain(words);
    expect(m.days.at(-1) === "Now" || m.days.includes("Now")).toBe(true);
    // The numbers of a card's key are the sum of its bars, and both cards have the same top.
    const tops = JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll(".pool .plot text.y")].map((t) => t.textContent))`));
    expect(tops[0]).toBe(tops[2]);
  }
  expect(s.state.asked).toBe(asked); // every span was in the one answer
  await mouseOn(".pool .plot", false, 0.99);
  const hand = await routeView((x) => x.at !== null);
  expect([hand.at, hand.cards[0]!.val]).toEqual(["Sat 26 Dec so far", expect.stringMatching(/^\d+M tokens\nFable\n\d+M/)]);
  await shared.goto(s.url + "?span=7d");
  expect((await routeView((x) => x.cards[0]?.bars! > 0)).span).toBe("7d");
  await press(`#span [data-value="plan"]`);
  expect((await routeView((x) => x.span === "Plan")).search).toBe("");
});

routeTest("Turn off asks first; Cancel and Escape send nothing; the same request as ever; what the hub reads back is what is said", async (s) => {
  await shared.goto(s.url);
  await routeView(first24);
  const question = "Turn this order off? Every model will use both accounts at normal priority. The account whose week resets first will no longer go first. Cancel Turn off";
  for (const leave of [() => press("#stay"), () => keyPress(shared, "Escape", 27)]) {
    await shared.evaluate(`document.getElementById("power").focus(); true`);
    await press("#power");
    expect([(await routeView((m) => m.ask !== null)).ask, await shared.evaluate("document.activeElement.id")]).toEqual([question, "stay"]); // Enter alone changes nothing
    await leave();
    expect((await routeView((m) => m.ask === null)).focus).toBe("power");
  }
  expect([s.state.posted, s.patched]).toEqual([[], []]);
  const forced = s.state.forced;
  s.state.post = Promise.withResolvers<void>();
  await press("#power");
  await press("#go");
  const busy = await routeView((m) => m.order.state === "Changing");
  expect([busy.order.since, busy.order.busy, busy.ask]).toEqual(["waiting for the hub to read it back", true, null]);
  await press("#power"); // a second press asks nothing while the first is out
  expect((await routeRead()).ask).toBeNull();
  s.state.post.resolve();
  const off = await routeView((m) => m.order.state === "Off");
  expect(off.order).toMatchObject({ since: "since 17:37, every model may use either account", press: "Turn on", error: null });
  expect(s.state.posted).toEqual([{ path: "/api/fable-split", body: { mode: "off" }, token: expect.stringMatching(/.{20}/) }]);
  expect([s.patched.length > 0, s.state.forced > forced]).toEqual([true, true]);
  await press("#power");
  expect((await routeView((m) => m.ask !== null)).ask).toBe("Turn this order on? Everything will go to the account whose week resets first. When it runs out, the other takes over. Cancel Turn on");
  await press("#go");
  await routeView((m) => m.order.state === "On");
  expect(s.state.posted[1]!.body).toEqual({ mode: "partition" });
});

for (const refuse of [false, true]) routeTest("a pre-switch reply in another tab keeps the cards but never offers Turn off after " + (refuse ? "a failed switch" : "switching off"), async (s) => {
  await shared.goto(s.url);
  await routeView(first24);
  s.state.hold = true;
  await press("#refresh-now");
  await until(shared, '"{}"', () => s.state.held.length === 1);
  const held = s.state.held.shift()!;
  s.state.hold = false;
  await shared.evaluate(`window.originals = [...document.querySelectorAll(".pool[data-p]")];
    window.button = originals[0].querySelector(".accts"); button.focus();
    if (!originals[0].querySelector(".pop.on")) button.click(); true`);
  const intact = `originals.every((c,i) => c === document.querySelectorAll(".pool[data-p]")[i]) &&
    document.activeElement === button && !!originals[0].querySelector(".pop.on")`;
  expect(await shared.evaluate(intact)).toBe(true);
  expect((await routeRead()).busy).toBe(true);
  const other = "window.other.document.getElementById";
  await shared.send("Runtime.evaluate", { expression: "window.other = window.open(location.href); true", userGesture: true });
  try {
    const state = `JSON.stringify(${other}("state")?.textContent ?? "")`;
    expect(await until(shared, state, value => value === "On")).toBe("On");
    setSystemTime(ROUTE_NOW + 5_000);
    s.state.refuse = s.state.thenDeaf = refuse;
    if (refuse) await shared.evaluate(`window.other.Date.now = () => ${ROUTE_NOW + 605_000}; true`);
    await shared.evaluate(`${other}("power").click(); ${other}("go").click(); true`);
    const result = refuse ? "Not confirmed" : "Off";
    expect(await until(shared, state, value => value === result)).toBe(result);
    expect(Number(await shared.evaluate('localStorage.getItem("tokenlayer.route.changed")'))).toBeGreaterThan(ROUTE_NOW);
    // It lands before this tab is looked at again: from then on the tab has a question of its own, which is kept back.
    s.state.hold = true;
    held.resolve();
    expect((await routeView(x => !x.busy || s.state.held.length > 0)).order).toMatchObject({ state: "Not confirmed", press: null });
  } finally { await shared.evaluate("window.other?.close(); true"); }
  await until(shared, "JSON.stringify(document.hidden)", hidden => !hidden);
  const m = await routeRead();
  expect([m.order.state === "On", m.order.press === "Turn off"]).toEqual([false, false]);
  expect(m.order).toMatchObject({ state: "Not confirmed", press: null });
  expect(m.cards.map(c => c.left)).toEqual(["24% left", "96% left"]);
  expect(m.cards.some(c => c.note.includes("Serving"))).toBe(false);
  expect(await shared.evaluate(intact)).toBe(true);
  s.letGo();
  await routeView(x => !x.busy);
  if (refuse) {
    s.state.deaf = false;
    setSystemTime(ROUTE_NOW + 16_000);
    await press("#refresh-now");
  }
  expect((await routeView(x => !x.busy && x.order.state === (refuse ? "On" : "Off"))).order.press).toBe(refuse ? "Turn off" : "Turn on");
  expect(await shared.evaluate(intact)).toBe(true);
});

routeTest("a tab looked at again after a switch in another one says and offers nothing of before, until the hub was read again", async (s) => {
  await shared.goto(s.url);
  expect((await routeView(first24)).order).toMatchObject({ state: "On", press: "Turn off" });
  const other = "window.other.document.getElementById", state = `JSON.stringify(${other}("state")?.textContent ?? "")`;
  await shared.send("Runtime.evaluate", { expression: "window.other = window.open(location.href); true", userGesture: true });
  try {
    await until(shared, state, (v) => v === "On");
    setSystemTime(ROUTE_NOW + 5_000);
    await shared.evaluate(`${other}("power").click(); ${other}("go").click(); true`);
    await until(shared, state, (v) => v === "Off");
    await until(shared, `JSON.stringify(${other}("refresh-now").getAttribute("aria-busy"))`, (v) => v === "false");
    await shared.evaluate(`window.clock = ${ROUTE_NOW + 5_000}; true`);
    s.state.hold = true; // the answer to the look back is kept until it was seen what stands there without it
  } finally { await shared.evaluate("window.other?.close(); true"); }
  await until(shared, "JSON.stringify(document.hidden)", (hidden) => !hidden);
  const m = await routeRead();
  expect(m.order).toMatchObject({ state: "Not confirmed", since: "", press: null });
  expect(m.cards.map((c) => [c.left, c.note.includes("Serving"), c.on])).toEqual([["24% left", false, false], ["96% left", false, false]]);
  await until(shared, `"{}"`, () => s.state.held.length === 1); // and it was asked
  s.letGo();
  expect((await routeView((x) => x.order.state === "Off")).order.press).toBe("Turn on");
});

routeTest("a tab looked at again without a switch elsewhere keeps what it says, and asks nothing within 15 seconds", async (s) => {
  await shared.goto(s.url);
  const before = await routeView(first24), asked = s.state.asked;
  await shared.evaluate(`window.clock += 5000; document.dispatchEvent(new Event("visibilitychange")); true`);
  const m = await routeRead();
  expect([m.order, m.cards.map((c) => c.note), s.state.asked]).toEqual([before.order, before.cards.map((c) => c.note), asked]);
});

routeTest("a second tab after an Off the hub refused: no order is claimed and nothing is offered until the hub was read again", async (s) => {
  await shared.goto(s.url);
  await routeView(first24);
  setSystemTime(ROUTE_NOW + 5_000);
  s.hub.stuck = s.state.thenDeaf = true; // the hub takes the change, reads back the old order, and is silent after that
  await press("#power");
  await press("#go");
  const mine = await routeView((x) => x.order.error !== null && !x.order.busy);
  expect([s.state.answered, mine.order]).toMatchObject([[503], { state: "Not confirmed", press: null }]); // the real handler's own refusal
  await shared.goto(s.url); // nothing of this browser is drawn: only the server's answer
  const m = await routeView((x) => !x.busy && x.cards.length === 2);
  expect(m.order).toMatchObject({ state: "Not confirmed", since: "", press: null });
  expect(m.cards.map((c) => [c.left, c.note.includes("Serving"), c.words, c.soft])).toEqual(["24% left", "96% left"].map((left) => [left, false, [], ["No plan until the hub is read again"]]));
  s.state.deaf = s.hub.stuck = false;
  setSystemTime(ROUTE_NOW + 16_000);
  await press("#refresh-now");
  // Read again, the hub still has the order it had, and Off is still asked for: that is said, with the button.
  const read = await routeView((x) => !x.busy && x.order.press !== null);
  expect(read.order).toMatchObject({ state: "Not confirmed", press: "Turn off", notice: expect.stringContaining("The hub says:") });
  expect(read.cards[0]!.note).toStartWith("Serving now");
});

const switches = (s: ReturnType<typeof serveRoute>) => s.state.posted.filter((p) => p.path === "/api/fable-split").length;
for (const refused of [false, true]) routeTest(`an open "Turn off" closes when another tab ${refused ? "was refused it" : "did it"}, and posts nothing after that`, async (s) => {
  await shared.goto(s.url);
  await routeView(first24);
  await press("#power");
  expect((await routeRead()).ask).toStartWith("Turn this order off?");
  const other = "window.other.document.getElementById", state = `JSON.stringify(${other}("state")?.textContent ?? "")`;
  await shared.send("Runtime.evaluate", { expression: "window.other = window.open(location.href); true", userGesture: true });
  try {
    await until(shared, state, (v) => v === "On");
    setSystemTime(ROUTE_NOW + 5_000);
    if (refused) s.hub.stuck = s.state.thenDeaf = true;
    await shared.evaluate(`${other}("power").click(); ${other}("go").click(); true`);
    await until(shared, state, (v) => v === (refused ? "Not confirmed" : "Off"));
    await until(shared, `JSON.stringify(${other}("refresh-now").getAttribute("aria-busy"))`, (v) => v === "false");
    await shared.evaluate(`window.clock = ${ROUTE_NOW + 5_000}; true`);
    s.state.hold = true;
  } finally { await shared.evaluate("window.other?.close(); true"); }
  await until(shared, "JSON.stringify(document.hidden)", (hidden) => !hidden);
  const m = await routeRead();
  await press("#go"); // a press that was already on its way
  await until(shared, `"{}"`, () => s.state.held.length > 0);
  await Bun.sleep(60); // time for a post that must not come
  expect([m.order.state, m.order.press, m.ask, switches(s), (await routeRead()).order.state]).toEqual(["Not confirmed", null, null, 1, "Not confirmed"]);
});

routeTest("two windows side by side: a \"Turn off\" confirmed after the other one switched posts nothing and reads the hub", async (s) => {
  await shared.goto(s.url);
  await routeView(first24);
  await press("#power");
  await shared.evaluate(`window.clock = ${ROUTE_NOW + 5_000}; localStorage.setItem("tokenlayer.route.changed", "${ROUTE_NOW + 5_000}"); true`); // as the other one leaves it
  s.state.hold = true;
  await press("#go");
  const m = await routeView((x) => x.ask === null && x.order.state !== "On");
  await until(shared, `"{}"`, () => s.state.held.length === 1);
  expect([m.order.state, m.order.press, switches(s)]).toEqual(["Not confirmed", null, 0]);
});

routeTest("an open confirmation whose offer still holds outlives the minute's answer, with the focus where it was", async (s) => {
  await shared.goto(s.url);
  await routeView(first24);
  await press("#power");
  await shared.evaluate(`document.getElementById("go").focus(); true`);
  const before = await routeRead(), asked = s.state.asked;
  setSystemTime(ROUTE_NOW + 30_000);
  await shared.evaluate(`window.clock += 30e3; window.minute(); true`);
  const m = await routeView((x) => s.state.asked > asked && !x.busy);
  expect([m.ask, m.focus]).toEqual([before.ask, "go"]);
  await press("#go");
  await routeView((x) => x.order.state === "Off");
  expect(switches(s)).toBe(1);
});

routeTest("a change that failed is said, and stays said, beside what the hub has", async (s) => {
  await shared.goto(s.url);
  await routeView(first24);
  setSystemTime(ROUTE_NOW + 1_000); // the read after the change is later than the one before it
  s.state.refuse = true;
  await press("#power");
  await press("#go");
  const m = await routeView((x) => x.order.error !== null && !x.order.busy);
  expect([m.order.state, m.order.error, m.order.press]).toEqual(["On", "Could not confirm the change. Check the order before trying again.", "Turn off"]);
  await press("#refresh-now");
  expect((await routeView((x) => !x.busy)).order.error).not.toBeNull();
  // The old state may still be on its way when the change is asked for: it is not shown as the state after it.
  s.state.refuse = false;
  s.state.hold = true;
  await press("#refresh-now");
  await until(shared, `"{}"`, () => s.state.held.length === 1);
  const old = s.state.held.splice(0)[0]!;
  s.state.hold = false;
  await press("#power");
  await press("#go");
  await routeView((x) => x.order.state === "Off");
  old.resolve();
  await Bun.sleep(60);
  expect((await routeRead()).order).toMatchObject({ state: "Off", error: null });
});

routeTest("a change that worked does not jump back: the hub's word holds until it was read after the change", async (s) => {
  const later = async (ms: number) => { setSystemTime(Date.now() + ms); await shared.evaluate(`window.clock = ${Date.now()}; true`); };
  await shared.goto(s.url);
  await routeView(first24);
  await later(5_000);
  s.state.hold = true;
  await press("#refresh-now");
  await until(shared, `"{}"`, () => s.state.held.length === 1);
  const old = s.state.held.splice(0)[0]!; // read before the change, and still on its way
  s.state.hold = false;
  await later(5_000);
  s.state.thenDeaf = true;
  await press("#power");
  await press("#go");
  const off = { state: "Off", since: "since 17:37, every model may use either account", press: "Turn on", error: null };
  const m = await routeView((x) => x.order.state === "Off" && x.stale); // Refresh is still busy: its own answer is the one held
  expect(m.order).toMatchObject(off);
  // The numbers stay, and nobody serves or is planned by an order of before.
  expect(m.cards.map((c) => [c.left, c.words])).toEqual([["24% left", []], ["96% left", []]]);
  expect(m.cards[0]!.soft).toEqual(["No plan until the hub is read again"]);
  old.resolve();
  await Bun.sleep(60);
  expect((await routeRead()).order).toMatchObject(off);
  // The next look that fails, and a page opened anew, still do not say the old order.
  await press("#refresh-now");
  expect((await routeView((x) => !x.busy)).order).toMatchObject(off);
  await shared.goto(s.url);
  expect((await routeView((x) => !x.busy && x.updated !== "Reading…")).order).toMatchObject({ state: "Changing", press: "Turn on" }); // the server's own answer
  await later(10_000);
  s.state.deaf = false;
  await press("#refresh-now");
  expect((await routeView((x) => !x.stale && !x.busy)).order).toMatchObject(off);
  // A change without an answer: nobody knows, and nothing is offered, until the hub is read.
  await later(5_000);
  s.state.refuse = true;
  await press("#power");
  await press("#go");
  expect((await routeView((x) => x.order.error !== null && !x.order.busy && !x.busy)).order).toMatchObject({ state: "Not confirmed", since: "", press: null });
  await later(10_000);
  s.state.deaf = false;
  await press("#refresh-now");
  expect((await routeView((x) => !x.stale && !x.busy)).order).toMatchObject({ state: "Off", press: "Turn on" });
});

routeTest("a change without the server's time holds on the server's clock, with this Mac's ten minutes ahead or behind", async (s) => {
  let at = ROUTE_NOW;
  for (const off of [10, -10]) {
    const later = async (ms: number) => { at += ms; setSystemTime(at); await shared.evaluate(`window.clock = ${at + off * 60_000}; true`); };
    s.state.deaf = s.state.thenDeaf = s.state.refuse = false;
    await shared.goto(s.url);
    await routeView(first24);
    // The server reads the hub once more, and that answer is still on its way when the change is made.
    await later(11_000);
    s.state.hold = true;
    await press("#refresh-now");
    await until(shared, `"{}"`, () => s.state.held.length === 1);
    s.state.hold = false;
    await later(5_000);
    s.state.refuse = s.state.thenDeaf = true;
    await press("#power");
    await press("#go");
    // The hub is silent now: the server's last look is from before the change, and later than what the page held.
    expect([off, (await routeView((x) => x.order.error !== null && !x.order.busy)).order]).toMatchObject([off, { state: "Not confirmed", press: null }]);
    s.letGo();
    await later(11_000);
    s.state.deaf = false;
    await routeView((x) => !x.busy);
    await press("#refresh-now");
    expect([off, (await routeView((x) => !x.busy)).order]).toMatchObject([off, { state: "On", press: "Turn off" }]);
  }
});

routeTest("an answer from before the last change is neither kept nor drawn, whichever tab it is from", async (s) => {
  const later = async (ms: number) => { setSystemTime(Date.now() + ms); await shared.evaluate(`window.clock = ${Date.now()}; true`); };
  const kept = `localStorage.getItem("tokenlayer.route.1")`;
  await shared.goto(s.url);
  await routeView((m) => first24(m) && m.kept.includes("north.example"));
  const old = await shared.evaluate(kept) as string;
  await later(11_000);
  await press("#power");
  await press("#go");
  await routeView((m) => m.order.state === "Off" && !m.order.busy);
  expect(JSON.parse(await shared.evaluate(kept)).order.off).toBe(true);
  // Another tab puts its answer of before the change back, and the page is opened anew with nothing else to draw.
  await shared.evaluate(`localStorage.setItem("tokenlayer.route.1", ${JSON.stringify(old)}); true`);
  s.state.hold = true;
  await shared.goto(s.url);
  const m = await routeRead();
  expect([m.cards, m.order.state]).toEqual([[], "Reading…"]);
  s.letGo();
  await routeView((x) => x.order.state === "Off" && !x.busy);
  // This page is the other tab now: the change was made elsewhere, after what it reads.
  await shared.evaluate(`localStorage.removeItem("tokenlayer.route.1"); localStorage.setItem("tokenlayer.route.changed", "${Date.now() + 15_000}"); true`);
  await later(11_000);
  await press("#refresh-now");
  await routeView((x) => !x.busy);
  expect(await shared.evaluate(kept)).toBeNull();
  await later(11_000);
  await press("#refresh-now");
  await routeView((x) => !x.busy && x.kept.includes("north.example"));
});

routeTest("the rows' bars start where the plot starts; Now takes the place of one day; the hub's note is a line, not a box", async (s) => {
  const measure = `JSON.stringify((() => { const box = (q) => document.querySelector(q)?.getBoundingClientRect(), note = getComputedStyle(document.getElementById("notice"));
    return { plot: document.getElementById("days").getBoundingClientRect().left, track: box("#list .track")?.left, wide: innerWidth, days: [...document.querySelectorAll("#days .d")].map((d) => ({ text: d.textContent.trim(), seen: getComputedStyle(d).visibility !== "hidden", left: d.getBoundingClientRect().left, right: d.getBoundingClientRect().right })),
      note: { shown: !document.getElementById("notice").hidden, back: note.backgroundColor, shadow: note.boxShadow, pad: note.padding } }; })())`;
  await shared.goto(s.url);
  await routeView((m) => first24(m) && m.rows.length === 5);
  const wide = await until(shared, measure, (m) => m.track > 0);
  expect(Math.abs(wide.track - wide.plot)).toBeLessThanOrEqual(1);
  await shared.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
  await shared.goto(s.url);
  await routeView(first24);
  const small = await until(shared, measure, (m) => m.wide === 390 && m.days.length > 10), seen = small.days.filter((d: any) => d.seen);
  seen.sort((a: any, b: any) => a.left - b.left);
  expect(seen.map((d: any) => d.text.replace(/\s/g, ""))).toEqual(["We23", "Th24", "Fr25", "Now", "Su27", "Mo28", "Tu29", "We30", "Th31", "Fr1", "Sa2", "Su3", "Mo4", "Tu5"]);
  seen.forEach((d: any, i: number) => i && expect([d.text, d.left >= seen[i - 1].right]).toEqual([d.text, true]));
  s.swap("affinity");
  await shared.goto(s.url);
  await routeView((m) => m.order.notice !== null);
  expect((await until(shared, measure, (m) => m.note.shown)).note).toEqual({ shown: true, back: "rgba(0, 0, 0, 0)", shadow: "none", pad: "0px" });
}, {});

/** What the page says in each state; checked in the test of all states and widths below, which opens every one of them. */
const ROUTE_STATES: Partial<Record<RouteScene, object>> = {
  still: { cards: [{ note: "Still used by threads from before", on: true }, { note: "First in line nothing served yet", on: false }] },
  both: { cards: [{ note: "Still used by threads from before", on: true }, { note: "Serving now its week ends first", on: true }] },
  idle: { cards: [{ note: "First in line nothing served in 15 min", on: false }, { note: "Next about Sun 16:00", on: false }] },
  loose: { cards: [{ note: "First in line", on: false }, { note: "Next about Sun 16:00", on: false }] },
  off: { order: { name: "Soonest reset goes first", state: "Off", since: "since 14:37, every model may use either account", press: "Turn on" } },
  split: { order: { name: "Fable split", state: "On", since: "since Thu 18:01, Fable goes to north.example" }, cards: [{ note: "Serving Fable now",soft: ["No plan while both serve"] }, { note: "Serving Opus, Sonnet now", on: true }] },
  paused: { cards: [{ note: "Paused until 20:37", on: false, words: ["Takes over 20:37", "Hands over Sun 19:00"] }, { note: "Serving now the other is paused" }] },
  empty: { cards: [{ left: "0% left", note: "Empty now back Sun 04:37" }, { left: "0% left", note: "Empty now back Tue 04:37", words: ["Takes over Wed 23:00", "Hands over Sun 3, 17:00"], soft: ["Back Tue 04:37"] }], shut: "No Claude until Sun 04:37" },
  emptyFive: { cards: [{ left: "0% left", note: "Empty now back Mon 00:55" }, { left: "96% left", note: "Paused until 20:07 5-hour limit" }], shut: "No Claude until 20:07" },
  unread: { cards: [{ left: "24% left", soft: ["No plan: one account has no reading"] }, { left: "No reading", now: null, fable: "" }] },
  soon: { shut: "No Claude until 18:14" },
  ending: { shut: "No Claude until 17:57" },
  later: { shut: null, cards: [{ left: "6% left", note: "Serving now the other is empty", words: ["Empty 22:00", "Back Wed 02:00"] }, { left: "0% left", words: ["No Claude until Mon 15:37", "Takes over Mon 15:37", "Hands over Thu 19:00"] }] },
  one: { cards: [{ note: "Serving now", words: [], soft: ["No plan: the order is not confirmed"] }], order: { state: "Not confirmed", notice: "The hub says: readback unavailable or inventory changed" } },
  three: { order: { state: "Not confirmed" }, cards: [{ name: "north.example", note: "Serving now", words: [], soft: ["No plan: the order is not confirmed"] }, { name: "south.example", note: "Waiting", words: [] }, { name: "west.example", note: "Waiting", words: [] }] },
  signedOut: { cards: [{}, { note: "Signed out on the hub", now: null, words: [], fable: "" }] },
  affinity: { order: { state: "On", notice: "Sessions that are already open may stay on their old account for now." } },
  pending: { order: { state: "Not confirmed", notice: "The hub says: readback unavailable or inventory changed" }, cards: [{ soft: ["No plan: the order is not confirmed"] }, {}] },
  quiet: { rows: [], cards: [{ left: "24% left" }, { left: "96% left" }] },
  silent: { cards: [], updated: "No reading", order: { state: "No reading", press: null } },
};

routeTest("who uses it: threads and projects, the readout of a row, and the focus when the list is drawn anew", async (s) => {
  await shared.goto(s.url);
  await routeView((m) => m.rows.length === 5);
  await press("#more");
  expect((await routeView((m) => m.rows.length === 7)).rows.at(-1)).toMatch(/400K$/);
  await press('#win [data-value="24h"]');
  expect((await routeView((m) => m.rows[0]!.endsWith("105M"))).rows.length).toBe(5);
  await press('#kind [data-value="projects"]');
  expect((await routeView((m) => m.rows[0] === "harbour 210M")).rows).toEqual(["harbour 210M", "lighthouse 122M", "ferry 64M", "quay 31M", "Other folders 9M"]);
  // A row's colours stand in the order of the names above it.
  expect(await shared.evaluate(`(() => { const names = [...document.querySelectorAll("#names .sw")].map((e) => e.className.replace("sw ", ""));
    return names.length > 3 && [...document.querySelectorAll("#list .track")].every((t) => { const at = [...t.children].map((i) => names.indexOf(i.className)); return at.length > 0 && at.every((n, i) => n >= 0 && (!i || n > at[i - 1])); }); })()`)).toBe(true);
  await mouseOn('#list [data-i="1"]', false);
  expect((await routeView((m) => m.row !== null)).row).toMatch(/^122M tokens Fable 49M Haiku 6\.1M Sonnet 24M Opus 43M 1,220 requests, 40% Fable$/);
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  await routeView((m) => m.row === null);
  // The projects of 30 days are asked for by their button alone; what comes after another press changes nothing.
  expect(s.state.long).toBe(0);
  const listed = `JSON.stringify({ list: document.getElementById("list").innerText.trim(), uses: new URLSearchParams(location.search).get("uses") })`;
  s.state.hold = true;
  await press('#win [data-value="30d"]');
  await until(shared, listed, (x) => x.list === "Reading…" && x.uses === "30d" && s.state.held.length === 1);
  await press('#win [data-value="lastweek"]');
  s.letGo();
  await Bun.sleep(60);
  expect([(await routeRead()).rows[0], s.state.long > 0]).toEqual(["harbour 210M", true]);
  await press('#win [data-value="30d"]');
  expect((await routeView((m) => m.rows[0] === "harbour 840M")).rows.length).toBe(5);
  // After Monday 00:00 the list of before is not this week's any more.
  await press('#win [data-value="week"]');
  await routeView((m) => m.rows[0] === "harbour 210M" && !m.busy);
  s.state.hold = true;
  await shared.evaluate(`window.clock += 31 * 3600e3; window.minute(); true`);
  await until(shared, listed, (x) => x.list === "Reading…");
  await shared.evaluate(`window.clock -= 31 * 3600e3; true`);
  s.letGo();
  await press("#refresh-now");
  await routeView((m) => m.rows[0] === "harbour 210M" && !m.busy);
  // The old address of the live hub leads to the same list.
  await shared.goto("about:blank");
  await shared.send("Page.navigate", { url: s.url.replace("/routing", "/spend?source=hub&span=30d") });
  await until(shared, `JSON.stringify({ at: location.pathname + location.search + location.hash })`, (x) => x.at === "/routing?uses=30d#who");
  await routeView((m) => m.rows[0] === "harbour 840M");
  await press('#kind [data-value="threads"]');
  await press('#win [data-value="3h"]');
  await routeView((m) => m.rows[0]!.endsWith("21M"));
  await shared.evaluate(`document.querySelector('#list [data-i="2"] .copy').focus(); true`);
  s.swap("quiet");
  await press("#refresh-now");
  expect((await routeView((m) => m.rows.length === 0)).focus).toBe("list");
  expect(await shared.evaluate(`document.getElementById("list").innerText`)).toBe("No Claude request in the last 3 hours");
});

routeTest("a thread's id is copied, or shown to copy by hand", async (s) => {
  await shared.goto(s.url);
  await routeView((m) => m.rows.length === 5);
  const clipboard = (body: string) => `Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (x) => { ${body} } } }); document.querySelector("#list .copy").click(); true`;
  await shared.evaluate(clipboard("window.copied = x; return Promise.resolve();"));
  await until(shared, `JSON.stringify([window.copied, document.getElementById("copied").textContent])`, (m) => m[1] === "Copied");
  expect(await shared.evaluate("window.copied")).toBe("thread:fixture-1111");
  await shared.evaluate(clipboard("return Promise.reject(Error('no'));"));
  expect(await until(shared, `JSON.stringify([document.querySelector(".by-hand")?.textContent, getSelection().toString()])`, (m) => !!m[0])).toEqual(["thread:fixture-1111", "thread:fixture-1111"]);
});

routeTest("changes: one line, opened to the log with its kinds, steps and ids", async (s) => {
  await shared.goto(s.url);
  expect((await routeView(first24)).log).toBe("Changes Sat 11:37 north.example: saved resets set to 2");
  await press("#log-open");
  const open = await routeView((m) => m.log.includes("Newest first"));
  expect([open.focus, open.log.includes("south.example goes first Not confirmed")]).toEqual(["log-shut", true]);
  await press('#log [data-kind="Reset"]');
  const resets = await routeView((m) => !m.log.includes("goes first"));
  expect(resets.log).toContain("south.example: reset recorded, 1 left");
  await press('#log [data-kind="Order"]');
  await press("#log .change[data-e]");
  const steps = await routeView((m) => m.log.includes("op-late"));
  expect(steps.log).toContain("No matching answer. The hub may still have the old order.");
  expect(steps.log).not.toContain("@");
  // The steps lie under each other, readable: no line is squeezed to one letter's width.
  expect(JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll(".did li")].every((l, i, all) => l.lastElementChild.getBoundingClientRect().width > 200 && (!i || l.getBoundingClientRect().top >= all[i - 1].getBoundingClientRect().bottom)))`))).toBe(true);
  await press("#log-shut");
  expect((await routeView((m) => !m.log.includes("Newest first"))).focus).toBe("log-open");
});

routeTest("an account's address comes only after Show email, and goes with its panel", async (s) => {
  await shared.goto(s.url);
  await routeView(first24);
  const holds = `(document.documentElement.outerHTML + Object.values(localStorage).join()).includes("@")`;
  await mouseOn(".pool .accts");
  const open = await routeView((m) => m.cards[0]!.panel !== null);
  expect(open.cards[0]!.panel).toBe("New work Every model Week ends Mon 00:55 Saved resets 2 Last read 17:36 Show email");
  expect([await shared.evaluate(holds), s.state.posted]).toEqual([false, []]);
  await press(".pool .mail button");
  expect((await routeView((m) => m.cards[0]!.panel!.includes("@"))).cards[0]!.panel).toContain("one@north.example Hide");
  expect([s.state.posted.map((p) => p.path), await shared.evaluate(`Object.values(localStorage).join().includes("@")`)]).toEqual([["/api/identity"], false]);
  await keyPress(shared, "Escape", 27);
  await shared.evaluate(`document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); true`);
  await until(shared, `JSON.stringify(${holds})`, (x) => x === false);
});

routeTest("a hidden page asks nothing; looked at again it asks at once", async (s) => {
  await shared.goto(s.url);
  await routeView(first24);
  const asked = s.state.asked;
  await lookAway(true);
  await shared.evaluate(`window.clock += 5 * 60e3; window.minute(); true`);
  await Bun.sleep(40);
  expect(s.state.asked).toBe(asked);
  await lookAway(false);
  await until(shared, `"{}"`, () => s.state.asked > asked);
});

// Any two words on the page that touch, and any that leave their card or the window.
const ROUTE_TOUCH = `() => {
  const seen = (e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none" && e.checkVisibility() ? r : null; };
  const all = [...document.querySelectorAll(".top h1, .top .updated, .top .btn, #shut, #span, #days .d:not(.under), #at, .pool h2, .left b, .left span, .note b, .note span, .fable > span, .key li, .plot text, .plot .val, #order-h, #state, #since, #power, #who-h, #kind, #win, .names li, #list .name, #list .n, #list .copy, #log .change time, #log .change .what > span, #log .change em, .did li > *")]
    .filter((e) => e.textContent.trim() || e.matches("button")).map((e) => [e, seen(e)]).filter(([, r]) => r);
  const name = (e) => (e.id || e.className.baseVal || e.className || e.tagName) + ":" + e.textContent.trim().slice(0, 24), out = [], hand = (e) => e.matches(".val"), under = (e) => e.matches(".plot text, .key li");
  for (const e of document.querySelectorAll(".plot .val")) { const r = e.getBoundingClientRect(), c = e.closest(".pool").getBoundingClientRect(); if (r.top < c.top || r.bottom > c.bottom || r.left < c.left || r.right > c.right) out.push("the readout leaves its card"); }
  all.forEach(([a, p], i) => {
    if (p.left < -0.5 || p.right > innerWidth + 0.5) out.push(name(a) + " leaves the window");
    // The hand's readout may lie over the words of its own card's chart, over nothing else.
    for (const [b, q] of all.slice(i + 1)) if (p.left < q.right - 0.5 && q.left < p.right - 0.5 && p.top < q.bottom - 2.5 && q.top < p.bottom - 2.5 && !(hand(a) && under(b) || hand(b) && under(a)) && getComputedStyle(a).position !== "sticky") out.push(name(a) + " on " + name(b));
  });
  if (document.documentElement.scrollWidth > innerWidth) out.push("sideways");
  return out;
}`;
// The plan, the hand at three places on it, each other span, and the hand there: all at one width, in one call.
const ROUTE_SWEEP = `(() => {
  const touch = ${ROUTE_TOUCH}, out = [], act = (what, run) => { run(); scrollTo(0, 0); for (const t of touch()) out.push(what + ": " + t); };
  const key = (k) => () => document.querySelector(".pool .plot")?.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })), span = (s) => () => document.querySelector('#span [data-value="' + s + '"]').click();
  act("plan", () => {});
  for (const k of ["Home", "PageDown", "End"]) act("hand " + k, key(k));
  for (const s of ["48h", "7d", "30d"]) { act(s, span(s)); act(s + " hand", key("PageUp")); } // a day (or a week) before now
  span("plan")();
  return JSON.stringify(out);
})()`;
routeTest("every state in words; no words touch and nothing moves sideways, from 360 to 1920 px, in every state and span", async (s) => {
  const wrong: string[] = [];
  for (const scene of Object.keys(ROUTE_SCENES) as RouteScene[]) {
    s.swap(scene);
    await shared.evaluate("localStorage.clear(); true").catch(() => {}); // about:blank has no store
    await shared.goto(s.url);
    const said = await routeView((m) => !m.busy && m.updated !== "Reading…");
    expect({ scene, ...said }).toMatchObject({ scene, shut: null, ...ROUTE_STATES[scene] });
    expect(JSON.stringify(said.cards)).not.toMatch(/NaN|undefined|null%/);
    await shared.evaluate(`document.getElementById("log-open").disabled || (document.getElementById("log-open").click(), document.querySelector("#log .change[data-e]")?.click()); true`);
    for (const width of [360, 375, 390, 412, 430, 560, 600, 768, 900, 1024, 1100, 1280, 1440, 1920]) {
      await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await shared.send("Runtime.evaluate", { expression: "new Promise(r => requestAnimationFrame(() => setTimeout(r)))", awaitPromise: true }); // a whole frame: the page draws anew in it
      for (const t of JSON.parse(await shared.evaluate(ROUTE_SWEEP))) wrong.push(`${scene} ${width} ${t}`);
    }
    await shared.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  }
  expect(wrong).toEqual([]);
}, { ms: 180_000 });

for (const width of [1440, 390]) routeTest(`a gap that starts later is said small at its place on the chart, once, and not over the cards, ${width} px`, async (s) => {
  await shared.goto(s.url);
  await routeView((m) => m.cards[0]?.left === "6% left");
  await twoFrames();
  for (const font of ["", WIDER]) {
    if (font) await inFont(font);
    expect(JSON.parse(await shared.evaluate(`JSON.stringify((() => { const card = document.querySelectorAll(".pool")[1], box = (e) => e.getBoundingClientRect(), t = [...document.querySelectorAll(".plot text")].filter((e) => /No Claude/.test(e.textContent)), r = t[0] && box(t[0]), gap = box(card.querySelector(".idle"));
      return { strip: document.getElementById("shut").hidden, said: t.map((e) => e.textContent), own: !!r && card.contains(t[0]), below: !!r && r.top > box(card.querySelector(".edge")).top, near: !!r && r.left < gap.right && r.right > gap.left, small: !!r && getComputedStyle(t[0]).fontSize === "13px", touch: (${ROUTE_TOUCH})().filter((w) => /No Claude/.test(w)) }; })())`)))
      .toEqual({ strip: true, said: ["No Claude until Mon 15:37"], own: true, below: true, near: true, small: true, touch: [] });
  }
}, { scene: "later", width });

routeTest("the strip stands to the end of an outage, however short its rest is, and goes when the account is back", async (s) => {
  await shared.goto(s.url);
  expect((await routeView((m) => m.updated === "Updated 17:37")).shut).toBe("No Claude until 18:14");
  for (const [scene, left, shut] of [["empty", "0% left", "No Claude until Sun 04:37"], ["ending", "0% left", "No Claude until 17:57"], ["usual", "24% left", null]] as const) {
    s.swap(scene);
    await press("#refresh-now");
    expect([scene, (await routeView((m) => !m.busy && m.cards[0]?.left === left)).shut]).toEqual([scene, shut]);
  }
}, { scene: "soon" });

for (const width of [1440, 390]) routeTest(`with both accounts empty the first thing on the page says until when, large and once, at ${width} px`, async (s) => {
  await shared.goto(s.url);
  await routeView((m) => m.cards[1]?.note.startsWith("Empty now") === true);
  const m = JSON.parse(await shared.evaluate(`JSON.stringify((() => { const all = [...document.querySelectorAll("#route-view *")].filter((e) => !e.children.length && /^No Claude until/.test(e.textContent) && e.checkVisibility()), r = all[0].getBoundingClientRect(), s = getComputedStyle(all[0]);
    return { said: all.map((e) => e.textContent), size: parseFloat(s.fontSize), ink: s.color === getComputedStyle(document.querySelector("h1")).color, above: r.bottom <= Math.min(...["#span", "#days", ".pool"].map((q) => document.querySelector(q).getBoundingClientRect().top)), oneLine: r.height < 70, idle: document.querySelectorAll(".idle").length }; })())`));
  expect(m).toEqual({ said: ["No Claude until Sun 04:37"], size: width === 390 ? expect.any(Number) : 28, ink: true, above: true, oneLine: true, idle: 2 });
  // The widest time it can ever say, in the page's font and in a wider one, at this width and on the narrowest phone.
  const longest = JSON.parse(await shared.evaluate(`JSON.stringify((() => { const now = Date.now(), pen = document.createElement("canvas").getContext("2d"), wide = (s) => pen.measureText(s).width; pen.font = "600 28px Verdana, sans-serif";
    let best = ""; for (let day = 0; day < 40; day++) for (let h = 0; h <= 240; h += 3) { const at = now + day * 864e5, words = "No Claude until " + TLRoute.clock(at + h * 36e5, at); if (wide(words) > wide(best)) best = words; } return best; })())`));
  expect(longest).toMatch(/^No Claude until \w{3} \d\d, \d\d:\d\d$/);
  for (const font of ["", "Verdana, 'DejaVu Sans', sans-serif"]) for (const wide of [width, 360]) {
    // Whatever the page writes there becomes the longest words; then its own fitting runs.
    await shared.evaluate(`{ const e = document.getElementById("shut"), own = Object.getOwnPropertyDescriptor(Node.prototype, "textContent"); e.style.fontFamily = ${JSON.stringify(font)};
      Object.defineProperty(e, "textContent", { configurable: true, get() { return ""; }, set() { own.set.call(this, ${JSON.stringify(longest)}); } }); } true`);
    for (const w of [wide + 1, wide]) { // the window turns: the page draws anew
      await shared.send("Emulation.setDeviceMetricsOverride", { width: w, height: 900, deviceScaleFactor: 1, mobile: w < 600 });
      await twoFrames();
      await twoFrames();
    }
    const got = JSON.parse(await shared.evaluate(`JSON.stringify((() => { const e = document.getElementById("shut"), size = (x) => parseFloat(getComputedStyle(x).fontSize), g = document.createRange(), r = e.getBoundingClientRect(); g.selectNodeContents(e);
      return { text: e.innerText, inside: g.getBoundingClientRect().right <= r.right - parseFloat(getComputedStyle(e).paddingRight) + 0.5, oneLine: r.height < 70 && g.getClientRects().length === 1, larger: size(e) > size(document.querySelector(".pool h2")) }; })())`));
    expect({ font, wide, ...got }).toEqual({ font, wide, text: longest, inside: true, oneLine: true, larger: true });
  }
  await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
  await shared.evaluate(`delete document.getElementById("shut").textContent; window.minute(); true`); // its own words again
  await press('#span [data-value="7d"]');
  expect((await routeRead()).shut).toBe("No Claude until Sun 04:37"); // a fact of now, whatever days are shown
  // Read too long ago, it is no longer said as now.
  await shared.evaluate("window.clock += 3 * 3600e3; window.minute(); true");
  expect((await routeRead()).shut).toBeNull();
}, { scene: "empty", width });

routeTest("with a finger every control is large enough, a tap opens the hand, and a scroll closes it", async (s) => {
  await shared.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  try {
    await shared.goto(s.url);
    await routeView(first24);
    await press("#log-open");
    const small = JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll("#route-view button")].filter((b) => b.checkVisibility()).filter((b) => b.offsetHeight < 44).map((b) => (b.id || b.className || b.textContent) + " " + b.offsetHeight))`));
    expect(small).toEqual([]);
    const p = JSON.parse(await shared.evaluate(`(() => { scrollTo(0, 0); const r = document.querySelector(".pool .plot").getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width * 0.8, y: r.top + 60 }); })()`));
    await shared.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [p] });
    await shared.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    expect((await routeView((m) => m.at !== null)).cards[0]!.val).toMatch(/^\d+%\n(serves|waits)$/);
    await shared.evaluate(`document.querySelector("h1").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); true`);
    await routeView((m) => m.at === null);
    await shared.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [p] });
    await shared.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await routeView((m) => m.at !== null);
    const before = await shared.evaluate("scrollY");
    await shared.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [p] });
    await shared.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: p.x, y: p.y - 80 }] });
    await shared.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    expect(await until(shared, "scrollY", (y) => y > before)).toBeGreaterThan(before);
    expect((await routeRead()).at).toBeNull();
  } finally { await shared.send("Emulation.setTouchEmulationEnabled", { enabled: false }); }
}, { width: 390 });

routeTest("by keyboard nothing moves, by pointer the new span fades in, with reduced motion it does not", async (s) => {
  await shared.goto(s.url);
  await routeView(first24);
  const moving = `document.getAnimations().filter((a) => !a.transitionProperty && a.animationName !== "wait" && a.playState === "running").length`;
  const to = (span: string, detail: number) => shared.evaluate(`document.querySelector('#span [data-value="${span}"]').dispatchEvent(new MouseEvent("click", { bubbles: true, detail: ${detail} })); ${moving}`);
  expect([await to("7d", 0), await to("48h", 1)]).toEqual([0, 2]);
  await until(shared, moving, (n) => n === 0);
  await shared.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  try { expect(await to("plan", 1)).toBe(0); } finally { await shared.send("Emulation.setEmulatedMedia", { features: [] }); }
});

for (const width of [1440, 1180, 390]) limitsTest(`beside Now no day name stands nearer than 8 px, at any hour, in our font and a wide one, ${width} px`, async (s) => {
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left === "0% left of 200%");
  const near: string[] = [], days = new Set<string>();
  for (const font of ["", WIDER]) {
    if (font) await inFont(font);
    for (let hour = 0; hour < 24; hour++) {
      await pageClock(36e5); await pageMinute();
      const pitch = await shared.evaluate(`document.getElementById("days").clientWidth / 14`) as number;
      const names = JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll("#days .d")].map((d) => { const r = d.getBoundingClientRect(); return [d.textContent, r.left, r.right]; }).sort((a, b) => a[1] - b[1]))`)) as [string, number, number][];
      // From Now to the third name after it: what a name that moved aside can come near to.
      const at = names.findIndex(([name]) => name === "Now");
      for (let i = Math.max(1, at); i < at + 4; i++) {
        const [, left, right] = names[i - 1]!, [, next, end] = names[i]!, gap = next - right;
        // Two days that both stand in the middle of their own day are the ruler's rhythm: on a phone that is a little under 8 px in a wide font.
        const plain = names[i - 1]![0] !== "Now" && names[i]![0] !== "Now" && Math.abs((next + end - left - right) / 2 - pitch) < 0.6;
        if (gap < (plain ? 2 : 8) - 0.05) near.push(`${font && "wide "}+${hour + 1} h: ${names[i - 1]![0]} | ${names[i]![0]}, ${gap.toFixed(1)} px`);
      }
      days.add(names.length + "");
    }
  }
  expect(near).toEqual([]);
  expect(Math.min(...[...days].map(Number))).toBeGreaterThan(9); // a name or two goes, not the ruler
}, { scene: "empty", width });

// ---------- the free API credits under the cards (credits.js) ----------
const creditDay = 24 * 3_600_000, creditAt = (days: number) => new Date(LIMITS_NOW + days * creditDay).toISOString();
const apiCredit = (o: object = {}) => ({ id: "a", service: "OpenAI", account: "harbor.example", usd: 200, left: 153.4, loose: false, expires: creditAt(20), since: creditAt(-9), before: 0, spent: [{ purpose: "skill tests", usd: 46.6 }], ...o });
type CreditsView = { rows: { text: string; level: number; amber: string[]; open: string | null }[]; age: string; focus: string | null; wide: number } | null;
const CREDITS = `(() => { const part = document.getElementById("credits"), flat = (e) => { const c = e.cloneNode(true); c.querySelectorAll(".sr-only").forEach((x) => x.remove()); return c.textContent.replace(/\\s+/g, " ").trim(); }; return JSON.stringify(!part ? null : {
  rows: [...part.querySelectorAll(".credit")].map((b) => ({ text: flat(b), level: Math.round(b.querySelector(".level i").getBoundingClientRect().width / b.querySelector(".level").getBoundingClientRect().width * 100),
    amber: [...b.querySelectorAll(".act")].map(flat), open: getComputedStyle(b.nextElementSibling).visibility === "visible" ? b.nextElementSibling.innerText.replace(/\\n+/g, " | ") : null })),
  age: flat(part.querySelector(".age")), focus: document.activeElement.closest("#credits li")?.dataset.id ?? null, wide: document.documentElement.scrollWidth - innerWidth }); })()`;
const creditsView = (ok: (v: NonNullable<CreditsView>) => boolean) => until(shared, CREDITS, (v) => !!v && ok(v)) as Promise<NonNullable<CreditsView>>;
const withCredits = (s: ReturnType<typeof serveLimits>, credits: object[], o: object = {}) => { s.state.reply = (body) => Response.json({ ...body, api: { at: new Date(Date.now()).toISOString(), old: false, credits, ...o } }); };
const creditPoint = async (i: number) => JSON.parse(await shared.evaluate(`(() => { const b = document.querySelectorAll(".credit")[${i}]; b.scrollIntoView({ block: "end" }); const r = b.getBoundingClientRect(); return JSON.stringify({ x: r.left + 60, y: r.top + 20 }); })()`));
const pressKey = async (key: string) => { for (const type of ["keyDown", "keyUp"]) await shared.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: key === "Tab" ? 9 : key === "Enter" ? 13 : 27, ...(key === "Enter" && type === "keyDown" && { text: "\r" }) }); };
const inIsrael = (days: number, o: Intl.DateTimeFormatOptions) => new Date(LIMITS_NOW + days * creditDay).toLocaleString("en-GB", { timeZone: "Asia/Jerusalem", ...o });
const creditDate = (days: number) => `${inIsrael(days, { weekday: "short" })} ${inIsrael(days, { day: "numeric" })} ${inIsrael(days, { month: "long" }).slice(0, 3)}`;

for (const width of [1440, 1180, 390]) limitsTest(`three API credits at ${width} px: soonest end first, left of how much and until when, and the cards as without them`, async (s) => {
  await shared.goto(s.url);
  const cards = await limitsView((m) => m.claude.left === "66% left of 200%");
  expect(await shared.evaluate(CREDITS)).toBe("null");
  withCredits(s, [apiCredit({ id: "late", left: 200, expires: creditAt(30), spent: [] }), apiCredit({ id: "soon", expires: creditAt(1.5) }), apiCredit({ id: "b", service: "Claude API", account: null, left: 0.4, expires: creditAt(3) })]);
  await shared.evaluate(minuteLater);
  const v = await creditsView((m) => m.rows.length === 3);
  expect(v.rows.map((r) => [r.text, r.level, r.amber])).toEqual([
    [`OpenAI harbor.example $153 left of $200 until ${creditDate(1.5)}, 05:00`, 77, [`until ${creditDate(1.5)}, 05:00`]],
    [`Claude API <$1 left of $200 until ${creditDate(3)}, 17:00`, 0, []],
    [`OpenAI harbor.example $200 left of $200 until ${creditDate(30)}`, 100, []]]);
  expect([v.age, v.wide <= 0]).toEqual(["", true]);
  const now = await limitsRead();
  for (const p of ["claude", "codex", "antigravity", "grok"] as const) expect(now[p].left).toBe(cards[p].left);
  // No word runs into the next one or is cut off.
  expect(JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll(".credit")].flatMap((b) => { const box = (q) => b.querySelector(q).getBoundingClientRect(), a = b.querySelector(".account"), n = box(".name"), l = box(".left"), e = box(".end");
    return [n.right <= l.left, a.scrollWidth <= a.clientWidth, e.right <= b.getBoundingClientRect().right, b.offsetHeight >= 44]; }).filter((ok) => !ok))`))).toEqual([]);
}, { width });

limitsTest("one API credit; an ended one goes by the page's own clock, and without any the part is not there", async (s) => {
  withCredits(s, [apiCredit({ expires: new Date(LIMITS_NOW + 90e3).toISOString() })]);
  await shared.goto(s.url);
  expect((await creditsView(() => true)).rows).toHaveLength(1);
  s.hold();
  await pageClock(89e3); await pageMinute();
  expect((await creditsView(() => true)).rows).toHaveLength(1);
  await pageClock(1e3); await pageMinute();
  expect(await shared.evaluate(CREDITS)).toBe("null");
});

limitsTest("the M4 has no credits any more: the part goes with the next answer, and the kept answer has none", async (s) => {
  withCredits(s, [apiCredit()]);
  await shared.goto(s.url);
  await creditsView(() => true);
  expect((await keptAnswer()).api.credits).toHaveLength(1);
  s.state.reply = null;
  await shared.evaluate(minuteLater);
  await until(shared, CREDITS, (v) => v === null);
  expect("api" in await keptAnswer()).toBe(false);
});

limitsTest("one date per row: the key's end when it comes before the credit's; the other one is in the readout", async (s) => {
  withCredits(s, [apiCredit({ id: "late key", ends: creditAt(25) }), apiCredit({ id: "key", ends: creditAt(7), expires: creditAt(21) }), apiCredit({ id: "soon", ends: creditAt(1.5), expires: creditAt(22) }),
    apiCredit({ id: "ended", ends: creditAt(-1), expires: creditAt(23) }), apiCredit({ id: "unknown", ends: null, expires: creditAt(24) }), apiCredit({ id: "no key", expires: creditAt(25) })]);
  await shared.goto(s.url);
  const { rows } = await creditsView((m) => m.rows.length === 6), head = "OpenAI harbor.example $153 left of $200 ";
  expect(rows.map((r) => [r.text, r.amber])).toEqual([
    [`${head}Key ended ${creditDate(-1)}`, [`Key ended ${creditDate(-1)}`]],
    [`${head}Key ends ${creditDate(1.5)}, 05:00`, [`Key ends ${creditDate(1.5)}, 05:00`]],
    [`${head}Key ends ${creditDate(7)}`, []],
    [`${head}until ${creditDate(20)}`, []],
    [`${head}until ${creditDate(24)}`, []],
    [`${head}until ${creditDate(25)}`, []]]);
  const readouts = JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll(".credits .pop p")].map((p) => p.textContent.split("\\n")[0]))`));
  expect(readouts).toEqual([`Credit ends ${creditDate(23)}`, `Credit ends ${creditDate(22)}`, `Credit ends ${creditDate(21)}`, `Key ends ${creditDate(25)}`, "Key end unknown", `Counted since ${creditDate(-9)}`]);
  // All dates have one weight, and only what an ended key leaves behind is dimmed to the third ink.
  const looks = JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll(".credit")].map((b) => { const css = (q) => getComputedStyle(b.querySelector(q)); return [css(".end").fontWeight, css(".left b").color === css(".account").color]; }))`));
  expect(looks).toEqual([["400", true], ["400", false], ["400", false], ["400", false], ["400", false], ["400", false]]);
});

limitsTest("from the M4's file to the row: a key that ends in 15 days sets the date and the place of a credit that ends in 30", async (s) => {
  const dir = mkdtempSync(join(tmpdir(), "credits-row-")), path = join(dir, "vendors-m4.json");
  try {
    const credit = (id: string, days: number) => ({ id, service: "OpenAI", account: "harbor.example", files: [id + ".env"], usd: 200, granted: creditAt(-9), expires: creditAt(days) });
    writeFileSync(path, JSON.stringify({ api: { observed_at: creditAt(0), first: null, spent: [], ends: [{ file: "late.env", expires: creditAt(15) }], credits: [credit("soon", 20), credit("late", 30)] } }));
    const api = (await creditsSource(path, join(dir, "spend"))(LIMITS_NOW))!;
    withCredits(s, api.credits);
    await shared.goto(s.url);
    const { rows } = await creditsView((m) => m.rows.length === 2), head = "OpenAI harbor.example $200 left of $200 ";
    expect(rows.map((r) => r.text)).toEqual([`${head}Key ends ${creditDate(15)}`, `${head}until ${creditDate(20)}`]);
  } finally { rmSync(dir, { recursive: true }); }
});

limitsTest("from the keys' list to the row: a credit of which no key works is dimmed, with amber words and a date only when it is known", async (s) => {
  const dir = mkdtempSync(join(tmpdir(), "credits-dead-")), path = join(dir, "vendors-m4.json");
  try {
    const ids = ["a", "b", "c", "d"], credit = (id: string, i: number) => ({ id, service: "OpenAI", account: "harbor.example", files: [id + ".env"], usd: 200, granted: creditAt(-9), expires: creditAt(20 + i) });
    const ends = keyEnds(JSON.stringify({ keys: [{ file: "a.env", expires: creditAt(-1), state: "expired" }, { file: "b.env", expires: "unknown", state: "not made yet" },
      { file: "c.env", expires: "unknown", state: "expired" }, { file: "d.env", expires: "unknown", state: "someone@example.com" }] }), new Set(ids.map((id) => id + ".env")));
    writeFileSync(path, JSON.stringify({ api: { observed_at: creditAt(0), first: null, spent: [], ends, credits: ids.map(credit) } }));
    withCredits(s, (await creditsSource(path, join(dir, "spend"))(LIMITS_NOW))!.credits);
    await shared.goto(s.url);
    const { rows } = await creditsView((m) => m.rows.length === 4), head = "OpenAI harbor.example $200 left of $200 ", said = ["Key ended " + creditDate(-1), "No key yet", "Key ended"];
    expect(rows.map((r) => [r.text, r.amber])).toEqual([...said.map((words) => [head + words, [words]]), [`${head}until ${creditDate(23)}`, []]]);
    const looks = JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll(".credit")].map((b) => { const css = (q) => getComputedStyle(b.querySelector(q)), dim = css(".account").color; return [css(".left b").color === dim, css(".level i").backgroundColor === dim, b.nextElementSibling.querySelector("p").textContent.split("\\n")[0]]; }))`));
    expect(looks).toEqual([...[20, 21, 22].map((days) => [true, true, "Credit ends " + creditDate(days)]), [false, false, "Key end unknown"]]);
    expect(await shared.evaluate(`document.documentElement.innerHTML.includes("someone@")`)).toBe(false);
  } finally { rmSync(dir, { recursive: true }); }
});

// CI's Linux Chrome has a wider font than ours: the rows must hold in both.
const wideFont = (font: string) => font && shared.evaluate(`{ const sheet = new CSSStyleSheet(); sheet.replaceSync('* { font-family: "DejaVu Sans", "Verdana", sans-serif !important; letter-spacing: .02em !important; }'); document.adoptedStyleSheets = [sheet]; } true`);
for (const font of ["", ", in a wide fallback font"]) for (const width of [1440, 1180, 390]) limitsTest(`the dollar figures stand in one column at ${width} px${font}, and an unmeasured request is a small sign before its figure`, async (s) => {
  withCredits(s, [apiCredit({ loose: true }), apiCredit({ id: "b", usd: 1_200, left: 1_153, expires: creditAt(21) }), apiCredit({ id: "c", usd: 50, left: 0.4, expires: creditAt(22) })]);
  await shared.goto(s.url);
  const { rows } = await creditsView((m) => m.rows.length === 3);
  expect(rows[0]!.text).toBe(`OpenAI harbor.example ≥ $153 left of $200 until ${creditDate(20)}`);
  await wideFont(font);
  const ends = JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll(".credit .left b")].map((b) => b.getBoundingClientRect().right))`)) as number[];
  expect(Math.max(...ends) - Math.min(...ends)).toBeLessThan(0.1);
  const { nodes } = await shared.send("Accessibility.getFullAXTree") as { nodes: { role?: { value: string }; name?: { value: string } }[] };
  const names = nodes.filter((n) => n.role?.value === "button" && n.name?.value.includes("harbor.example")).map((n) => n.name!.value.replace(/\s+/g, " "));
  expect(names[0]).toBe(`OpenAI harbor.example at least $153 left of $200 until ${creditDate(20)}`);
}, { width });

for (const font of ["", ", in a wide fallback font"]) for (const width of [1440, 1180, 390]) limitsTest(`at ${width} px${font} the vendor mark starts where the cards' days start, and the dates end where they end`, async (s) => {
  withCredits(s, [apiCredit({ ends: creditAt(3.5) }), apiCredit({ id: "b" })]);
  await shared.goto(s.url);
  await creditsView((m) => m.rows.length === 2);
  await wideFont(font);
  const [marks, dates, from, to] = JSON.parse(await shared.evaluate(`(() => { const days = document.querySelector(".limits .days").getBoundingClientRect(), all = (q, f) => [...document.querySelectorAll(q)].map(f);
    return JSON.stringify([all(".credit .lab-mark", (e) => e.getBoundingClientRect().left), all(".credit .end", (e) => { const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect().right; }), days.left, days.right]); })()`)) as [number[], number[], number, number];
  for (const x of marks) expect(Math.abs(x - from)).toBeLessThan(0.6);
  for (const x of dates) expect(Math.abs(x - to)).toBeLessThan(0.6);
}, { width });

limitsTest("every width, in both fonts: no words of a credit's row meet, run into the level or leave the row", async (s) => {
  withCredits(s, [apiCredit({ ends: creditAt(3.5) }), apiCredit({ id: "b", service: "Claude API", usd: 1_200, left: 1_153, loose: true })]);
  await shared.goto(s.url);
  await creditsView((m) => m.rows.length === 2);
  const bad: string[] = [];
  for (const font of ["", "wide"]) {
    await wideFont(font);
    for (const width of [390, 560, 680, 700, 740, 780, 900, 1100, 1101, 1180, 1280, 1340, 1360, 1380, 1400, 1440, 1720]) {
      await shared.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      const met = JSON.parse(await shared.evaluate(`JSON.stringify([...document.querySelectorAll(".credit")].flatMap((b) => {
        const text = (q) => { const r = document.createRange(); r.selectNodeContents(b.querySelector(q)); return r.getBoundingClientRect(); }, row = b.getBoundingClientRect();
        const boxes = { service: text(".service"), left: text(".left"), end: text(".end"), level: b.querySelector(".level").getBoundingClientRect() }, all = Object.entries(boxes);
        return [...all.filter(([, r]) => r.left < row.left + 11 || r.right > row.right - 11).map(([n]) => n + " leaves"),
          ...all.flatMap(([n, r], i) => all.slice(i + 1).filter(([, o]) => Math.min(r.right, o.right) - Math.max(r.left, o.left) > 0.5 && Math.min(r.bottom, o.bottom) - Math.max(r.top, o.top) > 0.5).map(([m]) => n + " meets " + m))]; }))`)) as string[];
      bad.push(...met.map((m) => `${width} ${font} ${m}`));
    }
  }
  expect(bad).toEqual([]);
});

const fiveCredits = () => [1.5, 5, 9, 14, 20].map((days, i) => apiCredit({ id: "r" + i, expires: creditAt(days), before: 12, loose: true, spent: ["skill tests", "reviews", "probe", "Other"].map((purpose) => ({ purpose, usd: 8 })) }));
// How many rows an open readout covers, whether a part of it is off the page, and where everything stands.
const COVERS = `(() => { const box = (e) => e.getBoundingClientRect(), p = document.querySelector(".credits .pop.on"), r = p && box(p);
  return JSON.stringify({ open: !!p, covered: !p ? 0 : [...document.querySelectorAll(".credit")].filter((b) => { const c = box(b); return Math.min(c.right, r.right) - Math.max(c.left, r.left) > 0 && Math.min(c.bottom, r.bottom) - Math.max(c.top, r.top) > 0; }).length,
    cut: !!p && (r.top + scrollY < 0 || r.bottom + scrollY > document.documentElement.scrollHeight || r.left < 0 || r.right > innerWidth), tall: document.documentElement.scrollHeight, tops: [...document.querySelectorAll(".pool, .credit")].map((e) => Math.round(box(e).top + scrollY)) }); })()`;
type Covers = { open: boolean; covered: number; cut: boolean; tall: number; tops: number[] };
const covers = (open: boolean) => until(shared, COVERS, (v) => v.open === open) as Promise<Covers>;

for (const width of [1440, 1180]) limitsTest(`at ${width} px no readout covers a credit's row, and the page keeps its height and its places`, async (s) => {
  withCredits(s, fiveCredits());
  await shared.goto(s.url);
  await creditsView((m) => m.rows.length === 5);
  const shut = await covers(false);
  for (const i of [0, 2, 4]) {
    await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...await creditPoint(i) });
    await creditsView((m) => m.rows[i]!.open !== null);
    expect(await covers(true)).toEqual({ ...shut, open: true });
    // The title is free or all covered, never cut through.
    await until(shared, `(() => { const t = document.getElementById("h-credits").getBoundingClientRect(), p = document.querySelector(".credits .pop.on").getBoundingClientRect(); return JSON.stringify(p.top >= t.bottom || (p.top <= t.top && p.bottom >= t.bottom)); })()`, (ok) => ok === true);
    await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
    await covers(false);
  }
}, { width });

limitsTest("on a phone the readout opens inside its row: a tap alone does it, and the row stays under the finger", async (s) => {
  withCredits(s, fiveCredits());
  await shared.goto(s.url);
  await creditsView((m) => m.rows.length === 5);
  let shut = await covers(false);
  const at = await creditPoint(1);
  // Neither the pointer nor the focus moves the page.
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
  await shared.evaluate(`document.querySelectorAll(".credit")[1].focus({ preventScroll: true }); true`);
  await Bun.sleep(250);
  expect(await covers(false)).toEqual(shut);
  await shared.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  try {
    shut = await covers(false); // some buttons of the cards are taller on a touch screen
    const tap = async (i: number) => { const p = await creditPoint(i); await shared.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [p] }); await shared.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); };
    await tap(1);
    await creditsView((m) => m.rows[1]!.open !== null);
    const one = await covers(true);
    expect([one.covered, one.cut, one.tops.slice(0, -3)]).toEqual([0, false, shut.tops.slice(0, -3)]);
    expect(one.tall).toBeGreaterThan(shut.tall);
    // Opening the next one closes nothing above it, which would pull the page from under the finger.
    await tap(3);
    const two = await creditsView((m) => m.rows[3]!.open !== null);
    expect(two.rows.map((r) => r.open !== null)).toEqual([false, true, false, true, false]);
    expect((await covers(true)).tops.slice(0, -1)).toEqual(one.tops.slice(0, -1));
    await tap(1); await tap(3);
    expect(await covers(false)).toEqual(shut);
  } finally { await shared.send("Emulation.setTouchEmulationEnabled", { enabled: false }); }
}, { width: 390 });

limitsTest("a mouse click keeps the readout that the pointer opened, a second one closes it, and the row gives under the press", async (s) => {
  withCredits(s, [apiCredit()]);
  await shared.goto(s.url);
  await creditsView((m) => m.rows.length === 1);
  const at = await creditPoint(0), mouse = (type: string) => shared.send("Input.dispatchMouseEvent", { type, ...at, ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) });
  const scale = (ok: (v: number) => boolean) => until(shared, `(() => { const t = getComputedStyle(document.querySelector(".credit")).transform; return JSON.stringify(t === "none" ? 1 : new DOMMatrix(t).a); })()`, ok);
  await mouse("mouseMoved");
  await creditsView((m) => m.rows[0]!.open !== null);
  await mouse("mousePressed"); await scale((v) => v === 0.99); await mouse("mouseReleased");
  await scale((v) => v === 1);
  expect((await creditsView(() => true)).rows[0]!.open).not.toBeNull();
  await mouse("mousePressed"); await mouse("mouseReleased");
  await creditsView((m) => m.rows[0]!.open === null);
  expect(await shared.evaluate(`getComputedStyle(document.querySelector(".credit")).cursor`)).toBe("pointer");
  await shared.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  try { await mouse("mousePressed"); await scale((v) => v === 1); await mouse("mouseReleased"); } finally { await shared.send("Emulation.setEmulatedMedia", { features: [] }); }
});

limitsTest("an old count keeps its numbers under the page's mark for old readings; the kept one is there before any answer", async (s) => {
  withCredits(s, [apiCredit()], { old: true, at: new Date(LIMITS_NOW - 3 * 3_600_000).toISOString() });
  await shared.goto(s.url);
  const old = await creditsView(() => true);
  expect([old.age, old.rows[0]!.text]).toEqual(["Read 14:00", `OpenAI harbor.example $153 left of $200 until ${creditDate(20)}`]);
  expect(await shared.evaluate(`document.querySelectorAll("#credits .age svg.late").length`)).toBe(1);
  s.hold();
  await shared.goto(s.url);
  expect((await creditsView(() => true)).age).toBe("Read 14:00");
});

limitsTest("a part that is not sound is left out and the cards stay", async (s) => {
  withCredits(s, [apiCredit({ left: "much" })]);
  await shared.goto(s.url);
  await limitsView((m) => m.claude.left === "66% left of 200%");
  await until(shared, `JSON.stringify(document.getElementById("updated").innerText)`, (t) => t === "Updated 17:00");
  expect(await shared.evaluate(CREDITS)).toBe("null");
});

limitsTest("the readout: by pointer, from row to row, by keyboard with Escape, and through a new answer", async (s) => {
  const two = [apiCredit({ before: 30, loose: true }), apiCredit({ id: "b", left: 200, spent: [], expires: creditAt(25) })];
  withCredits(s, two);
  await shared.goto(s.url);
  await creditsView((m) => m.rows.length === 2);
  const first = `skill tests | $47 | Before the count | $30 | Counted since ${creditDate(-9)} | At least $153 is left: some requests were not measured and count at their highest price`, second = `Nothing spent | Counted since ${creditDate(-9)}`;
  const open = (text: string | null, i: number) => creditsView((m) => m.rows.every((r, k) => r.open === (k === i ? text : null)));
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...await creditPoint(0) });
  await open(first, 0);
  // All of it is in sight.
  expect(JSON.parse(await shared.evaluate(`(() => { const p = document.querySelector(".credits .pop.on").getBoundingClientRect(); return JSON.stringify([p.top >= 0, p.bottom <= innerHeight]); })()`))).toEqual([true, true]);
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...await creditPoint(1) });
  await open(second, 1);
  expect(await shared.evaluate(`document.querySelector(".credits .pop.on").classList.contains("at-once")`)).toBe(true);
  await shared.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  await open(null, -1);
  await shared.evaluate(`document.querySelector('#grok .plot').focus(); true`);
  await pressKey("Tab");
  expect((await open(first, 0)).focus).toBe("a");
  withCredits(s, [apiCredit({ id: "new", expires: creditAt(2.5) }), { ...two[0], left: 150, spent: [{ purpose: "skill tests", usd: 50 }] }, two[1]!]);
  await shared.evaluate(minuteLater);
  const grown = await creditsView((m) => m.rows.length === 3);
  expect([grown.focus, grown.rows[1]!.open]).toEqual(["a", first.replace("$47", "$50").replace("$153", "$150")]);
  await pressKey("Escape");
  expect((await open(null, -1)).focus).toBe("a");
  await pressKey("Enter");
  await creditsView((m) => m.rows[1]!.open !== null);
  await pressKey("Tab");
  expect((await open(second, 2)).focus).toBe("b");
});

limitsTest("on a phone a tap opens the readout and another closes it", async (s) => {
  withCredits(s, [apiCredit(), apiCredit({ id: "b", expires: creditAt(25) })]);
  await shared.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  try {
    await shared.goto(s.url);
    await creditsView((m) => m.rows.length === 2);
    const tap = async (at: { x: number; y: number }) => { await shared.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] }); await shared.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); };
    await tap(await creditPoint(1));
    expect((await creditsView((m) => m.rows[1]!.open !== null)).wide <= 0).toBe(true);
    await tap(await creditPoint(1));
    await creditsView((m) => m.rows.every((r) => r.open === null));
  } finally { await shared.send("Emulation.setTouchEmulationEnabled", { enabled: false }); }
}, { width: 390 });
