// Invented readings for the Usage limits page, one scene per state of the design, served by the real handler: its own SQL
// readers, forecast and account names run, only the store, the hub and the vendor snapshot are made up. Every time is
// relative to `now`, so a picture taken with a fixed clock always looks the same.
import { page } from "../../../src/dashboard/page";
import { createHandler } from "../../../src/dashboard/server";
import { labelHash } from "../../../src/lib/hash";
import type { Collected } from "../../../src/dashboard/vendor-history";
import type { AgyRefresh } from "../../../src/usage/agy-quota";
import { fakeHub, observed } from "../../fable/fixtures";

const H = 3_600_000, WEEK = 168 * H, MIN = 60_000;
/** Left now, hours to the next reset (null: the vendor names none), what was left just before the last reset, and how
 * long ago an empty meter reached its end. Below 0, `before` says that those weeks were empty before their reset. */
export type Meter = { left: number; reset: number | null; before: number; dry?: number;
  /** How the running week goes: above 1 it gets busier, below 1 quieter. */ way?: number; /** Hours between resets, a week if not said. */ every?: number };
type Scene = { a: Meter; b: Meter; fableA: Meter; fableB: Meter; codex: Meter; grok: Meter; gemini: Meter; other: Meter; short: Meter };
const meter = (left: number, reset: number | null, before = 20, dry?: number): Meter => ({ left, reset, before, dry });
const usual: Scene = { a: meter(14, 35.3, 4), b: meter(52, 107, 31), fableA: meter(48, 35.3, 27), fableB: meter(83, 107, 52),
  codex: meter(37, 58.7, 12), grok: meter(74, 81.2, 41), gemini: meter(58, 47, 33), other: meter(71, 26.5, 44), short: meter(63, 2.4) };
export const SCENES = {
  usual,
  /** Both Claude accounts, Codex and Gemini's five hours are used up. */
  empty: { ...usual, a: meter(0, 11, 3, 5), b: meter(0, 59, 18, 2), fableA: meter(26, 11, 27), fableB: meter(64, 59), codex: meter(0, 20.4, 0, 9),
    short: meter(0, 1.6, 20, 0.4) },
  /** So little is used that nothing runs out before the ruler ends. */
  never: { ...usual, a: meter(96, 35.3, 93), b: meter(97, 107, 92), fableA: meter(99, 35.3, 98), fableB: meter(98, 107, 97),
    codex: meter(97, 58.7, 91), grok: meter(98, 81.2, 95), gemini: meter(97, 47, 94), other: meter(99, 26.5, 97) },
  /** Of late he uses more than on average: the average lasts longer, or lasts. */
  busy: { ...usual, a: meter(48, 133, -60), b: meter(96, 158, -45), fableA: meter(88, 133, 35), fableB: meter(99, 158, 40),
    codex: meter(62, 140, -40), gemini: meter(40, 100, 80), other: meter(50, 120, -30) },
  /** The last day was much like an average one: both lines end close together, in either order. */
  close: { ...usual, a: meter(30, 100, -60), b: meter(60, 130, -45), codex: meter(30, 70, -60), gemini: meter(22, 60, -20), grok: meter(16, 70, -30), other: meter(64, 100, -70) },
  /** A quiet day after a busy week, as every weekend: what lasts at today's pace runs out at the average one. Grok counts by
   * the month and has 20 days to go, further than the ruler. */
  weekend: { ...usual, a: { ...meter(45, 90, -60), way: 0.2 }, b: { ...meter(50, 110, -45), way: 0.2 }, fableA: { ...meter(60, 90, 10), way: 0.2 }, fableB: { ...meter(70, 110, 20), way: 0.2 },
    codex: { ...meter(35, 70, -60), way: 0.2 }, gemini: { ...meter(30, 60, -40), way: 0.2 }, other: { ...meter(45, 80, -50), way: 0.2 }, grok: { ...meter(85, 480, 60), every: 720 } },
  /** Claude b and Antigravity were never read, Grok names no reset. */
  unknown: { ...usual, grok: meter(74, null) },
  // Two accounts as ever, and a third one that is switched on and was never read.
  third: usual,
} satisfies Record<string, Scene>;
export type SceneName = keyof typeof SCENES;

