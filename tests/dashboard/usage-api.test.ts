import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fakeHub, state } from "../fable/fixtures";
import { createHandler } from "../../src/dashboard/server";
import { usageSummary, type UsageInput } from "../../src/dashboard/usage-api";

const now = Date.now();
const H = 3_600_000;
const at = (ms: number) => new Date(ms).toISOString();
const base = (over: Partial<UsageInput> = {}): UsageInput => ({ now, accounts: null, burn: null, resets: () => undefined,
  routing: null, vendors: null, hand: null, ...over });

test("claude rows: used percentages, roles, run-out and only current meters", () => {
  const u = usageSummary(base({
    accounts: [
      { label: "alpha.test", key: "x@alpha.test", credential: "c1", role: "fable", weekly: { pct: 90, reset_at: at(now + 80 * H), observed_at: at(now - 60_000), state: "fresh" },
        fable: { pct: 77, reset_at: at(now + 80 * H), observed_at: at(now - 60_000), state: "held" } },
      { label: "beta.test", key: "y@beta.test", credential: "c2", role: "other", weekly: { pct: 65, reset_at: at(now + 100 * H), observed_at: at(now - 9 * H), state: "stale" },
        fable: undefined },
    ],
    burn: [{ credential: "c1", weekly: { pace_24h: { run_out: at(now + 26 * H) } } },
      { credential: "c2", weekly: { pace_24h: { run_out: "not before reset" } } }],
    routing: { mode: "partition", applied: "ON" },
  }));
  expect(u.schema).toBe(1);
  expect(u.as_of).toBe(at(now));
  expect(u.claude).toEqual([
    { account: "alpha.test", role: "fable-first",
      weekly: { basis:"measured", inferred:false, left_pct:10, used_pct: 90, resets_at: at(now + 80 * H), read_at: at(now - 60_000), stale: false },
      fable: { basis:"measured", inferred:false, left_pct:23, used_pct: 77, resets_at: at(now + 80 * H), read_at: at(now - 60_000), stale: false },
      run_out_at: at(now + 26 * H), resets: null },
    // A stale reading keeps its read time but never offers its old percentage as current.
    { account: "beta.test", role: "other-first",
      weekly: { basis:"measured", inferred:false, left_pct:null, used_pct: null, resets_at: at(now + 100 * H), read_at: at(now - 9 * H), stale: true },
      fable: { basis:null, inferred:false, left_pct:null, used_pct: null, resets_at: null, read_at: null, stale: true },
      run_out_at: null, resets: null },
  ]);
  expect(u.routing).toEqual({ mode: "partition", applied: "ON" });
});

test("resets: a confirmed count is a fact; unconfirmed is null, never a guess; expired is 0", () => {
  const acc = (key: string) => ({ label: "same.test", key, role: "fable", weekly: undefined, fable: undefined });
  const u = usageSummary(base({
    accounts: [acc("a"), acc("b"), acc("c"), acc("d")],
    resets: (key: string) => (({
      a: { left: 1, kind: "fable", expiresAt: at(now + 90 * 24 * H), confirmedByEtan: true, checkedAt: at(now - 120_000) },
      b: { left: 2, confirmedByEtan: false },
      c: { left: 1, kind: "weekly", expiresAt: at(now - H), confirmedByEtan: true },
      d: { left: null, confirmedByEtan: false, confirmedZero: true, kind: "fable" },
    }) as any)[key],
  }));
  expect(u.claude!.map(c => c.resets)).toEqual([
    { left: 1, kind: "fable", expires_at: at(now + 90 * 24 * H), checked_at: at(now - 120_000) },
    { left: null, kind: "unknown", expires_at: null, checked_at: null },
    { left: 0, kind: "weekly", expires_at: at(now - H), checked_at: null },
    { left: 0, kind: "fable", expires_at: null, checked_at: null },
  ]);
});

