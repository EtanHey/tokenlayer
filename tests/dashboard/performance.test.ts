import { afterEach, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fakeHub } from "../fable/fixtures";
import { page } from "../../src/dashboard/page";
import { createHandler } from "../../src/dashboard/server";

function dashboard(query = async <T>(_sql: string): Promise<T[]> => []) {
  const handle = createHandler({ logins: ["owner", "other"], origin: "https://dash.test", secret: "fixture",
    hub: fakeHub() as unknown as Parameters<typeof createHandler>[0]["hub"], ch: { queryJSON: query },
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
  const html = await get("/");
  expect(html.headers.get("Cache-Control")).toBe("no-store");
  const path = (await html.text()).match(/src="(\/overview\.js\?v=[a-f0-9]+)"/)?.[1];
  expect(path).toBeDefined();
  const bytes = readFileSync("src/dashboard/overview.js");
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
      expect(await stale.json()).toEqual(body);
    }
    expect(reads).toBe(2);
  } finally {
    pending.reject(Error("private fixture failure"));
  }
  const fallback = await get(path, { "X-Tokenlayer-Refresh": "1" });
  expect(fallback.headers.get("X-Tokenlayer-Data-Stale")).toBe("refresh-failed");
  expect(await fallback.json()).toEqual(body);
  expect(reads).toBe(2);

  setSystemTime(now + 22_000);
  pending = Promise.withResolvers<void>();
  pending.resolve();
  const recovered = await get(path, { "X-Tokenlayer-Refresh": "1" });
  expect(recovered.headers.get("X-Tokenlayer-Data-Stale")).toBeNull();
  expect(await recovered.json()).not.toEqual(body);
  expect(reads).toBe(3);
  await get("/api/metrics?window=7d");
  await get(path, {}, "other");
  expect(reads).toBe(5);
});

test("a partial overview refresh keeps the last complete result and its source clock", async () => {
  const now = Date.now();
  setSystemTime(now);
  let broken = false;
  const get = dashboard(async <T>(sql: string) => {
    if (sql.includes("AS folder") && broken) throw Error("private fixture failure");
    if (sql.includes("AS now")) return [{ now: Date.now() }] as T[];
    return [];
  });
  const path = "/api/overview";
  const first = await (await get(path)).json();
  broken = true;
  setSystemTime(now + 21_000);
  const stale = await get(path, { "X-Tokenlayer-Refresh": "1" });
  expect(stale.headers.get("X-Tokenlayer-Data-Stale")).toBe("refresh-failed");
  expect(await stale.json()).toEqual(first);
  const plain = await get(path);
  expect(plain.headers.get("X-Tokenlayer-Data-Stale")).toBe("refresh-failed");
});