const israel = (t: number, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hourCycle: "h23", ...o }).format(t);
const hourAt = (t: number) => Number(israel(t, { hour: "2-digit" }));
/** A fixed point to say weekdays and hours from: the last Saturday, 17:00 in Israel, with no clock change in the page's two weeks. */
export const SATURDAY = (() => {
  let t = Math.floor(Date.now() / H) * H;
  while (israel(t, { weekday: "short" }) !== "Sat" || hourAt(t) !== 17 || hourAt(t - 7 * 24 * H) !== 17 || hourAt(t + 14 * 24 * H) !== 17) t -= H;
  return t;
})();

export const EMAILS = { a: "north@harbor.example", b: "south@lantern.example", c: "east@mill.example", codex: "north@harbor.example", cursor: "west@quarry.example" };
/** The week's use, heavier by day than by night, as a share of the use between two times. */
const used = (from: number, at: number) => { const f = (t: number) => t + 3 * H * Math.sin((t % (24 * H)) / (24 * H) * 2 * Math.PI); return f(at) - f(from); };
export function readings(m: Meter, now: number, every = 20 * MIN, week = (m.every ?? 168) * H, depth = WEEK) {
  const last = m.reset === null ? now - WEEK : now + m.reset * H - week, stop = m.dry === undefined ? now : now - m.dry * H, rows = [];
  // An empty meter is not read again: the hub sends that account nothing until it is back.
  for (let at = now - 40_000; at > now - depth; at -= every) {
    if (at > stop + every) continue;
    // Whole weeks ago, each used up to another level; below 0 it was empty before its reset.
    const ago = Math.max(0, Math.ceil((last - at) / week)), end = last - (ago - 1) * week, before = m.before + ([0, 0, -45, 24, -12][ago] ?? 0);
    const left = ago ? before + (100 - before) * (1 - used(end - week, at) / used(end - week, end))
      : 100 - (100 - m.left) * Math.min(1, used(last, at) / used(last, stop)) ** (m.way ?? 1.7);
    rows.push({ at, left: Math.round(Math.max(0, Math.min(100, left))), reset: m.reset === null ? null : end });
  }
  return rows.reverse();
}
/** How many days back each source has readings: the store keeps Claude's, the vendors' go after 30 days, and agy came late. */
export const DEPTH = { claude: 33, vendor: 30, antigravity: 17 };

export type Options = { scene?: SceneName; now?: () => number; origin?: string; page?: typeof page; createHandler?: typeof createHandler;
  /** Runs before each store read, so a test can hold it back or fail it. */
  before?: (sql: string) => void | Promise<void>; refresh?: () => Promise<AgyRefresh>;
  collect?: () => Promise<Collected>; collectLimit?: number; silent?: () => boolean; averageWeek?: boolean;
  apiCredits?: NonNullable<Parameters<typeof createHandler>[0]>["apiCredits"] }; // `silent`: the hub does not answer