const later = at(now + 2 * H);
for (const [first, second, expected] of [
  [null, later, later], [later, null, later], [null, null, null], [at(now + H), later, later],
] as const) {
  test(`tied limits after reset: ${first} and ${second}`, () => {
    const reading = { pct: 90, resets_at: at(now), observed_at: at(now - 1000), stale: false,
      windows: [first, second].map((resets_at, i) => ({ id: String(i), pct: 70, resets_at })) };
    const { labs } = usageSummary(base({ vendors: { codex: reading, cursor: reading } }));
    for (const lab of labs.slice(0, 2)) expect(lab).toMatchObject({ used_pct: 70, resets_at: expected, stale: false });
  });
}

test("tied limits in a pool keep the known reset", () => {
  const hand = { read_at: at(now), pools: { gemini: { weekly_left: 30, five_hour_left: 30, weekly_resets_at: later },
    other: { weekly_left: 90, five_hour_left: 90 } } };
  expect(usageSummary(base({ hand })).labs[2]).toMatchObject({ used_pct: 70, resets_at: later });
});

test("labs: live readings with fixed pool ids; a missing or stale reading is null, never 0", () => {
  const u = usageSummary(base({ vendors: {
    codex: { pct: 97, resets_at: at(now + 60 * H), observed_at: at(now - 120_000), stale: false },
    cursor: { pct: 59, resets_at: at(now + 30 * H), observed_at: at(now - 11 * 60_000), stale: true },
    antigravity: { pct: 40, resets_at: null, observed_at: at(now - 60_000), stale: false,
      windows: [{ id: "gemini", pct: 0, resets_at: null }, { id: "other", pct: 40, resets_at: at(now + 3 * H) },
        { id: "free text", pct: 1, resets_at: null }] },
  } }));
  expect(u.labs.map(l => l.id)).toEqual(["codex", "cursor", "antigravity", "kiro"]);
  expect(u.labs[0]).toEqual({ id: "codex", name: "Codex", used_pct: 97, resets_at: at(now + 60 * H), read_at: at(now - 120_000),
    stale: false, source: "live", pools: [] });
  expect(u.labs[1]).toMatchObject({ id: "cursor", used_pct: null, stale: true, source: null, read_at: at(now - 11 * 60_000) });
  // Windows without a 5h/7d name keep the pool value but fill neither named slot.
  expect(u.labs[2].pools).toEqual([{ id: "gemini", used_pct: 0, resets_at: null, weekly: { used_pct: null, resets_at: null }, five_hour: { used_pct: null, resets_at: null } },
    { id: "other", used_pct: 40, resets_at: at(now + 3 * H), weekly: { used_pct: null, resets_at: null }, five_hour: { used_pct: null, resets_at: null } }]);
  // Kiro is retired but keeps its fixed id, always null, so a client indexing the four ids keeps working.
  expect(u.labs[3]).toEqual({ id: "kiro", name: "Kiro", used_pct: null, resets_at: null, read_at: null, stale: true, source: null, pools: [], retired: true });
});

test("antigravity from the hand reading: used = 100 − left, each window lasting its own length", () => {
  const read = now - 2 * H;
  const hand = { read_at: at(read), pools: {
    gemini: { weekly_left: 100, five_hour_left: 20 },
    other: { weekly_left: 50, five_hour_left: 30, weekly_resets_at: at(read + 80 * H) } } };
  const fresh = usageSummary(base({ hand, vendors: { antigravity: { pct: null, stale: true } } })).labs[2];
  expect(fresh).toEqual({ id: "antigravity", name: "Antigravity", used_pct: 80, resets_at: null, read_at: at(read), stale: false, source: "hand",
    pools: [{ id: "gemini", used_pct: 80, resets_at: null,
        weekly: { used_pct: 0, resets_at: null }, five_hour: { used_pct: 80, resets_at: null } },
      { id: "other", used_pct: 70, resets_at: null,
        weekly: { used_pct: 50, resets_at: at(read + 80 * H) }, five_hour: { used_pct: 70, resets_at: null } }] });
  // Six hours after the reading, the five-hour windows have reset; the weekly figures still stand.
  const later = usageSummary(base({ now: read + 6 * H, hand })).labs[2];
  expect(later.pools).toEqual([{ id: "gemini", used_pct: 0, resets_at: null,
      weekly: { used_pct: 0, resets_at: null }, five_hour: { used_pct: null, resets_at: null } },
    { id: "other", used_pct: 50, resets_at: at(read + 80 * H),
      weekly: { used_pct: 50, resets_at: at(read + 80 * H) }, five_hour: { used_pct: null, resets_at: null } }]);
  expect(later).toMatchObject({ used_pct: 50, resets_at: at(read + 80 * H), stale: false });
  // A week on, the reading is stale; a live reading always wins over it.
  expect(usageSummary(base({ now: read + 7 * 24 * H, hand })).labs[2]).toMatchObject({ stale: true, source: "hand" });
  expect(usageSummary(base({ hand, vendors: { antigravity: { pct: 10, observed_at: at(now), stale: false } } })).labs[2])
    .toMatchObject({ used_pct: 10, source: "live" });
});

