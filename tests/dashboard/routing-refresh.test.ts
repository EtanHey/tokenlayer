// The Routing page stays current while someone looks and is quiet when nobody does: the page's own code in headless
// Chrome, with the page's clock, its tab visibility and every answer in the test's hands. Invented accounts and threads;
// every time is relative to now. Skips (and says so) without Chrome; set CHROME_BIN to point at one.
import { afterAll, beforeAll, beforeEach, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { page } from "./fixtures/old-routing-page"; // routing.js draws the page of before; today's: tools-render.test.ts, at the end
import { METRICS_TTL } from "../../src/dashboard/server";
import { test } from "./fixtures/wait";

const chrome = [process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  Bun.which("google-chrome"), Bun.which("google-chrome-stable"), Bun.which("chromium"), Bun.which("chromium-browser"),
].find((path): path is string => !!path && existsSync(path));
if (!chrome) console.log("[tokenlayer tests] SKIPPING Routing refresh tests: no Chrome/Chromium (set CHROME_BIN). Skipped is not passed.");

const MIN = 60_000, H = 60 * MIN;
const israel = (t: number, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hourCycle: "h23", ...o }).format(t);
/** 23:59 in Israel, today: four hours later is another day. */
const start = (() => {
  let t = Math.floor(Date.now() / MIN) * MIN;
  while (israel(t, { hour: "2-digit", minute: "2-digit" }) !== "23:59") t += MIN;
  return t;
})();

