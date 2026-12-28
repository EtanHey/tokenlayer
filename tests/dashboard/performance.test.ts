import { overviewSource } from "../../src/dashboard/overview-source";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, renameSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { fakeHub, observed, state } from "../fable/fixtures";
import { paceSQL, spendSQL } from "../../src/dashboard/overview";
import { labelHash } from "../../src/lib/hash";
import { assetURL } from "../../src/dashboard/http-text";
import { page } from "../../src/dashboard/page";
import { createHandler } from "../../src/dashboard/server";

function dashboard(query = async <T>(_sql: string): Promise<T[]> => [], fixture = fakeHub()) {
  const handle = createHandler({ logins: ["owner", "other"], origin: "https://dash.test", secret: "fixture",
    hub: fixture as unknown as Parameters<typeof createHandler>[0]["hub"], ch: { queryJSON: query },
    page, path: "/dev/null/dashboard-state", events: "/dev/null/dashboard-events", t3Threads: () => null });
  return (path: string, headers: Record<string, string> = {}, login = "owner") =>
    handle(new Request("https://dash.test" + path, { headers: { "Tailscale-User-Login": login, ...headers } }));
}

afterEach(() => setSystemTime());

test("compresses eligible text for gzip clients, including HTML and JSON", async () => {
  const get = dashboard(async <T>() => [{ row: "fixture".repeat(500) }] as T[]);
  for (const path of ["/", "/app.css", "/overview.js", "/api/metrics"]) {
    const raw = await get(path, { "Accept-Encoding": "br, *;q=1, gzip;q=0" });
    const zipped = await get(path, { "Accept-Encoding": "gzip;q=0.5" });
    expect(raw.headers.get("Content-Encoding")).toBeNull();
    expect(zipped.headers.get("Content-Encoding")).toBe("gzip");
    expect(zipped.headers.get("Vary")).toContain("Accept-Encoding");
    const decoded = Bun.gunzipSync(new Uint8Array(await zipped.arrayBuffer()));
    expect(new TextDecoder().decode(decoded)).toBe(await raw.text());
  }
  expect((await get("/api/missing", { "Accept-Encoding": "gzip" })).headers.get("Content-Encoding")).toBeNull();
});