// R-261 #1: two accounts on one domain share a display label; rows join by identity, never by label.
test("accounts with the same label keep their own resets and run-out", () => {
  const u = usageSummary(base({
    accounts: [{ label: "example.test", key: "bob@example.test", credential: "cb" },
      { label: "example.test", key: "alice@example.test", credential: "ca" }],
    burn: [{ credential: "ca", weekly: { pace_24h: { run_out: at(now + 5 * H) } } },
      { credential: "cb", weekly: { pace_24h: { run_out: at(now + 9 * H) } } }],
    resets: (key: string) => (({ "alice@example.test": { left: 1, kind: "fable", confirmedByEtan: true },
      "bob@example.test": { left: 2, kind: "fable", confirmedByEtan: true } }) as any)[key],
  }));
  expect(u.claude!.map(c => [c.resets?.left, c.run_out_at])).toEqual([[2, at(now + 9 * H)], [1, at(now + 5 * H)]]);
  // An account with no identity gets no reset count rather than a neighbour's.
  expect(usageSummary(base({ accounts: [{ label: "x" }], resets: () => ({ left: 1, confirmedByEtan: true }) as any })).claude![0].resets).toBeNull();
});

// R-261 #2: a live pool past its own reset has not been read since.
test("a live pool past its reset reports no percentage", () => {
  const u = usageSummary(base({ vendors: { antigravity: { pct: 37, resets_at: at(now + 20 * H), observed_at: at(now - 120_000), stale: false,
    windows: [{ id: "gemini", pct: 91, resets_at: at(now - 60_000) }, { id: "other", pct: 37, resets_at: at(now + 20 * H) }] } } }));
  expect(u.labs[2].pools).toEqual([{ id: "gemini", used_pct: null, resets_at: at(now - 60_000), weekly: { used_pct: null, resets_at: null }, five_hour: { used_pct: null, resets_at: null } },
    { id: "other", used_pct: 37, resets_at: at(now + 20 * H), weekly: { used_pct: null, resets_at: null }, five_hour: { used_pct: null, resets_at: null } }]);
});

// R-261b: one clock. The snapshot reader judged the lab fresh a moment before a reset that `now` has passed.
test("a lab is re-judged at the response's clock: expired aggregates never read as current", () => {
  const pools = (g: string, o: string) => ({ antigravity: { pct: 91, resets_at: g, observed_at: at(now - 120_000), stale: false,
    windows: [{ id: "gemini", pct: 91, resets_at: g }, { id: "other", pct: 37, resets_at: o }] } });
  const one = usageSummary(base({ vendors: pools(at(now - 1), at(now + 20 * H)) })).labs[2];
  expect(one).toMatchObject({ used_pct: 37, resets_at: at(now + 20 * H), stale: false, source: "live" });
  // Both pools reset: no live value; the hand reading takes over when there is one, else stale and null.
  expect(usageSummary(base({ vendors: pools(at(now - 2), at(now - 1)) })).labs[2])
    .toMatchObject({ used_pct: null, stale: true, source: null });
  const hand = { read_at: at(now - H), pools: { gemini: { weekly_left: 100, five_hour_left: 100 },
    other: { weekly_left: 60, five_hour_left: 100 } } };
  expect(usageSummary(base({ hand, vendors: pools(at(now - 2), at(now - 1)) })).labs[2])
    .toMatchObject({ used_pct: 40, stale: false, source: "hand" });
  // A single meter past its reset is stale and null.
  expect(usageSummary(base({ vendors: { codex: { pct: 24, resets_at: at(now - 1), observed_at: at(now - 60_000), stale: false } } })).labs[0])
    .toMatchObject({ used_pct: null, stale: true, source: null, read_at: at(now - 60_000) });
});