/** Runs in the page before its own scripts: a clock that moves only in advance(), and a server made of plain answers. */
function stage(start: number, ttl: Record<string, number>) {
  const w = window as any, H = 3_600_000;
  const T = w.T = { now: start, hidden: false, asked: [] as string[], draws: 0, fail: [] as string[], hold: [] as string[], held: [] as (() => void)[],
    // "#older" opens the page on answers the server marks as an older copy; `copy` is the time such a copy was read.
    stale: location.hash === "#older" ? "refreshing" : "", copy: null as number | null, north: "north", alone: false, clipboard: "works", copied: [] as string[], thread: true };
  const RealDate = Date;
  w.Date = class extends RealDate {
    constructor(...a: any[]) { super(...((a.length ? a : [T.now]) as [number])); }
    static now() { return T.now; }
  };
  const timers = new Map<number, { at: number; fn: () => void; every?: number }>();
  let id = 0;
  w.setTimeout = (fn: any, ms = 0, ...a: any[]) => { timers.set(++id, { at: T.now + ms, fn: () => fn(...a) }); return id; };
  w.setInterval = (fn: any, ms: number, ...a: any[]) => { timers.set(++id, { at: T.now + ms, fn: () => fn(...a), every: ms }); return id; };
  w.clearTimeout = w.clearInterval = (n: number) => { timers.delete(n); };
  // One real turn of the event loop: every answer below arrives in microtasks, so the page has drawn it by then.
  const turn = () => new Promise<void>((done) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); done(); }; c.port2.postMessage(0); });
  w.settle = turn;
  w.advance = async (ms: number) => {
    const to = T.now + ms;
    for (;;) {
      const next = [...timers].filter(([, t]) => t.at <= to).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [n, t] = next;
      T.now = Math.max(T.now, t.at);
      if (t.every) t.at += t.every; else timers.delete(n);
      t.fn();
      await turn();
    }
    T.now = to;
    await turn();
  };
  w.setHidden = async (hidden: boolean) => { T.hidden = hidden; document.dispatchEvent(new Event("visibilitychange")); await turn(); };
  Object.defineProperty(document, "hidden", { get: () => T.hidden });
  Object.defineProperty(document, "visibilityState", { get: () => (T.hidden ? "hidden" : "visible") });
  Object.defineProperty(navigator, "clipboard", { get: () => T.clipboard === "missing" ? undefined : { writeText: async (v: string) => {
    if (T.clipboard === "refuses") throw new DOMException("Write permission denied.", "NotAllowedError");
    T.copied.push(v);
  } } });
  const replace = Element.prototype.replaceChildren;
  Element.prototype.replaceChildren = function (...a: any[]) { if (this.id === "traffic-rows") T.draws++; return replace.apply(this, a as any); };

  const NORTH = "someone@north.example", SOUTH = "someone@south.example", FABLE = "claude-fable-5-2", OPUS = "claude-opus-5-5";
  const iso = (t: number) => new RealDate(t).toISOString();
  const account = (email: string, label: string, priority: number, catalog: string[]) => ({ id: email, email, label, priority, catalog,
    weekly: { utilization: 0.25, reset: iso(start + 40 * H), observed_at: iso(T.now) }, fable: { utilization: 0.1, reset: iso(start + 40 * H), observed_at: iso(T.now) }, cooldowns: [] });
  const events = [{ op: "0f0f0f0f-invented-operation", stage: "partition", status: "readback", at: iso(start - 50 * H), actor: "the controller" }];
  const answers: Record<string, (q: URLSearchParams) => unknown> = {
    state: () => ({ applied: "ON", state: { mode: "partition", fableAccount: NORTH, resets: {} }, events }),
    accounts: () => [account(NORTH, T.north, 100, [FABLE]), account(SOUTH, "south", 50, [FABLE, OPUS])].slice(T.alone ? 1 : 0),
    metrics: (q) => {
      const hours = Array.from({ length: 48 }, (_, i) => Math.floor((T.copy ?? T.now) / H) * H - i * H);
      const [bucket_hours, bars] = ({ "7d": [6, 28], "30d": [24, 30] } as Record<string, number[]>)[q.get("window")!] ?? [1, 48];
      return { span: { id: q.get("window"), bucket_hours, bars }, freshness: [{ first_at: iso(start - 900 * H) }],
        rows: hours.flatMap((t) => [{ account: NORTH, model: FABLE, hour: iso(t), requests: 4, tokens: 4e6 }, { account: SOUTH, model: OPUS, hour: iso(t), requests: 9, tokens: 9e6 }]) };
    },
    sessions: (q) => {
      const hours = q.get("window") === "24h" ? 24 : 3, last = start - 10 * 60_000;
      return { window: q.get("window"), rows: !T.thread || last <= T.now - hours * H ? [] : ["1", "2"].map((n) => ({ session_id: "session-" + n, requests: 12,
        tokens: 2e6 + (T.now - start), opus_tokens: 2e6, first_at: iso(start - 50 * 60_000), last_at: iso(last), accountLabels: ["south"],
        name: { title: "Invented thread " + n, where: "Terminal, M4", t3: true, threadId: "thread:invented-" + n, copy: { kind: "thread", value: "thread:invented-" + n } } })) };
    },
  };
  // "#cache": metrics and sessions come through the server's own readCache, on the page's clock, from a query of 400 ms.
  // Without it the stand-in is an older server: it never says how old an answer is.
  const cache = location.hash === "#cache" ? w.ReadCache.readCache() : null;
  w.fetch = async (url: string, init?: RequestInit) => {
    const u = new URL(url, location.href), path = u.pathname.replace("/api/", "");
    T.asked.push(path);
    if (cache && ["metrics", "sessions"].includes(path)) try {
      const { body, ...copy } = await cache.get(path + u.search, path === "metrics" ? ttl[u.searchParams.get("window")!] : 15_000, !!(init?.headers as any)?.["X-Tokenlayer-Refresh"], async () => {
        const answer = answers[path]!(u.searchParams);
        await new Promise((done) => w.setTimeout(done, 400));
        if (T.fail.includes(path)) throw Error("Could not read (test)");
        return answer;
      });
      return body(null, w.ReadCache.readHeaders(new Headers(), copy));
    } catch { return { ok: false, status: 503, headers: new Headers(), json: async () => ({ error: "Could not read (test)" }) }; }
    if (T.hold.includes(path)) await new Promise<void>((go) => T.held.push(go));
    if (T.fail.includes(path)) return { ok: false, status: 503, headers: new Headers(), json: async () => ({ error: "Could not read (test)" }) };
    const body = answers[path]!(u.searchParams);
    return { ok: true, status: 200, headers: new Headers(T.stale && ["metrics", "sessions"].includes(path) ? { "X-Tokenlayer-Data-Stale": T.stale } : {}), json: async () => body };
  };
}