test("asset URL tracks the content and matching validators return a bodyless 304 after authentication", async () => {
  const get = dashboard();
  const html = await get("/spend");
  expect(html.headers.get("Cache-Control")).toBe("no-store");
  const text = await html.text(), path = assetURL("/overview.js"); // no page loads it any more; its address is made as theirs
  expect(text).toContain(`src="${assetURL("/spend.js")}"`);
  const bytes = Buffer.from(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")));
  const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
  expect(path).toBe("/overview.js?v=" + hash(bytes));
  expect(path).not.toBe("/overview.js?v=" + hash(Buffer.concat([bytes, Buffer.from("\n")])));
  const response = await get(path!);
  expect(response.headers.get("Cache-Control")).toContain("immutable");
  const etag = response.headers.get("ETag")!;
  expect(etag).toContain(hash(bytes));
  const headers = { "If-None-Match": '"another", ' + etag, "Accept-Encoding": "gzip" };
  const cached = await get(path!, headers);
  expect(cached.status).toBe(304);
  expect(await cached.text()).toBe("");
  expect(cached.headers.get("ETag")).toBe(etag);
  expect((await get("/overview.js?v=old")).headers.get("Cache-Control")).not.toContain("immutable");
  expect((await get(path!, headers, "")).status).toBe(403);
});

test("coalesces cold and expired API reads, serves last good on failure, then recovers", async () => {
  const now = Date.now();
  setSystemTime(now);
  let reads = 0;
  let pending = Promise.withResolvers<void>();
  const get = dashboard(async <T>(sql: string) => {
    if (sql.includes("max(ts) AS last_at")) return [];
    const value = ++reads;
    await pending.promise;
    return [{ credential: "fixture", value }] as T[];
  });
  const path = "/api/metrics";
  const cold = get(path);
  const concurrent = get(path + "?window=48h&ignored=1");
  pending.resolve();
  const first = await cold;
  const body = await first.json();
  expect(await (await concurrent).json()).toEqual(body);
  expect(reads).toBe(1);
  expect(first.headers.get("Cache-Control")).toBe("no-store");
  expect(await (await get(path)).json()).toEqual(body);
  expect(reads).toBe(1);
  expect((await get(path, {}, "")).status).toBe(403);
  expect((await get(path, {}, "stranger")).status).toBe(403);
  expect(reads).toBe(1);

  setSystemTime(now + 16_000);
  pending = Promise.withResolvers<void>();
  try {
    const overlapping = await Promise.race([
      Promise.all([get(path), get(path)]),
      Bun.sleep(200).then(() => null),
    ]);
    expect(overlapping).not.toBeNull();
    for (const stale of overlapping ?? []) {
      expect(stale.headers.get("X-Tokenlayer-Data-Stale")).toBe("refreshing");
      expect(Math.floor(Number(stale.headers.get("X-Tokenlayer-Data-Age")) / 1000)).toBe(16);
      expect(await stale.json()).toEqual(body);
    }
    expect(reads).toBe(2);
  } finally {
    pending.reject(Error("private fixture failure"));
  }
  const fallback = await get(path, { "X-Tokenlayer-Refresh": "1" });
  expect(fallback.headers.get("X-Tokenlayer-Data-Stale")).toBe("refresh-failed");
  expect(Number(fallback.headers.get("X-Tokenlayer-Data-Age"))).toBeGreaterThanOrEqual(16_000);
  expect(await fallback.json()).toEqual(body);
  expect(reads).toBe(2);

  setSystemTime(now + 22_000);
  pending = Promise.withResolvers<void>();
  pending.resolve();
  const recovered = await get(path, { "X-Tokenlayer-Refresh": "1" });
  expect(recovered.headers.get("X-Tokenlayer-Data-Stale")).toBeNull();
  expect(Number(recovered.headers.get("X-Tokenlayer-Data-Age"))).toBeLessThan(1000);
  expect(await recovered.json()).not.toEqual(body);
  expect(reads).toBe(3);
  await get("/api/metrics?window=7d");
  await get(path, {}, "other");
  expect(reads).toBe(5);
});

test("overview keeps meters and burn current during a prolonged spend failure", async () => {
  const now = Date.now();
  setSystemTime(now);
  let broken = false;
  const hub = fakeHub();
  hub.obs[0] = observed("a", 0.2);
  const reset = new Date(now + 86_400_000).toISOString();
  let prior = 0.1;
  const get = dashboard(async <T>(sql: string) => {
    if (sql === spendSQL && broken) throw Error("private fixture failure");
    if (sql === paceSQL()) return [{ credential: labelHash("a"), window: "weekly",
      at: Date.now() - 3_600_000, u: prior, reset }] as T[];
    if (sql.includes("AS now")) return [{ now: Date.now() }] as T[];
    return [];
  }, hub);
  const path = "/api/overview";
  const first = await (await get(path)).json();
  expect(first.accounts[0].weekly.pct).toBe(20);
  expect(first.spend.error).toBeUndefined();
  broken = true;
  for (const [seconds, pct, previous, perHour] of [[61, 40, 0.25, 15], [600, 70, 0.35, 35]] as const) {
    setSystemTime(now + seconds * 1000);
    prior = previous;
    hub.obs[0] = observed("a", pct / 100);
    hub.obs[0].quota!.signals!["Anthropic-Ratelimit-Unified-7d-Reset"] = reset;
    const response = await get(path);
    const body = await response.json();
    expect(body.accounts[0].weekly.pct).toBe(pct);
    expect(body.as_of).toBe(new Date(Date.now()).toISOString());
    expect(body.agents.as_of).toBe(body.as_of);
    expect(Array.isArray(body.burn)).toBe(true);
    expect(body.burn).toContainEqual(expect.objectContaining({
      credential: labelHash("a"), weekly: expect.objectContaining({ per_hour: perHour }),
    }));
    expect(body.spend).toEqual({ error: "Spend source unavailable" });
    expect(response.headers.get("X-Tokenlayer-Data-Stale")).toBeNull();
    expect(await (await get(path)).json()).toEqual(body);
  }
});

test("a controller write to the state file invalidates every cached overview and retires its in-flight refresh", async () => {
  // Routing is automatic (#254): the controller, not the page, writes the state file, so the cache keys off the file.
  const dir = mkdtempSync(join(tmpdir(), "overview-write-"));
  const pending = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let pauseSpend = false;
  const hub = { ...fakeHub(), reloadBindings: async () => {} };
  const handle = createHandler({ logins: ["owner", "other"], origin: "https://dash.test", secret: "fixture",
    hub: hub as unknown as Parameters<typeof createHandler>[0]["hub"],
    path: join(dir, "state"), events: join(dir, "events"), t3Threads: () => null,
    ch: { queryJSON: async <T>(sql: string): Promise<T[]> => {
      if (sql === spendSQL && pauseSpend) {
        started.resolve();
        await pending.promise;
      }
      return [];
    } } });
  const reads = [["owner", "3h"], ["other", "6h"]] as const;
  const overview = (login: string, window: string, refresh = false) =>
    handle(new Request("https://dash.test/api/overview?window=" + window, {
      headers: { "Tailscale-User-Login": login, ...(refresh ? { "X-Tokenlayer-Refresh": "1" } : {}) },
    })).then(r => r.json());
  try {
    writeFileSync(join(dir, "state"), JSON.stringify({ ...state(), mode: "drain", schemaVersion: 2 }));
    for (const [login, window] of reads) expect((await overview(login, window)).routing.mode).toBe("drain");
    pauseSpend = true;
    const oldRefresh = overview("owner", "3h", true);
    await started.promise;
    pauseSpend = false;
    // The controller's write: a new file (a different size and mtime), as save() does with a rename.
    writeFileSync(join(dir, "state.next"), JSON.stringify({ ...state(), mode: "partition", schemaVersion: 2,
      fableAccount: "a", requested: { mode: "partition" } }));
    renameSync(join(dir, "state.next"), join(dir, "state"));
    pending.resolve();
    expect((await oldRefresh).routing.mode).toBe("drain");
    for (const [login, window] of reads) expect((await overview(login, window)).routing.mode).toBe("partition");
  } finally {
    pending.resolve();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("background refresh leaves the notice hidden while a failed refresh is still announced", async () => {
  const rendered = Promise.withResolvers<void>();
  const banner = { hidden: true, innerHTML: "" };
  let stale = "refreshing";
  let refresh!: () => Promise<void>;
  const ctx = createContext({
    document: {
      body: { dataset: { page: "spend" } },
      getElementById: (id: string) => id === "load-status" ? banner : {
        setAttribute() {}, addEventListener(_event: string, handler: typeof refresh) {
          if (id === "refresh-now") refresh = handler;
        },
        removeAttribute() { rendered.resolve(); },
        querySelector: () => ({ addEventListener() {} }),
        replaceChildren() {}, classList: { toggle() {} },
      },
      querySelectorAll: () => [], querySelector: () => ({}),
    },
    // The Spend page reads every app from /api/spend by default (C2); the hub view (?source=hub) still reads the overview.
    fetch: async (url: string) => {
      const today = new Date().toISOString().slice(0, 10);
      return Response.json(String(url).startsWith("/api/spend") ? { source: "apps", span: "week", from: today, to: today,
        as_of: new Date().toISOString(), stale: false, words: "Updated every 15 min", total: { tokens: 0, cost: null },
        apps: [], families: [], periods: [], rows: [], unpriced: [], prices: [] }
        : { as_of: new Date().toISOString(), spend: { rows: [], total: 0 } }, { headers: { "X-Tokenlayer-Data-Stale": stale } });
    },
    ResizeObserver: class { observe() {} },
    AbortController, setTimeout, clearTimeout, setInterval() {},
  });
  runInContext(readFileSync("src/dashboard/span-picker.js", "utf8"), ctx);
  runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), ctx);
  await rendered.promise;
  expect(banner.hidden).toBe(true);
  stale = "refresh-failed";
  await refresh();
  expect(banner.hidden).toBe(false);
  expect(banner.innerHTML).toContain("refresh failed");
});