// R-261 #3: an expired hand reading is unknown, never a current 0%.
test("a hand reading whose windows have all run out is null and stale", () => {
  const read = now - H;
  const pool = { weekly_left: 40, five_hour_left: 90, weekly_resets_at: at(now - 60_000), five_hour_resets_at: at(now - 60_000) };
  const gone = usageSummary(base({ hand: { read_at: at(read), pools: { gemini: pool, other: pool } } })).labs[2];
  expect(gone).toMatchObject({ used_pct: null, resets_at: null, stale: true, source: "hand",
    pools: [{ id: "gemini", used_pct: null, resets_at: null }, { id: "other", used_pct: null, resets_at: null }] });
  // One pool still current: the aggregate is that pool, not a synthetic zero.
  const half = usageSummary(base({ hand: { read_at: at(read), pools: { gemini: pool,
    other: { weekly_left: 70, five_hour_left: 100, weekly_resets_at: at(now + 50 * H) } } } })).labs[2];
  expect(half).toMatchObject({ used_pct: 30, resets_at: at(now + 50 * H), stale: false });
  expect(half.pools[0].used_pct).toBeNull();
});

const dir = mkdtempSync(tmpdir() + "/dash-usage-api-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("GET /api/usage: behind the login, read-only, no-store, the documented keys", async () => {
  const live = Date.now();
  const saved = { ...state(), mode: "partition", resets: { a: { left: 1, kind: "fable", expiresAt: at(live + 90 * 24 * H), confirmedByEtan: true } } };
  writeFileSync(dir + "/state.json", JSON.stringify(saved));
  const hub = fakeHub() as any;
  let catalogs = 0, failVendors = false;
  const catalog = hub.catalog;
  hub.catalog = async (id: string) => { catalogs++; return catalog(id); };
  const queries: string[] = [];
  const h = createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "s", hub,
    path: dir + "/state.json", events: dir + "/events.jsonl", m4: async () => ({ state: "missing", usage: null, fetched_at: null }),
    ch: { queryJSON: async (sql: string) => { queries.push(sql); return sql.includes("AS now") ? [{ now: live }] as any : []; } },
    vendors: async () => { if (failVendors) throw Error("private dependency detail"); return ({ observed_at: at(live), file_age_s: 1, limits: {} as any,
      vendors: { codex: { pct: 25, window: "7d", resets_at: at(live + 9 * H), observed_at: at(live - 60_000), stale: false } } } as any); },
    handReading: async () => null });
  const get = (login: string, method = "GET") => h(new Request("https://dash.test/api/usage",
    { method, headers: login ? { "Tailscale-User-Login": login } : {} }));
  expect((await get("")).status).toBe(403);
  expect((await get("stranger")).status).toBe(403);
  expect((await get("owner", "POST")).status).toBe(403);
  const r = await get("owner");
  expect(r.status).toBe(200);
  expect(r.headers.get("Cache-Control")).toBe("no-store");
  const body = await r.json();
  expect(Object.keys(body)).toEqual(["schema", "as_of", "claude", "routing", "labs"]);
  expect(body.claude.map((c: any) => c.account).sort()).toEqual(["a", "b"]);
  expect(body.claude.find((c: any) => c.account === "a").resets).toMatchObject({ left: 1, kind: "fable" });
  expect(body.routing.mode).toBe("partition");
  expect(body.labs[0]).toMatchObject({ id: "codex", used_pct: 25, source: "live" });
  // R-261 nit: a poll reads only the meters, the 24 h pace and the clock: no catalogs, history, agents or spend.
  expect(catalogs).toBe(0);
  expect(queries.length).toBeLessThanOrEqual(3);
  expect(queries.filter(q => /AS hour|spend|session_events/i.test(q))).toEqual([]);
  // R-261 #4: a failed read is a 503 with no dependency text, never the last body replayed as current.
  failVendors = true;
  const failed = await h(new Request("https://dash.test/api/usage", { headers: { "Tailscale-User-Login": "owner", "X-Tokenlayer-Refresh": "1" } }));
  expect(failed.status).toBe(503);
  expect(await failed.text()).toBe(JSON.stringify({ error: "Usage source unavailable" }));
});