/** The dashboard over one scene. `scene` can be changed between reads: the next build of the answer sees the new one. */
export function limitsDashboard(o: Options = {}) {
  // The store's last reading is the one the snapshot shows, so what is asked for together is dated by one clock reading.
  const real = o.now ?? Date.now;
  let last = 0, agyRead: string | null = null;
  const clock = () => { const t = real(); return last = t >= last && t - last < 500 ? last : t; };
  // `unread`: the store cannot say yet since when it has readings. `codexShort`: Codex's last three hours are of its 5-hour window.
  const state = { scene: o.scene ?? "usual" as SceneName, collected: 0, unread: false, codexShort: false, emails: { ...EMAILS } as Record<keyof typeof EMAILS, string> };
  const iso = (t: number) => new Date(t).toISOString();
  const scene = () => SCENES[state.scene] as Scene;
  const missing = (id: string) => id === "c" || state.scene === "unknown" && (id === "b" || id.startsWith("antigravity"));
  const claude = (now: number, days?: number) => Object.entries({ a: ["a", "b"], fable: ["fableA", "fableB"] } as const).flatMap(([m, keys]) => keys.flatMap((key, i) =>
    missing("ab"[i]!) ? [] : readings(scene()[key], now, undefined, undefined, days && days * 24 * H).map((r) => ({ credential: labelHash("ab"[i]!), meter: m === "fable" ? m : "weekly", at: r.at,
      u: (100 - r.left) / 100, reset: r.reset, available: r.at }))));
  const vendors = (now: number, back = false) => ([["codex", "codex", "7d"], ["cursor", "grok", "30d"], ["antigravity-gemini-weekly", "gemini", "7d"],
    ["antigravity-other-weekly", "other", "7d"], ["antigravity-gemini-5h", "short", "5h"]] as const).flatMap(([vendor, key, window]) => missing(vendor) ? []
    : readings(scene()[key], now, ...(window === "5h" ? [20 * MIN, 5 * H] as const
      : [undefined, undefined, back ? DEPTH[vendor.startsWith("antigravity") ? "antigravity" : "vendor"] * 24 * H : undefined] as const)).filter((r) => window !== "5h" || r.at > now - 3 * H)
      .map((r) => ({ vendor, window: vendor === "codex" && state.codexShort && r.at > now - 3 * H ? "5h" : window, at: r.at, pct: 100 - r.left, reset: r.reset })));
  const hub = { ...fakeHub(), observations: async () => o.silent?.() ? Promise.reject(Error("Hub unavailable")) : ([...["a", "b"] as const, ...(state.scene === "third" ? ["c"] as const : [])]).map((id) => {
    const now = clock(), m = scene()[id === "a" ? "a" : "b"], f = scene()[id === "a" ? "fableA" : "fableB"], base = observed(id);
    const quota = missing(id) ? undefined : { observed_at: iso(now - 40_000), signals: {
      "Anthropic-Ratelimit-Unified-7d-Utilization": String(1 - m.left / 100), "Anthropic-Ratelimit-Unified-7d-Status": m.left ? "allowed" : "rejected",
      "Anthropic-Ratelimit-Unified-7d-Reset": String((now + m.reset! * H) / 1000),
      "Anthropic-Ratelimit-Unified-7d_oi-Utilization": String(1 - f.left / 100), "Anthropic-Ratelimit-Unified-7d_oi-Status": "allowed",
      "Anthropic-Ratelimit-Unified-7d_oi-Reset": String((now + f.reset! * H) / 1000) } };
    return { ...base, email: state.emails[id], quota, model_quotas: { "claude-fable-5-2": quota } };
  }) };
  const handles = { codex: "c".repeat(32), cursor: "d".repeat(32) };
  const snapshot = async () => {
    const now = clock(), row = (m: Meter, handle: string, window: string, windows: object[] = []) => ({ pct: 100 - m.left, observed_at: iso(readings(m, now).at(-1)!.at),
      resets_at: m.reset === null ? null : iso(now + m.reset * H), window, stale: false, account_handle: handle, windows });
    const plan = (id: string, pct: number) => ({ id, pct, resets_at: iso(now + 81.2 * H), window: "30d" });
    return { observed_at: iso(now), vendors: { codex: row(scene().codex, handles.codex, "7d"),
      cursor: row(scene().grok, handles.cursor, "30d", [plan("totalPercentUsed", 26), plan("autoPercentUsed", 19), plan("apiPercentUsed", 65)]),
      antigravity: row(scene().gemini, "", "7d") } } as any;
  };
  const handler = (o.createHandler ?? createHandler)({
    logins: ["fixture"], origin: o.origin ?? "https://dash.test", secret: "fixture", page: o.page ?? page, path: "/nonexistent-limits/state.json", averageWeek: o.averageWeek, apiCredits: o.apiCredits,
    hub: hub as any, vendorSnapshot: snapshot, t3Threads: () => null, handReading: async () => null, agyQuota: async () => null,
    vendorIdentity: async (provider) => EMAILS[provider as "codex" | "cursor"],
    m4: async () => ({ state: "missing", usage: null, fetched_at: null }), collectLimit: o.collectLimit,
    collectVendors: o.collect ?? (async () => { state.collected++; return { agy: agyRead }; }),
    agyRefresh: o.refresh ?? (async () => ({ provider: "antigravity", outcome: "read", joined: null, requested_at: iso(clock()), attempted_at: iso(clock()),
      read_at: agyRead = iso(clock()), error: null })),
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      await o.before?.(sql);
      // The weekly readings only: every other question of the dashboard gets an empty table.
      // A question that ends with a day is one for earlier weeks: it gets the rows of its own days, however far they go back.
      const [since, until] = [...sql.matchAll(/fromUnixTimestamp64Milli\((\d+)\)/g)].map((m) => Number(m[1])) as [number, number];
      const back = until % (24 * H) === 0 && until <= clock(), asked = (r: { at: number }) => !back || r.at >= since && r.at < until;
      if (/ORDER BY credential, meter, at/.test(sql)) return claude(clock(), back ? DEPTH.claude : undefined).filter(asked) as T[];
      if (/ORDER BY vendor, window, at/.test(sql)) return vendors(clock(), back).filter(asked) as T[];
      if (/min\((ts|observed_at)\)\) AS at/.test(sql)) {
        if (state.unread) return [];
        if (sql.includes("proxy_usage")) {
          const first = new Map<string, { id: string; at: number; weekly_at: number | null }>();
          for (const { credential: id, meter, at } of claude(clock(), DEPTH.claude)) {
            const row = first.get(id) ?? { id, at, weekly_at: null };
            row.at = Math.min(row.at, at);
            if (meter === "weekly") row.weekly_at = Math.min(row.weekly_at ?? Infinity, at);
            first.set(id, row);
          }
          return [...first.values()] as T[];
        }
        const first = new Map<string, number>();
        for (const { vendor, at } of vendors(clock(), true))
          first.set(vendor, Math.min(first.get(vendor) ?? Infinity, at));
        return [...first].map(([id, at]) => ({ id, at })) as T[];
      }
      // Only the page of before asks these two: its history by the hour and its pace over the last hours (docs/proof/usage-limits-page).
      if (sql.includes("AS fu,")) {
        const rows = claude(clock()), hour = (r: { at: number }) => Math.floor(r.at / H) * H, fable = rows.filter((r) => r.meter === "fable");
        return rows.filter((r) => r.meter === "weekly").map((r) => ({ credential: r.credential, hour: hour(r), requests: 9, reset: r.reset! / 1000, u: r.u,
          fu: fable.find((q) => q.credential === r.credential && q.at === r.at)?.u ?? null, read_at: r.at })) as T[];
      }
      if (/INTERVAL (3|24) HOUR/.test(sql) && sql.includes("ARRAY JOIN [('weekly'")) {
        const hours = sql.includes("INTERVAL 3 HOUR") ? 3 : 24, now = clock();
        return claude(now).filter((r) => r.at > now - hours * H).map((r) => ({ credential: r.credential, window: r.meter, at: r.at, u: r.u, reset: r.reset! / 1000 })) as T[];
      }
      return [];
    } } });
  const ask = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Tailscale-User-Login", "fixture");
    return handler(new Request(new URL(path, o.origin ?? "https://dash.test"), { ...init, headers }));
  };
  return { state, ask, handler };
}