let browser: ReturnType<typeof Bun.spawn> | undefined, socket: WebSocket | undefined, server: ReturnType<typeof Bun.serve> | undefined, dir = "";
let send: (method: string, params?: object) => Promise<any>;
/** Runs in the page and returns its value; a promise is waited for. */
async function run<T = any>(expression: string): Promise<T> {
  const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error("page threw: " + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
  return r.result.value;
}
beforeAll(async () => {
  if (!chrome) return;
  const src = join(import.meta.dir, "../../src/dashboard");
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(r) {
    const path = new URL(r.url).pathname;
    if (path === "/routing") return new Response(page("t", "routing"), { headers: { "Content-Type": "text/html",
      "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'" } });
    const file = join(src, basename(path));
    return /\.(js|css)$/.test(path) && existsSync(file) ? new Response(Bun.file(file)) : new Response("", { status: 404 });
  } });
  dir = mkdtempSync(tmpdir() + "/c-");
  browser = Bun.spawn([chrome, "--headless=new", "--remote-debugging-port=0", "--user-data-dir=" + dir, "--no-first-run", "--no-default-browser-check",
    "--disable-gpu", "--disable-extensions", ...(process.platform === "linux" ? ["--no-sandbox"] : []), "about:blank"],
  { env: { ...process.env, TMPDIR: dir }, stdout: "ignore", stderr: "ignore" });
  const portFile = join(dir, "DevToolsActivePort"), deadline = Date.now() + 60_000;
  let target: any;
  while (!target) {
    if (Date.now() > deadline || browser.exitCode !== null) throw new Error("Chrome did not start");
    await Bun.sleep(50);
    if (!existsSync(portFile)) continue;
    const port = readFileSync(portFile, "utf8").split("\n")[0];
    target = (await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => []) as any[]).find((t) => t.type === "page");
  }
  const ws = socket = new WebSocket(target.webSocketDebuggerUrl), waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("Chrome CDP connection failed")); });
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data)), p = waiting.get(m.id);
    if (!p) return;
    waiting.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
  };
  let id = 0;
  send = (method, params = {}) => {
    const p = Promise.withResolvers<any>();
    waiting.set(++id, p);
    ws.send(JSON.stringify({ id, method, params }));
    return p.promise;
  };
  await send("Page.enable");
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  // The real cache for the page; only the gzipped body it hands out is replaced, by the plain text.
  const built = await Bun.build({ entrypoints: [join(src, "read-cache.ts")], target: "browser", format: "cjs", plugins: [{ name: "plain-body", setup(b) {
    b.onLoad({ filter: /http-text\.ts$/ }, () => ({ loader: "js", contents: `export const textBody = (text) => (request, headers) => ({ ok: true, status: 200, headers, json: async () => JSON.parse(text) });` }));
  } }] });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `window.ReadCache = (() => { const module = { exports: {} }, exports = module.exports; ${await built.outputs[0]!.text()}\nreturn module.exports; })();
    (${stage})(${start}, ${JSON.stringify(METRICS_TTL)})` });
}, 65_000);
afterAll(async () => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: 0, method: "Browser.close" }));
  if (browser) {
    const timer = setTimeout(() => browser!.kill("SIGTERM"), 3000);
    await browser.exited;
    clearTimeout(timer);
  }
  socket?.close();
  server?.stop(true);
  for (let attempt = 0; dir; attempt++) {
    try { rmSync(dir, { recursive: true, force: true }); break; } catch (error) { if (attempt >= 9) throw error; await Bun.sleep(100); }
  }
}, 20_000);
const open = async (hash = "") => {
  await send("Page.navigate", { url: "about:blank" });
  await send("Page.navigate", { url: `http://127.0.0.1:${server!.port}/routing${hash}` });
  for (let i = 0; i < 400 && !(await run(`document.readyState === "complete" && !!window.T?.draws && !!document.querySelector("#threads-rows")?.children.length`)); i++) await Bun.sleep(10);
};
beforeEach(async () => {
  if (!chrome) return;
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await open();
});