// Dashboard v3 A: agy usage --json, read on the M1 every 10 minutes (docs/agy-quota.md).
test("antigravity from agy: both pools with their weekly and five-hour windows, source live", () => {
  const read = now - 4 * 60_000;
  const agy = { read_at: at(read), attempted_at: at(read), last_error: null, pools: [
    { id: "gemini" as const, label: "Gemini models", models: ["Gemini 4 Neon"],
      weekly: { left_pct: 72.62, refreshes_at: at(now + 150 * H) }, five_hour: { left_pct: 96.1, refreshes_at: at(now + 4 * H) } },
    { id: "other" as const, label: "Claude and GPT models", models: ["Claude Opus 5.5"],
      weekly: { left_pct: 50, refreshes_at: at(now + 67 * H) }, five_hour: { left_pct: 100, refreshes_at: null } }] };
  const hand = { read_at: at(now - 20 * H), pools: { gemini: { weekly_left: 100, five_hour_left: 100 }, other: { weekly_left: 50, five_hour_left: 100 } } };
  const ag: unknown = usageSummary(base({ agy, hand })).labs[2];
  expect(ag).toEqual({ id: "antigravity", name: "Antigravity", used_pct: 50, resets_at: at(now + 67 * H), read_at: at(read), stale: false, source: "live",
    pools: [
      { id: "gemini", used_pct: 27.38, resets_at: at(now + 150 * H),
        weekly: { used_pct: 27.38, resets_at: at(now + 150 * H) }, five_hour: { used_pct: 3.9, resets_at: at(now + 4 * H) } },
      { id: "other", used_pct: 50, resets_at: at(now + 67 * H),
        weekly: { used_pct: 50, resets_at: at(now + 67 * H) }, five_hour: { used_pct: 0, resets_at: null } }] });
  // A window past its refresh time has not been read since: null, and the pool falls back to its other window.
  const later = usageSummary(base({ now: now + 4 * H + 60_000, agy: { ...agy, read_at: at(now + 4 * H - 60_000) } })).labs[2];
  expect(later.pools[0]).toMatchObject({ used_pct: 27.38, five_hour: { used_pct: null } });
  // Older than 30 minutes: agy gives way to the hand reading.
  expect(usageSummary(base({ now: read + 31 * 60_000, agy, hand })).labs[2]).toMatchObject({ source: "hand" });
});

// Dashboard v3 A2: a pool whose weekly limit is used up has no five-hour limit until the weekly one refreshes.
test("antigravity from agy: a used-up weekly limit gives the pool 100 used and a five-hour window that says it is off", () => {
  const read = now - 4 * 60_000;
  const agy = { read_at: at(read), attempted_at: at(read), last_error: null, pools: [
    { id: "gemini" as const, label: "Gemini models", models: [],
      weekly: { left_pct: 48.43, refreshes_at: at(now + 147 * H) }, five_hour: { left_pct: 0, refreshes_at: at(now + 2 * H) } },
    { id: "other" as const, label: "Claude and GPT models", models: [],
      weekly: { left_pct: 0, refreshes_at: at(now + 64 * H) }, five_hour: { left_pct: null, refreshes_at: null, off: "weekly" as const } }] };
  const ag: unknown = usageSummary(base({ agy })).labs[2];
  expect(ag).toEqual({ id: "antigravity", name: "Antigravity", used_pct: 100, resets_at: at(now + 2 * H), read_at: at(read), stale: false, source: "live",
    pools: [
      { id: "gemini", used_pct: 100, resets_at: at(now + 2 * H),
        weekly: { used_pct: 51.57, resets_at: at(now + 147 * H) }, five_hour: { used_pct: 100, resets_at: at(now + 2 * H) } },
      { id: "other", used_pct: 100, resets_at: at(now + 64 * H),
        weekly: { used_pct: 100, resets_at: at(now + 64 * H) }, five_hour: { used_pct: null, resets_at: null, off: "weekly" } }] });
  // Once the weekly limit's refresh time has passed, neither window is known until the next read, and nothing says "off".
  const after = usageSummary(base({ now: now + 64 * H + 60_000, agy: { ...agy, read_at: at(now + 64 * H - 60_000) } })).labs[2];
  expect(after.pools[1]).toEqual({ id: "other", used_pct: null, resets_at: null,
    weekly: { used_pct: null, resets_at: at(now + 64 * H) }, five_hour: { used_pct: null, resets_at: null } });
});

