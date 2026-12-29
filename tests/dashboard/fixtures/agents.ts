// Invented conversations for the Agents page, one scene per state of the design, served by the real handler: its own
// counting, days, "usually" and lateness run, only the store is made up. The store here answers the page's three questions
// from a list of writes, the way ClickHouse does (tests/integration/agents-page.it.test.ts holds the real SQL to the same
// numbers). The names, times and sizes are invented and always the same for the same `now`.
import { page } from "../../../src/dashboard/page";
import { createHandler } from "../../../src/dashboard/server";
import { fakeHub } from "../../fable/fixtures";
import { SATURDAY } from "./limits";

const MIN = 60_000, H = 60 * MIN, DAY = 24 * H, SLOT = 5 * MIN;
export { SATURDAY };
export type Mac = "m1" | "m4";
export type Write = { mac: Mac; id: string; t: number };
/** A Mac's status words: the first and the newest good one, and the newest of any kind. None at all: null. */
export type Word = { first: number; last: number; any?: number } | null;
type Scene = { late?: Mac; since?: number; never?: Mac[]; idle?: boolean; young?: number };
export const SCENES = {
  usual: {},
  /** The M1 went quiet four hours and twenty minutes ago. */
  late: { late: "m1", since: 260 * MIN },
  /** The M1 never sent anything. */
  never: { never: ["m1"] },
  /** Nothing was ever sent. */
  none: { never: ["m1", "m4"] },
  /** Both Macs answer, and no conversation has written for two hours. */
  zero: { idle: true },
  /** Four days of history: too little for a usual hour. */
  young: { young: 4 },
} satisfies Record<string, Scene>;
export type SceneName = keyof typeof SCENES;

const offset = (t: number) => new Intl.DateTimeFormat("en", { timeZone: "Asia/Jerusalem", timeZoneName: "longOffset" }).format(t).slice(-5);
/** Next year's two clock changes in Israel, spring and autumn: the first moment of the new time, two hours after the
 * midnight before it. Next year's, because the store does not keep rows from long ago. */
export const CHANGES = Array.from({ length: 366 * 24 }, (_, i) => Date.UTC(new Date().getUTCFullYear() + 1, 0, 1) + i * H)
  .filter((t) => offset(t) !== offset(t - H)) as [number, number];

const israel = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hourCycle: "h23", hour: "numeric", weekday: "short" });
const dice = (seed: number) => () => { seed = Math.imul(seed ^ seed >>> 15, seed | 1); seed ^= seed + Math.imul(seed ^ seed >>> 7, seed | 61); return ((seed ^ seed >>> 14) >>> 0) / 2 ** 32; };
/** Thirty-one days of work: busy by day, quiet by night and on Saturdays, with a rush now and then. */
export function writes(now: number): Write[] {
  const out: Write[] = [], end = Math.floor(now / H) * H;
  for (let hour = end - 32 * DAY; hour <= end; hour += H) for (const mac of ["m1", "m4"] as const) {
    const p = Object.fromEntries(israel.formatToParts(hour).map((x) => [x.type, x.value])), h = Number(p.hour), roll = dice(hour / H * 2 + (mac === "m1" ? 1 : 0) + 7);
    for (let i = 0; i < 6; i++) roll();
    const day = h < 7 ? 0.12 : h < 9 ? 0.4 : h < 19 ? 1 : h < 23 ? 0.75 : 0.35, rush = roll() > 0.965 ? 2.4 : 1;
    const n = Math.round((mac === "m1" ? 3.4 : 8.5) * day * (p.weekday === "Sat" ? 0.6 : 1) * (0.45 + roll() * 1.1) * rush);
    for (let i = 0; i < n; i++) {
      const at = hour + roll() * H, long = (4 + roll() * roll() * 110) * MIN, id = `${mac}-${hour / H}-${i}`;
      for (let t = at; t < at + long && t <= now; t += 2 * MIN) out.push({ mac, id, t });
      if (mac === "m1" && roll() > 0.8) for (let t = at + 6 * MIN; t < at + long && t <= now; t += 4 * MIN) out.push({ mac: "m4", id, t }); // carried on from the other Mac
    }
  }
  return out;
}