/** Lets `minutes` pass and returns what the page asked for and how often it drew the traffic chart meanwhile. */
const pass = async (minutes: number) => {
  const r = await run<{ asked: string[]; draws: number }>(`(async () => { T.asked = []; T.draws = 0; await advance(${minutes * MIN}); return { asked: T.asked, draws: T.draws }; })()`);
  const count = (path: string) => r.asked.filter((p) => p === path).length;
  return { requests: r.asked.length, draws: r.draws, state: count("state"), accounts: count("accounts"), metrics: count("metrics"), sessions: count("sessions") };
};
const sub = () => run<string>(`document.querySelector("#threads-sub").textContent`);
const key = (name: string) => run(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "${name}", bubbles: true, cancelable: true })); true`);
const focusRow = (row: number) => run(`document.querySelectorAll("#traffic-rows svg[data-row]")[${row}].focus(); true`);
/** Everything that says up to when the traffic is read, and the open readout. */
const says = () => run(`(() => { const t = document.querySelector("#traffic-tip"), svg = document.querySelector("#traffic-rows svg[data-row]");
  return { end: [...document.querySelectorAll("#traffic-rows .axis text")].slice(-2).map((x) => x.textContent).filter(Boolean).join(" "),
    legend: document.querySelector("#lg-sofar").textContent, label: svg.getAttribute("aria-label").split(/, \\d+ M in total/)[0],
    readout: t.classList.contains("on") ? t.querySelector(".t").textContent : null, total: t.querySelector("[data-family=opus] b")?.textContent,
    sub: document.querySelector("#traffic-sub").textContent.split("served it.")[1].trim() }; })()`);
const day = (t: number) => israel(t, { weekday: "short", day: "numeric", month: "short" }).replace(",", "");

test.skipIf(!chrome)("ten minutes in view: every part is read, the threads once a minute, and the chart is drawn once per traffic read", async () => {
  const seen = await pass(10);
  console.log("[routing] 10 minutes visible:", JSON.stringify(seen));
  expect(seen).toEqual({ requests: 70, draws: 20, state: 20, accounts: 20, metrics: 20, sessions: 10 });
}, 30_000);

test.skipIf(!chrome)("ten minutes hidden: no request and no drawing; coming back reads each part once and the beat starts again", async () => {
  await run(`setHidden(true)`);
  const away = await pass(10);
  console.log("[routing] 10 minutes hidden:", JSON.stringify(away));
  expect(away).toEqual({ requests: 0, draws: 0, state: 0, accounts: 0, metrics: 0, sessions: 0 });
  const back = await run(`(async () => { T.asked = []; T.draws = 0; await setHidden(false); return { asked: T.asked.sort(), draws: T.draws }; })()`);
  expect(back).toEqual({ asked: ["accounts", "metrics", "sessions", "state"], draws: 1 });
  expect((await pass(0.45)).requests).toBe(0); // 27 s after coming back: the old beat has not gone on beside the new one
  expect((await pass(0.1)).requests).toBe(3);
}, 30_000);

test.skipIf(!chrome)("four hours later the threads are the last three hours', in view the whole time or after a hidden stretch", async () => {
  expect(await run(`document.querySelectorAll("#threads-rows .th-row").length`)).toBe(2);
  await pass(30);
  await run(`setHidden(true)`);
  await pass(180);
  await run(`setHidden(false)`);
  await pass(30);
  expect(await run(`document.querySelector("#threads-rows").textContent`)).toBe("No Claude requests through the hub in the last 3 hours.");
  expect(await sub()).toBe("The 10 threads that used the most Claude tokens in the last 3 hours.");
}, 30_000);

test.skipIf(!chrome)("a part whose reads fail tells its own age under a clock that goes on", async () => {
  await run(`T.fail = ["sessions", "metrics"]; true`);
  await pass(1.5);
  expect(await sub()).toContain("in the last 3 hours."); // one missed read is not worth a word
  await pass(238.5);
  const words = await run(`({ clock: document.querySelector("#updated").textContent, threads: document.querySelector("#threads-sub").textContent,
    traffic: document.querySelector("#traffic-sub").textContent, active: document.querySelector("#threads-rows .when").textContent,
    rows: document.querySelectorAll("#threads-rows .th-row").length })`);
  console.log("[routing] threads unread for four hours:", JSON.stringify(words));
  expect(words.clock).toBe("Updated " + israel(start + 4 * H, { hour: "2-digit", minute: "2-digit" }));
  expect(words.rows).toBe(2);
  expect(words.threads).toBe(`The 10 threads that used the most Claude tokens in the 3 hours to ${day(start)} 23:59, when they were last read. Active times are today's unless a day is shown.`);
  expect(words.active).toMatch(/^\w{3} 23:09 – \w{3} 23:49$/);
  expect(words.traffic).toBe(`Every Claude request through the hub, by the account that served it. Last read at ${day(start)} 23:59.`);
  expect((await says()).end).toBe("23:59"); // no hours without use were made up after the last read
  // The next good read is current again, without a word about age.
  await run(`T.fail = []; true`);
  await pass(1);
  expect(await sub()).toBe("The 10 threads that used the most Claude tokens in the last 3 hours.");
  expect(await run(`document.querySelector("#traffic-sub").textContent`)).toEndWith("served it.");
}, 60_000);

test.skipIf(!chrome)("a copy the server could not renew keeps its own time and is not drawn again", async () => {
  await run(`T.stale = "refresh-failed"; true`);
  const seen = await pass(4);
  expect(seen).toMatchObject({ metrics: 8, sessions: 4, draws: 0 });
  expect(await run(`document.querySelector("#traffic-sub").textContent`)).toEndWith(`Last read at ${day(start)} 23:59. The refresh failed.`);
  expect(await sub()).toContain(`in the 3 hours to ${day(start)} 23:59, when they were last read. `);
  expect(await sub()).toEndWith(" The refresh failed.");
}, 30_000);

