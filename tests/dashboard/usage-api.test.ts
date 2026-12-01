import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fakeHub, state } from "../fable/fixtures";
import { createHandler } from "../../src/dashboard/server";
import { usageSummary, type UsageInput } from "../../src/dashboard/usage-api";

const now = Date.now();
const H = 3_600_000;
const at = (ms: number) => new Date(ms).toISOString();
const base = (over: Partial<UsageInput> = {}): UsageInput => ({ now, accounts: null, burn: null, resets: new Map(),
  routing: null, vendors: null, hand: null, ...over });

test("claude rows: used percentages, roles, run-out and only current meters", () => {
  const u = usageSummary(base({
    accounts: [
      { label: "alpha.test", role: "fable", weekly: { pct: 90, reset_at: at(now + 80 * H), observed_at: at(now - 60_000), state: "fresh" },
        fable: { pct: 77, reset_at: at(now + 80 * H), observed_at: at(now - 60_000), state: "held" } },
      { label: "beta.test", role: "other", weekly: { pct: 65, reset_at: at(now + 100 * H), observed_at: at(now - 9 * H), state: "stale" },
        fable: undefined },
    ],
    burn: [{ label: "alpha.test", weekly: { pace_24h: { empty_at: at(now + 26 * H) } } }],
    routing: { mode: "partition", applied: "ON" },
  }));
  expect(u.schema).toBe(1);
  expect(u.as_of).toBe(at(now));
  expect(u.claude).toEqual([
    { account: "alpha.test", role: "fable-first",
      weekly: { used_pct: 90, resets_at: at(now + 80 * H), read_at: at(now - 60_000), stale: false },
      fable: { used_pct: 77, resets_at: at(now + 80 * H), read_at: at(now - 60_000), stale: false },
      run_out_at: at(now + 26 * H), resets: null },
    // A stale reading keeps its read time but never offers its old percentage as current.
    { account: "beta.test", role: "other-first",
      weekly: { used_pct: null, resets_at: at(now + 100 * H), read_at: at(now - 9 * H), stale: true },
      fable: { used_pct: null, resets_at: null, read_at: null, stale: true },
      run_out_at: null, resets: null },
  ]);
  expect(u.routing).toEqual({ mode: "partition", applied: "ON" });
});

test("resets: a confirmed count is a fact; unconfirmed is null, never a guess; expired is 0", () => {
  const acc = (label: string) => ({ label, role: "fable", weekly: undefined, fable: undefined });
  const u = usageSummary(base({
    accounts: [acc("a"), acc("b"), acc("c"), acc("d")],
    resets: new Map([
      ["a", { left: 1, kind: "fable", expiresAt: at(now + 90 * 24 * H), confirmedByEtan: true, checkedAt: at(now - 120_000) }],
      ["b", { left: 2, confirmedByEtan: false }],
      ["c", { left: 1, kind: "weekly", expiresAt: at(now - H), confirmedByEtan: true }],
      ["d", { left: null, confirmedByEtan: false, confirmedZero: true, kind: "fable" }],
    ] as any),
  }));
  expect(u.claude!.map(c => c.resets)).toEqual([
    { left: 1, kind: "fable", expires_at: at(now + 90 * 24 * H), checked_at: at(now - 120_000) },
    { left: null, kind: "unknown", expires_at: null, checked_at: null },
    { left: 0, kind: "weekly", expires_at: at(now - H), checked_at: null },
    { left: 0, kind: "fable", expires_at: null, checked_at: null },
  ]);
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
  expect(u.labs[0]).toEqual({ id: "codex", used_pct: 97, resets_at: at(now + 60 * H), read_at: at(now - 120_000),
    stale: false, source: "live", pools: [] });
  expect(u.labs[1]).toMatchObject({ id: "cursor", used_pct: null, stale: true, source: null, read_at: at(now - 11 * 60_000) });
  expect(u.labs[2].pools).toEqual([{ id: "gemini", used_pct: 0, resets_at: null }, { id: "other", used_pct: 40, resets_at: at(now + 3 * H) }]);
  expect(u.labs[3]).toEqual({ id: "kiro", used_pct: null, resets_at: null, read_at: null, stale: true, source: null, pools: [] });
});

test("antigravity from the hand reading: used = 100 − left, each window lasting its own length", () => {
  const read = now - 2 * H;
  const hand = { read_at: at(read), pools: {
    gemini: { weekly_left: 100, five_hour_left: 20 },
    other: { weekly_left: 50, five_hour_left: 30, weekly_resets_at: at(read + 80 * H) } } };
  const fresh = usageSummary(base({ hand, vendors: { antigravity: { pct: null, stale: true } } })).labs[2];
  expect(fresh).toEqual({ id: "antigravity", used_pct: 80, resets_at: null, read_at: at(read), stale: false, source: "hand",
    pools: [{ id: "gemini", used_pct: 80, resets_at: null }, { id: "other", used_pct: 70, resets_at: null }] });
  // Six hours after the reading, the five-hour windows have reset; the weekly figures still stand.
  const later = usageSummary(base({ now: read + 6 * H, hand })).labs[2];
  expect(later.pools).toEqual([{ id: "gemini", used_pct: 0, resets_at: null },
    { id: "other", used_pct: 50, resets_at: at(read + 80 * H) }]);
  expect(later).toMatchObject({ used_pct: 50, resets_at: at(read + 80 * H), stale: false });
  // A week on, the reading is stale; a live reading always wins over it.
  expect(usageSummary(base({ now: read + 7 * 24 * H, hand })).labs[2]).toMatchObject({ stale: true, source: "hand" });
  expect(usageSummary(base({ hand, vendors: { antigravity: { pct: 10, observed_at: at(now), stale: false } } })).labs[2])
    .toMatchObject({ used_pct: 10, source: "live" });
});

const dir = mkdtempSync(tmpdir() + "/dash-usage-api-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("GET /api/usage: behind the login, read-only, no-store, the documented keys", async () => {
  const live = Date.now();
  const saved = { ...state(), mode: "partition", resets: { a: { left: 1, kind: "fable", expiresAt: at(live + 90 * 24 * H), confirmedByEtan: true } } };
  writeFileSync(dir + "/state.json", JSON.stringify(saved));
  const h = createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "s", hub: fakeHub() as any,
    path: dir + "/state.json", events: dir + "/events.jsonl", m4: async () => ({ state: "missing", usage: null, fetched_at: null }),
    ch: { queryJSON: async (sql: string) => sql.includes("AS now") ? [{ now: live }] as any : [] },
    vendors: async () => ({ observed_at: at(live), file_age_s: 1, limits: {} as any,
      vendors: { codex: { pct: 25, window: "7d", resets_at: at(live + 9 * H), observed_at: at(live - 60_000), stale: false } } } as any),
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
});