test("Antigravity keeps the other numeric window when the weekly meter is unreported", () => {
  const read = at(now - 60_000);
  const agy = { read_at: read, attempted_at: read, last_error: null, pools: [{
    id: "other" as const, label: "Claude and GPT models", models: [],
    weekly: { left_pct: null, refreshes_at: null }, five_hour: { left_pct: 0, refreshes_at: null },
  }] };
  expect(usageSummary(base({ agy })).labs[2]).toMatchObject({ source: "live", used_pct: 100, pools: [{
    id: "other", weekly: { used_pct: null, resets_at: null }, five_hour: { used_pct: 100, resets_at: null },
  }] });
});

// Review #302 B3: the transfer now carries both of a pool's windows (binding first). Through the real writer, envelope
// and snapshot reader, /api/usage keeps one row per fixed pool id with the binding value, and exposes both windows.
test("both-window transfer reaches /api/usage as one row per pool, for new and old writers", async () => {
  const { vendorReading } = await import("../../src/usage/vendors");
  const { envelope, poolWindows } = await import("../../src/usage/vendor-transfer");
  const { readVendorSnapshot } = await import("../../src/dashboard/vendors");
  const w = (id: string, pct: number, mins: number, h: number) => ({ id, kind: mins === 300 ? "session" : "weekly",
    usedPercent: pct, windowDurationMins: mins, resetsAt: at(now + h * H) });
  const cache = { driver: "antigravity", instanceId: "antigravity", usageLimits: { checkedAt: at(now - 30_000), windows: [
    w("gemini-weekly", 80, 10080, 50), w("gemini-5h", 20, 300, 3), w("3p-weekly", 10, 10080, 90), w("3p-5h", 90, 300, 2)] } };
  const reading = vendorReading(cache, now);
  const summary = async (antigravity: unknown) => {
    const sent = JSON.stringify(envelope({ antigravity }, now));
    const snap = await readVendorSnapshot(async () => ({ text: sent, mtimeMs: now }), now);
    return usageSummary(base({ vendors: (snap as { vendors: UsageInput["vendors"] }).vendors })).labs[2];
  };
  const fresh = await summary(reading);
  expect(fresh.pools.map(p => p.id)).toEqual(["gemini", "other"]);
  expect(fresh.pools).toEqual([
    { id: "gemini", used_pct: 80, resets_at: at(now + 50 * H), weekly: { used_pct: 80, resets_at: at(now + 50 * H) }, five_hour: { used_pct: 20, resets_at: at(now + 3 * H) } },
    { id: "other", used_pct: 90, resets_at: at(now + 2 * H), weekly: { used_pct: 10, resets_at: at(now + 90 * H) }, five_hour: { used_pct: 90, resets_at: at(now + 2 * H) } }]);
  expect(fresh).toMatchObject({ used_pct: 90, source: "live", stale: false });
  // An older writer sent only the binding window per pool: same ids and values, the missing sibling is null.
  const old = await summary({ ...reading, windows: poolWindows(reading.windows) });
  expect(old.pools.map(p => [p.id, p.used_pct, p.resets_at])).toEqual(fresh.pools.map(p => [p.id, p.used_pct, p.resets_at]));
  expect(old.pools[0]).toMatchObject({ five_hour: { used_pct: null, resets_at: null } });
});

