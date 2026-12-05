// POST /api/refresh: a per-provider Refresh usage request, Antigravity first (docs/agy-quota.md).
import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createHandler } from "../../src/dashboard/server";
import type { AgyFile, AgyRefresh } from "../../src/usage/agy-quota";
import { fakeHub } from "../fable/fixtures";

const ORIGIN = "https://dash.test";
const CSRF = createHmac("sha256", "fixture").update("owner").digest("hex");
const start = Date.now() - 5 * 60_000;
const at = (m: number) => new Date(start + m * 60_000).toISOString();
const window = (left: number) => ({ left_pct: left, refreshes_at: at(300) });
const file = (read: number, left: number, error: AgyFile["last_error"] = null): AgyFile => ({ read_at: at(read), attempted_at: at(read),
  last_error: error, pools: [{ id: "gemini", label: "Gemini models", models: [], weekly: window(left), five_hour: window(left) }] });

function fixture(refresh: () => Promise<AgyRefresh>) {
  let saved = file(0, 50);
  // A latch on the agy file read: the read takes its value first, then waits, like a read that left before the refresh.
  let hold: Promise<void> | null = null;
  const timeouts: number[] = [];
  const h = createHandler({ logins: ["owner"], origin: ORIGIN, secret: "fixture", hub: fakeHub() as never,
    path: "/nonexistent-refresh/state.json", ch: { queryJSON: async () => [] },
    m4: async () => ({ state: "missing", usage: null, fetched_at: null }),
    vendors: async () => ({ vendors: {} }) as never, handReading: async () => null,
    agyQuota: async () => { const value = saved, gate = hold; hold = null; if (gate) await gate; return value; }, agyRefresh: refresh });
  const server = { timeout: (_: Request, s: number) => { timeouts.push(s); } };
  const post = (body: unknown, headers: Record<string, string> = {}) => h(new Request(ORIGIN + "/api/refresh", { method: "POST",
    headers: { "Tailscale-User-Login": "owner", Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": CSRF, ...headers },
    body: JSON.stringify(body) }), server);
  const vendors = async () => (await (await h(new Request(ORIGIN + "/api/vendors", { headers: { "Tailscale-User-Login": "owner" } }))).json()).agy_quota;
  const usage = async () => (await h(new Request(ORIGIN + "/api/usage", { headers: { "Tailscale-User-Login": "owner" } }))).text();
  const latch = () => { let open!: () => void; hold = new Promise<void>(r => { open = r; }); return () => open(); };
  return { h, post, vendors, usage, latch, timeouts, save: (f: AgyFile) => { saved = f; } };
}
const result = (o: Partial<AgyRefresh> = {}): AgyRefresh => ({ provider: "antigravity", outcome: "read", joined: null,
  requested_at: at(5), attempted_at: at(5), read_at: at(5), error: null, ...o });

test("refresh requires the dashboard login, origin and CSRF token, and only takes an Antigravity request", async () => {
  let calls = 0;
  const { h, post } = fixture(async () => { calls++; return result(); });
  for (const headers of [{ "Tailscale-User-Login": "stranger" }, { Origin: "https://wrong.test" }, { "X-CSRF-Token": "" }] as Record<string, string>[])
    expect((await post({ provider: "antigravity" }, headers)).status).toBe(403);
  expect((await h(new Request(ORIGIN + "/api/refresh", { headers: { "Tailscale-User-Login": "owner" } }))).status).toBe(404);
  for (const body of [{}, { provider: "codex" }, { provider: "claude" }, { provider: "antigravity", force: true }, ["antigravity"]])
    expect((await post(body)).status).toBe(400);
  expect(calls).toBe(0);
});

test("a refresh answers with the outcome, outlives the idle timeout, and the next read shows the new reading", async () => {
  const f = fixture(async () => { f.save(file(5, 20)); return result(); });
  expect((await f.vendors()).read_at).toBe(at(0));
  const r = await f.post({ provider: "antigravity" });
  expect(r.headers.get("Cache-Control")).toBe("no-store");
  expect(await r.json()).toEqual(result());
  expect(f.timeouts).toEqual([60]);
  // /api/vendors caches for 25 s; the refresh drops that copy so the card shows what agy just said.
  expect((await f.vendors()).read_at).toBe(at(5));
});

test("overlapping refresh clicks share one read; a failure keeps the dated earlier reading", async () => {
  let calls = 0, release!: () => void;
  const f = fixture(() => { calls++; return new Promise(resolve => { release = () => resolve(result({ outcome: "failed", error: "timeout", read_at: at(0) })); }); });
  const first = f.post({ provider: "antigravity" }), second = f.post({ provider: "antigravity" });
  while (!release) await Bun.sleep(1);
  await Bun.sleep(5);
  release();
  const [a, b] = await Promise.all([first, second].map(async p => (await p).json()));
  expect(calls).toBe(1);
  expect(a).toMatchObject({ outcome: "failed", joined: null, read_at: at(0), error: "timeout" });
  expect(b).toMatchObject({ outcome: "failed", joined: "click", read_at: at(0) });
  // A later click starts a new read.
  await Promise.all([f.post({ provider: "antigravity" }), (async () => { while (calls < 2) await Bun.sleep(1); release(); })()]);
  expect(calls).toBe(2);
});

test("a refresh that throws is a 503 and does not stick", async () => {
  let fail = true;
  const f = fixture(async () => { if (fail) throw Error("fixture"); return result(); });
  expect((await f.post({ provider: "antigravity" })).status).toBe(503);
  fail = false;
  expect((await f.post({ provider: "antigravity" })).status).toBe(200);
});

test("a read that left before a refresh neither refills either cache nor serves callers after it", async () => {
  const f = fixture(async () => { f.save(file(5, 20)); return result(); });
  for (const [name, read, fresh] of [
    ["/api/vendors", async () => (await f.vendors()).read_at, at(5)],
    ["/api/usage", async () => JSON.parse(await f.usage()).labs.find((l: { id: string }) => l.id === "antigravity").read_at, at(5)],
  ] as const) {
    f.save(file(0, 50));
    const open = f.latch();
    const early = read();
    await Bun.sleep(5);
    expect((await (await f.post({ provider: "antigravity" })).json()).outcome).toBe("read");
    // A caller that arrives after the refresh does not join the held, older read.
    expect(await read()).toBe(fresh);
    open();
    expect(await early).toBe(at(0));
    expect(await read()).toBe(fresh);
    expect(name).toBeTruthy();
  }
});
