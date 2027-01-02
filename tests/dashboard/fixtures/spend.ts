// An invented daily history for the Spend page, one scene per state of the design, served by the real handler: its own
// days, splits, prices and lateness run, only the store is made up. The store here answers the spend questions from a list
// of usage_daily rows, the way ClickHouse does (tests/integration/spend-page.it.test.ts holds the real SQL to the same
// numbers). Names and sizes are invented and always the same for the same day.
import { page } from "../../../src/dashboard/page";
import { createHandler } from "../../../src/dashboard/server";
import { addDays, bucketOf } from "../../../src/dashboard/spend";
import { israelDay, israelDayStartUtcMs } from "../../../src/usage-daily/types";
import { fakeHub } from "../../fable/fixtures";
import { SATURDAY } from "./limits";

const MIN = 60_000, DAY = 24 * 60 * MIN, M = 1e6;
export { SATURDAY };
export type Usage = { day: string; project: string; client: string; harness: string; model: string; input: number; output: number; cache_read: number; cache_write: number };
export type Heard = Record<"m1" | "m4", number | null>;
export const LONG_NAME = "a-project-with-a-name-so-long-that-no-column-on-any-screen-can-hold-all-of-it-in-one-line";
type Scene = { days?: number; late?: "m1" | "m4"; quiet?: number; one?: boolean; none?: boolean; idle?: boolean };
export const SCENES = {
  usual: {},
  /** The M1 went quiet yesterday. */
  late: { late: "m1" },
  /** Records from the Wednesday of this week on. */
  young: { days: 3 },
  /** Nothing was ever recorded. */
  none: { none: true },
  /** Nothing was used this week, and both Macs answer. */
  idle: { idle: true },
  /** One project only. */
  one: { one: true },
  /** Nothing has changed for nine hours. */
  still: { quiet: 9 * 60 * MIN },
} satisfies Record<string, Scene>;
export type SceneName = keyof typeof SCENES;

const PROJECTS: readonly (readonly [string, number])[] = [["harbour", 9], ["lighthouse", 6.5], ["orchard", 5], ["windmill", 3.4], [LONG_NAME, 2.6], ["ferry", 1.9], ["quarry", 1.4],
  ["(other)", 0.9], ["", 0.7], ["tideline", 0.5], ["saltworks", 0.3], ["beacon", 0.2], ["rowboat", 0.14], ["anchor", 0.1], ["pebble", 0.05], ["driftwood", 0.02]];
const dice = (seed: number) => () => { seed = Math.imul(seed ^ seed >>> 15, seed | 1); seed ^= seed + Math.imul(seed ^ seed >>> 7, seed | 61); return ((seed ^ seed >>> 14) >>> 0) / 2 ** 32; };
export const usage = (day: string, project: string, client: string, model: string, cache_read: number, more: Partial<Usage> = {}): Usage =>
  ({ day, project, client, harness: /codex/.test(client) ? "codex" : client === "agy" ? "antigravity" : "claude", model, input: 0, output: 0, cache_write: 0, cache_read, ...more });
/** One day's rows. `part`: how much of the day is over. */
function dayRows(day: string, back: number, part: number, projects = PROJECTS): Usage[] {
  const out: Usage[] = [], sat = new Date(day + "T12:00:00Z").getUTCDay() === 6;
  projects.forEach(([project, weight], i) => {
    const roll = dice(Date.parse(day) / DAY * 97 + i * 13 + 5);
    for (let n = 0; n < 5; n++) roll();
    const size = weight * (0.35 + roll() * 1.5) * (sat ? 0.45 : 1) * Math.exp(-back / 70) * part;
    if (weight < 0.3 && roll() > 0.4) return;
    const add = (client: string, model: string, share: number) => { const n = Math.round(size * share * 26 * M); if (n > 0) out.push(usage(day, project, client, model, Math.round(n * 0.94), { input: Math.round(n * 0.012), output: Math.round(n * 0.008), cache_write: /codex/.test(client) ? 0 : Math.round(n * 0.04) })); };
    add("t3-stamped", "claude-opus-5-5", 1.6 * roll());
    add("claude-code", back > 20 ? "claude-opus-5" : "claude-opus-5-5", 0.8 * roll());
    add("codex-cli", "gpt-6.1-sol", 1.1 * roll());
    if (i % 3 === 0) add("codex-desktop", "gpt-5.6-sol", 0.5 * roll());
    if (i % 3 === 1) add("claude-code-scripted", "claude-haiku-5-5", 0.35 * roll());
    if (i % 4 === 0) add("claude-code", "claude-sonnet-5", 0.25 * roll());
    if (i % 5 === 2) add("agy", "", 0.12 * roll()); // no model id, so no price
    if (project === "orchard") add("codex-cli", "gpt-reserve", 0.2 * roll()); // a model without a known price
  });
  return out;
}
/** `days` of history ending today: smaller the further back. */
export function history(today: string, days = 200, part = 0.7, projects = PROJECTS) {
  return Array.from({ length: days }, (_, back) => dayRows(addDays(today, -back), back, back ? 1 : part, projects)).flat();
}

const wallHour = new Intl.DateTimeFormat("en", { timeZone: "Asia/Jerusalem", hourCycle: "h23", hour: "2-digit" });
/** One row of a day in its hours, as usage_hourly has them: little by night, most in the afternoon, up to `now`, and to the
 * token what the day has. The hour that comes twice in autumn is here twice, the one that spring skips is not. */