test.skipIf(!chrome)("a slow or failed read does not hold back the other half of the chart", async () => {
  const draws = (step: string) => run<number>(`(async () => { T.draws = 0; ${step}; await settle(); return T.draws; })()`);
  const names = () => run(`[...document.querySelectorAll("#traffic-rows h3")].map((h) => h.textContent)`);
  // The traffic read is slow and the routing read brings another name: the chart takes it at once, and draws the traffic when it lands.
  expect(await draws(`T.hold = ["metrics"]; T.north = "renamed"; await advance(30000)`)).toBe(1);
  expect(await names()).toEqual(["renamed", "south"]);
  expect(await draws(`T.hold = []; T.held.splice(0).forEach((go) => go())`)).toBe(1);
  // The routing read is slow or fails: the traffic is drawn without it.
  expect(await draws(`T.hold = ["state", "accounts"]; await advance(30000)`)).toBe(1);
  expect(await draws(`T.hold = []; T.held.splice(0).forEach((go) => go())`)).toBe(0);
  expect(await draws(`T.fail = ["state", "accounts"]; await advance(30000)`)).toBe(1);
  expect(await names()).toEqual(["renamed", "south"]);
}, 30_000);

test.skipIf(!chrome)("the keyboard's place and an open readout stay on their hour when the chart is drawn again, across an hour's end", async () => {
  const tip = () => run(`(() => { const t = document.querySelector("#traffic-tip"), svg = document.activeElement;
    return { on: t.classList.contains("on"), hour: t.querySelector(".t")?.textContent, row: svg.dataset?.row ?? null,
      lit: [...document.querySelectorAll("#traffic-rows .hover-col")].map((c) => c.getAttribute("opacity")).join() }; })()`);
  await focusRow(1);
  for (let i = 0; i < 3; i++) await key("ArrowLeft");
  const at = await tip();
  expect(at).toMatchObject({ on: true, row: "1", lit: "0,1" });
  expect(at.hour).toMatch(/^south, \w{3} 20:00 to 21:00$/);
  expect((await pass(2)).draws).toBe(4); // past midnight: every bar moved one place to the left
  expect(await tip()).toEqual(at);
  // A readout under the pointer is kept the same way, on the other account's chart.
  await run(`document.activeElement.blur(); (() => { const svg = document.querySelector("#traffic-rows svg[data-row='0']"), r = svg.getBoundingClientRect();
    [...svg.children].find((c) => c.getAttribute("fill") === "transparent").dispatchEvent(new PointerEvent("pointermove", { clientX: r.left + r.width / 2, clientY: r.top + 40 })); })()`);
  const under = await tip();
  expect(under).toMatchObject({ on: true, lit: "1,0" });
  expect((await pass(1)).draws).toBe(2);
  expect(await tip()).toEqual(under);
  // Closed stays closed.
  await run(`[...document.querySelector("#traffic-rows svg[data-row='0']").children].find((c) => c.getAttribute("fill") === "transparent").dispatchEvent(new PointerEvent("pointerleave")); true`);
  await pass(1);
  expect(await tip()).toMatchObject({ on: false, lit: "0,0" });
}, 30_000);

test.skipIf(!chrome)("answers that come while the tab is hidden are kept: every part is drawn on coming back, the chart once", async () => {
  await pass(0.9);
  const parts = ["state", "accounts", "metrics", "sessions"], release = `T.hold = []; T.held.splice(0).forEach((go) => go())`;
  const look = () => run<string[]>(`["#updated", "#lanes", "#traffic-rows", "#threads-rows", "#traffic-sub", "#threads-sub"].map((s) => document.querySelector(s).textContent)`);
  const before = await look();
  await run(`(async () => { T.hold = ${JSON.stringify(parts)}; T.north = "renamed"; T.draws = 0; document.querySelector("#refresh-now").click(); await setHidden(true); await advance(10000); ${release}; await settle(); await settle(); })()`);
  expect({ draws: await run(`T.draws`), look: await look() }).toEqual({ draws: 0, look: before });
  // Coming back shows them before any new read has ended.
  await run(`T.hold = ${JSON.stringify(parts)}; setHidden(false)`);
  const back = await look();
  expect(await run(`T.draws`)).toBe(1);
  expect(back[0]).toBe("Updated 00:00");
  expect(back[1]).toContain("renamed");
  expect(back[2]).toContain("renamed");
  expect(back[3]).not.toBe(before[3]!);
  await run(`(async () => { ${release}; await settle(); await settle(); })()`);
  expect(await run(`T.draws`)).toBe(2);
}, 30_000);

test.skipIf(!chrome)("a resize while the tab is hidden draws on coming back, not before", async () => {
  await run(`(async () => { T.draws = 0; T.fail = ["metrics"]; await setHidden(true); dispatchEvent(new Event("resize")); await advance(200); })()`);
  expect(await run(`T.draws`)).toBe(0);
  await run(`setHidden(false)`);
  expect(await run(`T.draws`)).toBe(1);
}, 30_000);