// One age rule, judged at the answer's own clock (`as_of`): the snapshot's `stale` flag was set earlier, when the snapshot
// was taken, and a collector that stops leaves it standing. Codex runs beside Antigravity as the control.
test("GET /api/usage: a transfer reading is current from 60 s ahead to 600 s old at as_of, for Codex and Antigravity alike", async () => {
  const { envelope } = await import("../../src/usage/vendor-transfer");
  const { readVendorSnapshot } = await import("../../src/dashboard/vendors");
  writeFileSync(dir + "/age.json", JSON.stringify(state()));
  const labs = async (readAt: number, takenAt: number, over: { hand?: UsageInput["hand"]; agy?: UsageInput["agy"]; bare?: boolean } = {}) => {
    const row = (id: string, window: string) => ({ pct: 83, window, resets_at: at(now + 4 * H), observed_at: at(readAt), stale: false,
      windows: [{ id, pct: 83, resets_at: at(now + 4 * H), window }] });
    const snapshot = await readVendorSnapshot(async () => ({ mtimeMs: takenAt,
      text: JSON.stringify(envelope({ codex: row("primary", "5h"), antigravity: row("gemini", "5h") }, takenAt)) }), takenAt);
    if ("error" in snapshot) throw Error(snapshot.error);
    // Taken while the reading was current, so the flag the answer must not trust says so.
    expect([snapshot.vendors.codex.stale, snapshot.vendors.antigravity.stale]).toEqual([false, false]);
    if (over.bare) (snapshot.vendors.antigravity as any).windows = undefined;
    const h = createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "s", hub: fakeHub() as any,
      path: dir + "/age.json", events: dir + "/events.jsonl", m4: async () => ({ state: "missing", usage: null, fetched_at: null }),
      ch: { queryJSON: async (sql: string) => sql.includes("AS now") ? [{ now }] as any : [] },
      vendorSnapshot: async () => snapshot, handReading: async () => over.hand ?? null, agyQuota: async () => over.agy ?? null });
    const r = await h(new Request("https://dash.test/api/usage", { headers: { "Tailscale-User-Login": "owner" } }));
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.as_of).toBe(at(now));
    return { codex: body.labs[0], antigravity: body.labs[2] };
  };
  const seen = [];
  for (const age of [-61, -60, 599, 600, 601, 959]) {
    const readAt = now - age * 1000;
    const { codex, antigravity } = await labs(readAt, age < 0 ? readAt : readAt + 599_000);
    seen.push([age, codex.used_pct, antigravity.used_pct, antigravity.stale, antigravity.source, antigravity.pools.length]);
    expect(antigravity.read_at).toBe(at(readAt)); // the reading's time stays, so a client can still say how old it is
  }
  expect(seen).toEqual([
    [-61, null, null, true, null, 0], [-60, 83, 83, false, "live", 1],
    [599, 83, 83, false, "live", 1], [600, 83, 83, false, "live", 1],
    [601, null, null, true, null, 0], [959, null, null, true, null, 0],
  ]);
  const old = now - 601_000, taken = old + 599_000;
  // A transfer without pool windows follows the same rule.
  expect((await labs(old, taken, { bare: true })).antigravity).toMatchObject({ used_pct: null, stale: true, source: null });
  // The hand reading and agy's own file keep their own, longer rules.
  const hand = { read_at: at(now - 2 * H), pools: { gemini: { weekly_left: 60, five_hour_left: 90 }, other: { weekly_left: 80, five_hour_left: 90 } } };
  expect((await labs(old, taken, { hand })).antigravity).toMatchObject({ used_pct: 40, stale: false, source: "hand", read_at: hand.read_at });
  const agy = (age: number) => ({ read_at: at(now - age), attempted_at: at(now - age), last_error: null, pools: [{ id: "gemini" as const,
    label: "Gemini models", models: [], weekly: { left_pct: 70, refreshes_at: at(now + 90 * H) }, five_hour: { left_pct: 88, refreshes_at: at(now + 3 * H) } }] });
  expect((await labs(old, taken, { agy: agy(30 * 60_000) })).antigravity).toMatchObject({ used_pct: 30, stale: false, source: "live" });
  expect((await labs(old, taken, { agy: agy(30 * 60_000 + 1) })).antigravity).toMatchObject({ used_pct: null, stale: true, source: null });
});