function hoursOf(row: Record<string, unknown>, nth: number, day: string, now: number) {
  const from = israelDayStartUtcMs(day), until = Math.min(now + 1, israelDayStartUtcMs(addDays(day, 1))), roll = dice(Date.parse(day) / DAY * 31 + nth * 7 + 3);
  const hours = Array.from({ length: Math.ceil((until - from) / (60 * MIN)) }, (_, i) => Number(wallHour.format(from + i * 60 * MIN)));
  const weights = hours.map((h) => (h > 1 && h < 7 ? 0.05 : 1 + 2 * Math.exp(-((h - 15) ** 2) / 18)) * (0.3 + roll())), all = weights.reduce((n, w) => n + w, 0);
  let before = 0;
  return hours.map((hour, i) => {
    const upTo = i === hours.length - 1 ? 1 : before + weights[i]! / all, part = (k: string) => Math.round(Number(row[k]) * upTo) - Math.round(Number(row[k]) * before);
    const out = { ...row, period: "hour:" + hour, input: part("input"), output: part("output"), cache_read: part("cache_read"), cache_write: part("cache_write") };
    before = upTo;
    return out;
  });
}

export type Options = { scene?: SceneName; now?: () => number; origin?: string; page?: typeof page; createHandler?: typeof createHandler; login?: string; identityKey?: string | null;
  /** The store's own rows, and when each Mac was last heard, in place of a scene's. */
  rows?: Usage[]; heard?: Heard;
  /** Which days have their hours stored; none without it. */
  hours?: (day: string) => boolean;
  /** Runs before each store read, so a test can hold it back or fail it. */
  before?: (sql: string) => void | Promise<void> };
/** The dashboard over one scene. `state` can be changed between reads: the next question sees the new one. */
export function spendDashboard(o: Options = {}) {
  const clock = o.now ?? Date.now, made = new Map<string, Usage[]>();
  const state = { scene: o.scene ?? "usual" as SceneName, rows: o.rows, heard: o.heard, hours: o.hours ?? (() => false), asked: [] as string[] };
  const all = (now: number) => {
    if (state.rows) return state.rows;
    const today = israelDay(now), s: Scene = SCENES[state.scene], key = today + state.scene;
    if (!made.has(key)) {
      const rows = s.none ? [] : history(today, s.days, 0.7, s.one ? PROJECTS.slice(0, 1) : PROJECTS), monday = bucketOf(today, "week");
      made.set(key, s.idle ? rows.filter((r) => r.day < monday) : rows);
    }
    return made.get(key)!;
  };
  const heard = (now: number): Heard => {
    if (state.heard) return state.heard;
    const { late }: Scene = SCENES[state.scene], of = (mac: "m1" | "m4") => now - (late === mac ? 26 * 60 * MIN : 20_000);
    return { m1: of("m1"), m4: of("m4") };
  };
  async function queryJSON<T>(sql: string): Promise<T[]> {
    if (/usage_daily|ship_heartbeat/.test(sql)) state.asked.push(sql);
    await o.before?.(sql);
    const now = clock(), rows = all(now);
    if (sql.includes("AS first_day")) {
      const first = (own: (r: Usage) => boolean) => rows.reduce((d, r) => own(r) && (!d || r.day < d) ? r.day : d, "");
      const s: Scene = SCENES[state.scene];
      return [{ today: israelDay(now), now, first_day: first(() => true), updated: rows.length ? now - (s.quiet ?? 4 * MIN) : 0, agent_first: ["claude", "codex", "antigravity"].map((h) => first((r) => r.harness === h)).join("|") }] as T[];
    }
    if (sql.includes("usage_daily")) {
      const [from, to] = [...sql.matchAll(/toDate\('(\d{4}-\d\d-\d\d)'\)/g)].map((m) => m[1]!) as [string, string], bucket = sql.includes("toStartOfMonth(day)") ? "month" : sql.includes("toMonday(day)") ? "week" : "day";
      const sums = new Map<string, Record<string, unknown>>();
      for (const { day, project, client, harness, model, ...tokens } of rows) if (day >= from && day <= to) {
        const period = bucketOf(day, bucket), key = JSON.stringify([period, project, client, harness, model]), sum = sums.get(key) ?? { period, project, client, harness, model, reasoning: 0, messages: 1 };
        for (const [k, n] of Object.entries(tokens)) sum[k] = Number(sum[k] ?? 0) + n;
        sums.set(key, sum);
      }
      if (!sql.includes("usage_hourly")) return [...sums.values()] as T[];
      const days = [...new Set(rows.filter((r) => r.day >= from && r.day <= to && state.hours(r.day)).map((r) => r.day))], available = days.map((day) => ({ period: "available:" + day }));
      return [...sums.values(), ...available, ...sql.includes("'hour:'") && days.length ? [...sums.values()].flatMap((r, i) => hoursOf(r, i, from, now)) : []] as T[];
    }
    if (sql.includes("ship_heartbeat")) return Object.entries(heard(now)).flatMap(([machine, t]) => t ? [{ machine, heard: t }] : []) as T[];
    return sql.includes("AS now") ? [{ now }] as T[] : [];
  }
  const handler = (o.createHandler ?? createHandler)({ logins: ["fixture", "other"], origin: o.origin ?? "https://dash.test", secret: "fixture", identityKey: o.identityKey === undefined ? "fixture-key" : o.identityKey, page: o.page ?? page, path: "/nonexistent-spend/state.json",
    hub: { ...fakeHub(), observations: async () => [] } as any, vendors: async () => ({ error: "none" }) as any, t3Threads: () => null, handReading: async () => null, agyQuota: async () => null,
    m4: async () => ({ state: "missing", usage: null, fetched_at: null }), ch: { queryJSON } });
  const ask = (path: string, init: RequestInit = {}, login = o.login ?? "fixture") => {
    const headers = new Headers(init.headers);
    headers.set("Tailscale-User-Login", login);
    return handler(new Request(new URL(path, o.origin ?? "https://dash.test"), { ...init, headers }));
  };
  return { state, ask, handler, queryJSON };
}