test.skipIf(!chrome)("a late traffic read is never called now: the chart's end, legend, label and open readout say up to when, until the next good read", async () => {
  const hour = israel(start, { weekday: "short" }) + " 23:00 to 23:59";
  await focusRow(1);
  const fresh = { end: "Now 23:59", legend: "Current hour so far", label: "north: tokens per hour over the last 48 hours", readout: "south, " + hour, total: "9 M", sub: "" };
  expect(await says()).toEqual(fresh);
  await run(`T.fail = ["metrics"]; true`);
  await pass(1.5);
  expect(await says()).toEqual(fresh); // still under two minutes old
  const seen = await pass(8.5), at = `${day(start)} 23:59`;
  expect(seen.draws).toBe(0); // only the words changed
  const late = { end: "23:59", legend: "Last bar: up to " + at, label: "north: tokens per hour over the 48 hours to " + at, readout: "south, " + hour, total: "9 M", sub: `Last read at ${at}.` };
  expect(await run(`document.querySelector("#updated").textContent`)).toBe("Updated 00:09");
  expect(await says()).toEqual(late);
  // A chart drawn meanwhile (here for a new name) says the same.
  await run(`T.north = "renamed"; true`);
  await pass(0.5);
  expect(await says()).toEqual({ ...late, label: late.label.replace("north", "renamed") });
  await run(`T.fail = []; true`);
  await pass(0.5);
  expect(await says()).toMatchObject({ end: "Now 00:10", legend: "Current hour so far", label: "renamed: tokens per hour over the last 48 hours", readout: "south, " + hour.replace("23:59", "00:00"), sub: "" });
}, 30_000);

test.skipIf(!chrome)("a read that never ends does not keep the page from saying how old the traffic is", async () => {
  await run(`T.hold = ["state", "accounts", "metrics"]; true`);
  await pass(5);
  expect(await says()).toMatchObject({ end: "23:59", sub: `Last read at ${day(start)} 23:59.` });
}, 30_000);

test.skipIf(!chrome)("a first answer that is an older copy ends the chart no later than it came, and says nothing of when it was read", async () => {
  await open("#older");
  const hour = israel(start, { weekday: "short" }) + " 23:00 to 00:00, not complete";
  const older = { end: "", legend: "Last bar: not complete", label: "north: tokens per hour over 48 hours, from an older copy", readout: "south, " + hour, total: "9 M", sub: "Showing the last traffic read. Refreshing traffic." };
  await focusRow(1);
  expect(await says()).toEqual(older);
  // The same copy again after midnight is no newer.
  await run(`T.copy = ${start}; true`);
  await pass(3);
  expect(await says()).toEqual(older);
  // Then every read fails, and the window changes its size three hours later.
  await run(`T.fail = ["metrics"]; true`);
  await pass(180);
  await run(`dispatchEvent(new Event("resize")); advance(200)`);
  expect(await says()).toEqual(older);
  await key("End");
  expect(await says()).toEqual(older);
  // The first good read ends it.
  await run(`T.fail = []; T.stale = ""; T.copy = null; true`);
  await pass(0.5);
  expect(await says()).toMatchObject({ end: "Now 03:02", legend: "Current hour so far", sub: "" });
}, 60_000);

/** Lets `minutes` pass in steps of 10 s; at each one, how far the chart's end is behind the page's clock and what the page says. */
const watch = (minutes: number, otherTab = -1) => run<{ behind: number; said: string[]; threads: string[]; asked: number }>(`(async () => {
  // Another tab is, to the server, the same requests again, some seconds later.
  const other = () => { fetch("/api/metrics?window=48h"); fetch("/api/sessions?window=3h"); };
  if (${otherTab} >= 0) { await advance(${otherTab}); other(); setInterval(other, 30000); }
  const said = new Set(), threads = new Set(), minute = (t) => { const [h, m] = t.split(":"); return h * 60 + +m; };
  let behind = 0;
  for (let i = 0; i < ${minutes * 6}; i++) {
    await advance(10000);
    const [word, clock] = [...document.querySelectorAll("#traffic-rows .axis text")].slice(-2).map((x) => x.textContent);
    said.add(word + ", " + document.querySelector("#lg-sofar").textContent);
    threads.add(document.querySelector("#threads-sub").textContent.match(/tokens in (.*? hours)/)[1]);
    behind = Math.max(behind, (minute(RT.hm(T.now)) - minute(clock || word) + 1440) % 1440);
  }
  return { behind, said: [...said], threads: [...threads], asked: T.asked.length };
})()`);