export type Options = { scene?: SceneName; now?: () => number; origin?: string; page?: typeof page; createHandler?: typeof createHandler; warm?: boolean;
  /** The store's own rows and words, in place of a scene's. */
  writes?: Write[]; words?: Record<Mac, Word>;
  /** Runs before each store read, so a test can hold it back or fail it. */
  before?: (sql: string) => void | Promise<void> };
/** The dashboard over one scene. `state` can be changed between reads: the next build of the answer sees the new one. */
export function agentsDashboard(o: Options = {}) {
  const clock = o.now ?? Date.now, state = { scene: o.scene ?? "usual" as SceneName, writes: o.writes, words: o.words, asked: [] as string[] };
  let made: Write[] | undefined, madeAt = 0;
  const words = (now: number): Record<Mac, Word> => {
    if (state.words) return state.words;
    const s: Scene = SCENES[state.scene], one = (mac: Mac): Word => s.never?.includes(mac) ? null
      : { first: now - (s.young ?? 30) * DAY, last: now - (s.late === mac ? s.since! : 20_000) };
    return { m1: one("m1"), m4: one("m4") };
  };
  const rows = (now: number) => {
    if (state.writes) return state.writes.filter((w) => w.t <= now);
    if (!made || Math.abs(now - madeAt) > MIN) { made = writes(now); madeAt = now; }
    const s: Scene = SCENES[state.scene], w = words(now);
    return made.filter((x) => w[x.mac] && x.t <= w[x.mac]!.last + 20_000 && x.t >= w[x.mac]!.first && !(s.idle && x.t > now - 2 * H));
  };
  /** uniqExact per Mac and over both, for each key a write belongs to. */
  const count = (all: Write[], keys: (w: Write) => string[]) => {
    const sets = new Map<string, { ids: Set<string>; last: number }>();
    for (const w of all) for (const key of keys(w)) for (const machine of [w.mac, ""]) {
      const at = machine + "|" + key, set = sets.get(at) ?? { ids: new Set(), last: 0 };
      set.ids.add(w.id); set.last = Math.max(set.last, w.t); sets.set(at, set);
    }
    return [...sets].map(([key, set]) => ({ key: key.split("|"), n: set.ids.size, last: set.last }));
  };
  const wall = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit" });
  const quarters = new Map<number, number>();
  const quarter = (t: number) => {
    const hour = Math.floor(t / H);
    if (!quarters.has(hour)) { const p = Object.fromEntries(wall.formatToParts(t).map((x) => [x.type, x.value])); quarters.set(hour, Date.parse(`${p.year}-${p.month}-${p.day}`) / DAY * 4 + Math.floor(Number(p.hour) / 6)); }
    return quarters.get(hour)!;
  };
  async function queryJSON<T>(sql: string): Promise<T[]> {
    await o.before?.(sql);
    const now = clock(), times = [...sql.matchAll(/fromUnixTimestamp64Milli\((\d+)\)/g)].map((m) => Number(m[1]));
    if (sql.includes("_settled")) {
      const w = words(now);
      return [Object.fromEntries([["now", now], ...(["m1", "m4"] as const).flatMap((m) => [[m + "_heard", w[m]?.last ?? 0], [m + "_first", w[m]?.first ?? 0],
        [m + "_any", w[m]?.any ?? w[m]?.last ?? 0], [m + "_settled", !w[m] ? 0 : Math.min(w[m]!.last, now - 5 * MIN)]])])] as T[];
    }
    if (sql.includes("AS running,") && sql.includes("AS six")) {
      const [run, at, hour, next, six, from, to] = times as [number, number, number, number, number, number, number];
      const through = new Map([...sql.matchAll(/machine = '(m1|m4)' AND ts <= fromUnixTimestamp64Milli\((\d+)\)/g)].map(m => [m[1]!, Number(m[2])]));
      const all = rows(now).filter(w => w.t >= from && w.t < to && w.t <= through.get(w.mac)!);
      const counts = (start: number, end: number) => new Map(count(all.filter(w => w.t >= start && w.t < end), () => [""]).map(r => [r.key[0], r.n]));
      const running = counts(run, at + 1), hours = counts(hour, next), sixes = counts(six, to);
      return count(all, () => [""]).map(({ key: [machine] }) => ({
        machine, running: running.get(machine) ?? 0, hour: hours.get(machine) ?? 0, six: sixes.get(machine) ?? 0,
      })) as T[];
    }
    if (sql.includes("AS running,")) {
      const [run, from, to] = times as [number, number, number], all = rows(now).filter((w) => w.t >= from && w.t <= to), running = count(all.filter((w) => w.t >= run), () => [""]);
      return count(all, () => [""]).map((r) => ({ machine: r.key[0], hour: r.n, running: running.find((x) => x.key[0] === r.key[0])?.n ?? 0 })) as T[];
    }
    if (sql.includes("arrayMap(i -> ('w'")) {
      state.asked.push(sql);
      const [early, to] = times as [number, number], [from, marks] = [...sql.matchAll(/slot \* 300 >= (\d+)/g)].map((m) => Number(m[1]) * 1000) as [number, number];
      return count(rows(now).filter((w) => w.t >= early && w.t < to), (w) => {
        const slot = Math.floor(w.t / SLOT);
        return [...slot * SLOT >= from ? [`h|${Math.floor(slot / 12)}`, `q|${quarter(w.t)}`] : [], ...slot * SLOT >= marks ? Array.from({ length: 12 }, (_, i) => `w|${slot + i + 1}`) : []];
      }).map((r) => ({ machine: r.key[0], kind: r.key[1], k: r.key[2], n: r.n, last: r.last })) as T[];
    }
    // The page of before asks these (docs/proof/agents-page).
    if (sql.includes("running_now")) {
      const at = (ago: number) => count(rows(now).filter((w) => w.t >= now - ago), () => [""]), [run, hour, day] = [at(5 * MIN), at(H), at(DAY)];
      return day!.map((r) => ({ machine: r.key[0], running_now: run!.find((x) => x.key[0] === r.key[0])?.n ?? 0, last_hour: hour!.find((x) => x.key[0] === r.key[0])?.n ?? 0,
        last_day: r.n, last_event: new Date(r.last).toISOString() })) as T[];
    }
    if (sql.includes("uniqExact(session_id) AS agents")) {
      const six = sql.includes("INTERVAL 6 HOUR"), starts = new Map<number, number>();
      if (six) for (const w of rows(now)) starts.set(quarter(w.t), Math.min(starts.get(quarter(w.t)) ?? Infinity, Math.floor(w.t / H) * H));
      return count(rows(now).filter((w) => w.t >= now - (six ? 30 : 7) * DAY), (w) => [String(six ? starts.get(quarter(w.t))! / 1000 : Math.floor(w.t / H) * 3600)])
        .map((r) => ({ machine: r.key[0], hour: Number(r.key[1]), agents: r.n })) as T[];
    }
    if (sql.includes("ship_heartbeat")) return Object.entries(words(now)).flatMap(([machine, w]) => w ? [{ machine, last_beat: w.last, result: "ok", error_class: "", now }] : []) as T[];
    return sql.includes("AS now") ? [{ now }] as T[] : [];
  }
  const handler = (o.createHandler ?? createHandler)({ logins: ["fixture"], origin: o.origin ?? "https://dash.test", secret: "fixture", page: o.page ?? page, path: "/nonexistent-agents/state.json",
    hub: { ...fakeHub(), observations: async () => [] } as any, vendors: async () => ({ error: "none" }) as any, t3Threads: () => null, handReading: async () => null, agyQuota: async () => null,
    m4: async () => ({ state: "missing", usage: null, fetched_at: null }), ch: { queryJSON }, warmAgents: o.warm });
  const ask = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Tailscale-User-Login", "fixture");
    return handler(new Request(new URL(path, o.origin ?? "https://dash.test"), { ...init, headers }));
  };
  return { state, ask, handler, queryJSON };
}