for (const [tabs, offset] of [["one tab", -1], ["two tabs", 10_000], ["two tabs, just before the page's own read", 29_000]] as const)
  test.skipIf(!chrome)(`with the server's own cache the chart's end follows the clock for four hours in view: ${tabs}`, async () => {
    await open("#cache");
    const seen = await watch(240, offset);
    console.log(`[routing] four hours behind the real cache, ${tabs}:`, JSON.stringify(seen));
    expect(seen).toMatchObject({ said: ["Now, Current hour so far"], threads: ["the last 3 hours"] });
    expect(seen.behind).toBeLessThanOrEqual(1);
  }, 60_000);

for (const [span, legend, most] of [["7d", "Current 6 hours so far", 2], ["30d", "Today so far", 3]] as const)
  test.skipIf(!chrome)(`the ${span} chart, whose copy the server shares for longer, is never called late while its reads succeed`, async () => {
    await open("#cache");
    await run(`document.querySelector("#traffic-span [data-span='${span}']").click(); advance(1000)`);
    const seen = await watch(60);
    expect(seen.said).toEqual(["Now, " + legend]);
    expect(seen.behind).toBeLessThanOrEqual(most);
  }, 60_000);

test.skipIf(!chrome)("behind the server's cache a late read still says so, at the time the copy was read, and a newer copy is drawn though the refresh after it failed", async () => {
  await open("#cache");
  await pass(1); // the page shows the copy of 23:59; the server has begun to read another, ready just after midnight
  expect((await says()).end).toBe("Now 23:59");
  await run(`(async () => { await advance(20000); T.fail = ["metrics"]; await fetch("/api/metrics?window=48h"); await advance(10000); })()`);
  expect(await says()).toMatchObject({ end: "Now 00:00", sub: "Showing the last traffic read. The refresh failed." });
  await pass(5);
  expect(await says()).toMatchObject({ end: "00:00", legend: "Last bar: up to 00:00", sub: "Last read at 00:00. The refresh failed." });
}, 60_000);

test.skipIf(!chrome)("an old routing read is named with its day everywhere, and a failed refresh of a shown chart is called a refresh", async () => {
  await run(`T.fail = ["state", "accounts", "metrics"]; true`);
  await pass(10);
  const at = `${day(start)} 23:59`, status = () => run(`document.querySelector("#traffic-feedback [role=status]").textContent`);
  expect(await run(`document.querySelector("#updated").textContent`)).toBe("Updated " + at);
  expect(await run(`document.querySelector("#now").textContent`)).toBe(`Now: not confirmed. Could not read the state and the accounts at 00:09; the lanes below are as last read at ${at}.`);
  expect(await run(`document.querySelector("#lanes").getAttribute("aria-label")`)).toBe("Where each model went, as last read at " + at);
  expect(await status()).toBe("Could not refresh.");
  await run(`document.querySelector("#traffic-span [data-span='7d']").click(); settle()`);
  expect(await status()).toBe("Could not load 7 d.");
}, 30_000);

test.skipIf(!chrome)("focus and an open readout follow their account when another row goes, and close with their own", async () => {
  const place = () => run(`({ readout: document.querySelector("#traffic-tip").classList.contains("on") ? document.querySelector("#traffic-tip .t").textContent.split(",")[0] : null,
    focus: document.activeElement.closest(".traffic-row")?.querySelector("h3").textContent ?? null, lit: [...document.querySelectorAll("#traffic-rows .hover-col")].map((c) => c.getAttribute("opacity")).join() })`);
  await focusRow(1);
  expect(await place()).toEqual({ readout: "south", focus: "south", lit: "0,1" });
  await run(`T.alone = true; true`);
  await pass(0.5);
  expect(await place()).toEqual({ readout: "south", focus: "south", lit: "1" });
  await run(`T.alone = false; true`);
  await pass(0.5);
  expect(await place()).toEqual({ readout: "south", focus: "south", lit: "0,1" });
  await focusRow(0);
  expect(await place()).toEqual({ readout: "north", focus: "north", lit: "1,0" });
  await run(`T.alone = true; true`);
  await pass(0.5);
  expect(await place()).toEqual({ readout: null, focus: null, lit: "0" });
}, 30_000);

test.skipIf(!chrome)("the last bar in words, for hours, six hours and days: now, read late, or an older copy", async () => {
  const words = (bucket: number, t: number, read: string) => run(`RT.barWords(${t}, ${bucket}, ${start}, ${read}) + " | " + RT.lastBarWords(${bucket}, ${read})`);
  const wd = israel(start, { weekday: "short" }), hour = start - 59 * MIN;
  expect([await words(1, hour, `"now"`), await words(1, hour, `"23:59"`), await words(1, hour, "null")]).toEqual([
    `${wd} 23:00 to 23:59 | Current hour so far`, `${wd} 23:00 to 23:59 | Last bar: up to 23:59`, `${wd} 23:00 to 00:00, not complete | Last bar: not complete`]);
  expect([await words(6, hour - 5 * H, `"now"`), await words(6, hour - 5 * H, `"23:59"`), await words(6, hour - 5 * H, "null")]).toEqual([
    `${wd} 18:00 to 23:59 | Current 6 hours so far`, `${wd} 18:00 to 23:59 | Last bar: up to 23:59`, `${wd} 18:00 to 00:00, not complete | Last bar: not complete`]);
  expect([await words(24, hour - 23 * H, `"now"`), await words(24, hour - 23 * H, `"23:59"`), await words(24, hour - 23 * H, "null")]).toEqual([
    `${day(start)}, so far | Today so far`, `${day(start)}, up to 23:59 | Last bar: up to 23:59`, `${day(start)}, not complete | Last bar: not complete`]);
  // A bar that ended before the chart does reads the same in all three.
  for (const read of [`"now"`, `"23:59"`, "null"]) expect(await words(1, hour - H, read)).toStartWith(`${wd} 22:00 to 23:00 |`);
}, 30_000);

const COPY = `(() => { const b = document.querySelectorAll("#threads-rows [data-copy]"), one = (x) => ({ icon: x.querySelector("use").getAttribute("href"), title: x.title });
  return { first: one(b[0]), second: one(b[1]), note: document.querySelector("#threads-rows .copy-failed")?.textContent ?? null, picked: String(getSelection()),
    focus: document.activeElement.dataset.copy ?? null }; })()`;
const IDLE = { icon: "#i-copy", title: "Copy the T3 thread id" }, DONE = { icon: "#i-check", title: "Copied" };
const clickCopy = (n: number) => run(`(async () => { const b = document.querySelectorAll("#threads-rows [data-copy]")[${n}]; b.focus(); b.click(); await settle(); })()`);

for (const clipboard of ["refuses", "missing"])
  test.skipIf(!chrome)(`a copy the browser ${clipboard === "refuses" ? "refuses" : "has no clipboard for"} says so in place and leaves the id selected, through a redraw`, async () => {
    await run(`T.clipboard = "${clipboard}"; true`);
    await clickCopy(1);
    const failed = { first: IDLE, second: IDLE, note: "Couldn't copy. Copy it by hand: thread:invented-2", picked: "thread:invented-2", focus: "thread:invented-2" };
    expect(await run(COPY)).toEqual(failed);
    await pass(3); // three more reads, each with other token counts
    expect(await run(COPY)).toEqual(failed);
    // The next copy that works takes the message away.
    await run(`T.clipboard = "works"; true`);
    await clickCopy(1);
    expect(await run(COPY)).toMatchObject({ second: DONE, note: null });
    expect(await run(`T.copied`)).toEqual(["thread:invented-2"]);
    await run(`advance(1400)`);
    expect(await run(COPY)).toMatchObject({ first: IDLE, second: IDLE, note: null });
    expect(await run(`[...document.querySelectorAll("#threads-rows .where")].every((x) => x.checkVisibility())`)).toBe(true);
  }, 30_000);

test.skipIf(!chrome)("a second click while Copied shows starts its time again, and ends in the button's own words", async () => {
  await clickCopy(0);
  await run(`advance(1000)`);
  await clickCopy(0);
  await run(`advance(1000)`); // 2 s after the first click, 1 s after the second
  expect(await run(COPY)).toMatchObject({ first: DONE, second: IDLE });
  await clickCopy(1);
  expect(await run(COPY)).toMatchObject({ first: IDLE, second: DONE });
  await run(`advance(1400)`);
  expect(await run(COPY)).toMatchObject({ first: IDLE, second: IDLE });
}, 30_000);

test.skipIf(!chrome)("the event log's operation id says the same when it cannot be copied", async () => {
  await run(`T.clipboard = "refuses"; document.querySelector("#log-list .entry > button").click(); document.querySelector("#log-list [data-copy]").click(); settle()`);
  expect(await run(`document.querySelector("#log-list .op .copy-failed").textContent`)).toBe("Couldn't copy. Copy it by hand: 0f0f0f0f-invented-operation");
  await pass(1);
  expect(await run(`String(getSelection())`)).toBe("0f0f0f0f-invented-operation");
}, 30_000);
