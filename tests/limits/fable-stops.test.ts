import { afterAll, expect, setSystemTime, test } from "bun:test";
import { labelHash } from "../../src/lib/hash";
import { quota } from "../../src/dashboard/server";
import { models, observed, state } from "../fable/fixtures";
import { limitsAnswer } from "../../src/limits/answer";
import { H, project, type Point } from "../../src/limits/project";

// Contract: an account whose All models week is empty counts 0 in Fable, now and in the forecast, until that week resets.
const now = 500_000 * H;
const at = (h: number) => now + h * H, hours = (t: number) => (t - now) / H;
afterAll(() => { setSystemTime(); });

type Meter = { left: number; reset: number | null; used: number };
type World = { mode: string; accounts: { all: Meter; fable: Meter | null }[] };
/** One measured meter: `left` now, after `used` points in the last ten hours. */
const m = (left: number, reset: number | null, used = 0): Meter => ({ left, reset, used });

async function limits({ mode, accounts }: World) {
  setSystemTime(now);
  const ids = accounts.map((_, i) => "account-" + i);
  const rows = accounts.flatMap((a, i) => (["weekly", "fable"] as const).flatMap(meter => {
    const own = meter === "weekly" ? a.all : a.fable;
    return own ? [-10, 0].map(h => ({ credential: labelHash(ids[i]!), meter, at: at(h),
      reset: own.reset === null ? null : at(own.reset), u: (100 - own.left - (h ? own.used : 0)) / 100 })) : [];
  }));
  const read = limitsAnswer(
    { queryJSON: async <T>(sql: string) => (sql.includes("proxy_usage") ? rows : []) as T[] },
    { observations: async () => ids.map(id => ({ id, auth_index: id })), state: () => ({ mode }),
      ranks: () => new Map(ids.map((id, i) => [id, i])), model: "test",
      quota: () => ({ utilization: null, status: "allowed", observed_at: null, reset: null }) } as any);
  const [all, fable] = (await read()).cards[0]!.limits;
  return { all: all!, fable: fable! };
}
type Limit = Awaited<ReturnType<typeof limits>>["fable"];
const line = (l: Limit, until: number) => l.future.filter(([t]) => t <= at(until)).map(([t, v]) => [+hours(t).toFixed(6), +v.toFixed(6)]);
const gains = (l: Limit) => l.resets.map(r => [hours(r.t), +r.gain.toFixed(6)]);
const emptyAt = (l: Limit) => l.empty_at === null ? null : +hours(l.empty_at).toFixed(6);

for (const measured of [false, true]) test("weekly refusal starts both forecasts with measured=" + measured, async () => {
  setSystemTime(now);
  const a = observed("a", .2, .2), signals = a.quota!.signals!;
  signals["Anthropic-Ratelimit-Unified-7d-Status"] = "rejected";
  signals["Anthropic-Ratelimit-Unified-7d-Reset"] = String(at(12) / 1000);
  signals["Anthropic-Ratelimit-Unified-7d_oi-Reset"] = String(at(100) / 1000);
  if (!measured) delete signals["Anthropic-Ratelimit-Unified-7d-Utilization"];
  const rows = [{ credential: labelHash("a"), meter: "weekly", at: at(-10), reset: at(12), u: 0 }];
  const read = limitsAnswer({ queryJSON: async <T>(sql: string) => (sql.includes("proxy_usage") ? rows : []) as T[] },
    { observations: async () => [a], quota, model: models[0]!, ranks: () => new Map([["a", 0]]), state });
  const [all, fable] = (await read()).cards[0]!.limits;
  for (const l of [all!, fable!]) {
    expect(l.left).toBe(measured ? 0 : null);
    expect(l).not.toHaveProperty("outages");
    if (!measured) expect(l.future).toEqual([]);
  }
  if (!measured) return;
  // The actual 20 points used in ten hours exhaust the refilled week after another 50 hours.
  expect(line(all!, 62)).toEqual([[0, 0], [12, 0], [12, 100], [62, 0]]);
  expect(line(fable!, 62)).toEqual([[0, 0], [12, 0], [12, 80], [62, 80], [62, 0]]);
});

test("one account: Fable is 0 from the hour All models runs out until both weeks reset", async () => {
  const { all, fable } = await limits({ mode: "partition", accounts: [{ all: m(10, 12, 100 / 10 * 6), fable: m(80, 12, 10) }] });
  // All models: 6 points an hour, so 10 last 1 h 40 min. Fable: 1 an hour.
  expect(emptyAt(all)).toBe(1.666667);
  expect(line(fable, 12)).toEqual([[0, 80], [1.666667, 78.333333], [1.666667, 0], [12, 0], [12, 78.333333], [12, 100]]);
  expect(emptyAt(fable)).toBe(1.666667);
  expect(gains(fable)[0]).toEqual([12, 21.666667]);
  expect(fable.unused_at_reset!.left).toBeCloseTo(78.333333);
  expect(fable.each[0]).toMatchObject({ left: 80, serving: true });
  expect(fable.each[0]).not.toHaveProperty("blocked_by");
  // The next week lasts 100 / 6 hours: closed again until the reset after it.
  expect(line(fable, 239).slice(6)).toEqual([[28.666667, 83.333333], [28.666667, 0], [180, 0], [180, 83.333333], [180, 100],
    [196.666667, 83.333333], [196.666667, 0]]);
});

test("two accounts: the second takes over Fable when the first closes, then closes too", async () => {
  const { all, fable } = await limits({ mode: "partition",
    accounts: [{ all: m(10, 20, 50), fable: m(80, 20, 10) }, { all: m(20, 30), fable: m(60, 30) }] });
  expect(emptyAt(all)).toBe(6);
  expect(line(fable, 20)).toEqual([[0, 140], [2, 138], [2, 60], [6, 56], [6, 0], [20, 0], [20, 78], [20, 100]]);
  expect(emptyAt(fable)).toBe(6);
  expect(gains(fable).slice(0, 2)).toEqual([[20, 22], [30, 44]]);
});

test("both accounts reset at the same moment: everything is back at once", async () => {
  const { fable } = await limits({ mode: "off", accounts: [{ all: m(10, 20, 50), fable: m(80, 20, 10) }, { all: m(20, 20), fable: m(60, 20) }] });
  expect(line(fable, 20).slice(-5)).toEqual([[6, 0], [20, 0], [20, 134], [20, 156], [20, 200]]);
  expect(gains(fable).slice(0, 2)).toEqual([[20, 22], [20, 44]]);
});

test("a Fable reset inside a closed stretch gives nothing until All models is back, then the full week", async () => {
  const { fable } = await limits({ mode: "partition", accounts: [{ all: m(10, 12, 50), fable: m(80, 6, 10) }] });
  expect(line(fable, 12)).toEqual([[0, 80], [2, 78], [2, 0], [6, 0], [6, 0], [12, 0], [12, 100]]);
  expect(gains(fable)[0]).toEqual([6, 0]);
  expect(fable.unused_at_reset!.left).toBeCloseTo(78);
});

test("an account already empty now stays 0 until All models is back", async () => {
  const { fable } = await limits({ mode: "partition", accounts: [{ all: m(0, 12), fable: m(80, 6) }] });
  expect(fable).toMatchObject({ left: 0, empty_at: now, unused_at_reset: { t: at(6), left: 80 } });
  expect(fable.each[0]).toMatchObject({ left: 0, serving: false, blocked_by: "all" });
  expect(line(fable, 240)).toEqual([[0, 0], [6, 0], [6, 0], [12, 0], [12, 100], [174, 100], [174, 100], [240, 100]]);
});

test("a Fable reset during a block that is on now throws away what was left, not a full week", async () => {
  const { fable } = await limits({ mode: "partition", accounts: [{ all: m(0, 12), fable: m(40, 6) }] });
  expect(gains(fable)[0]).toEqual([6, 0]);
  expect(fable.unused_at_reset).toEqual({ t: at(6), left: 40 });
});

test("an All models forecast that stops at an unknown reset closes nothing", async () => {
  const { all, fable } = await limits({ mode: "partition",
    accounts: [{ all: m(10, 12, 50), fable: m(80, 12, 10) }, { all: m(50, null), fable: m(60, 40) }] });
  expect(all.future).toHaveLength(1);
  expect(line(fable, 12).map(p => p[1])).toEqual([140, 128, 160]);
});

test("a pool that closes one account at the very moment another refills is never empty", () => {
  const result = project([{ account: "a", left: 80, reset: at(50), closed: [[at(2), at(30)]] }, { account: "b", left: 0, reset: at(2) }], now, 0);
  expect(result.empty_at).toBeNull();
  expect(result.future.slice(0, 3)).toEqual([[now, 80], [at(2), 80], [at(2), 100]]);
});

test("the working list of outages stays out of the answer", async () => {
  const { all, fable } = await limits({ mode: "partition", accounts: [{ all: m(10, 12, 50), fable: m(80, 12, 10) }] });
  for (const l of [all, fable]) expect(Object.keys(l)).not.toContain("outages");
});

/** The rules once more, minute by minute and without events. Whole numbers: 120 units are one point. */
function replay({ mode, accounts }: World, minutes: number) {
  const POINT = 120, WEEK = 168 * 60;
  const meter = (own: Meter) => ({ left: own.left * POINT, reset: own.reset! * 60 });
  const state = accounts.map(a => ({ all: meter(a.all), fable: meter(a.fable!), closed: a.all.left === 0 }));
  const pace = (id: "all" | "fable") => accounts.reduce((sum, a) => sum + a[id]!.used, 0) / 10 * POINT / 60;
  const out = { all: { mid: [] as number[], empty: null as number | null, gains: [] as number[][] },
    fable: { mid: [] as number[], empty: null as number | null, gains: [] as number[][] } };
  for (let minute = 0; minute <= minutes; minute++) {
    // What was open in the minute before, at its end.
    const before = { all: state.reduce((n, a) => n + a.all.left, 0), fable: state.reduce((n, a) => n + (a.closed ? 0 : a.fable.left), 0) };
    for (const a of state) if (a.all.reset === minute) {
      out.all.gains.push([minute, 100 - a.all.left / POINT]);
      a.all.left = 100 * POINT;
      a.all.reset += WEEK;
    }
    for (const a of state) {
      a.closed = a.all.left === 0;
      if (a.fable.reset !== minute) continue;
      out.fable.gains.push([minute, a.closed ? 0 : 100 - a.fable.left / POINT]);
      a.fable.left = 100 * POINT;
      a.fable.reset += WEEK;
    }
    for (const id of ["all", "fable"] as const) {
      const open = state.filter(a => !a.closed), total = open.reduce((n, a) => n + a[id].left, 0);
      if (total === 0 || minute && before[id] === 0) out[id].empty ??= minute;
      const ready = open.filter(a => a[id].left > 0);
      const serving = mode === "off" ? ready[0] : ready.reduce<typeof ready[0] | undefined>((x, a) => !x || a[id].reset < x[id].reset ? a : x, undefined);
      out[id].mid.push((total - (serving ? pace(id) / 2 : 0)) / POINT);
      if (serving) serving[id].left -= pace(id);
    }
  }
  return out;
}
/** The level half a minute after each full one: no step falls there, every step is on a full minute. */
function levels(future: Point[], minutes: number) {
  const found: number[] = [];
  for (let i = 1, minute = 0; minute < minutes; minute++) {
    const t = now + (minute + .5) * 60_000;
    while (future[i]![0] < t) i++;
    const [t0, v0] = future[i - 1]!, [t1, v1] = future[i]!;
    found.push(v0 + (v1 - v0) * (t - t0) / (t1 - t0));
  }
  return found;
}

// Three tests of a hundred: a busy GitHub machine needed 6 s for all 300, past the 5 s a test may take.
for (const [part, first] of [216, 217, 218].entries()) test(`300 invented states agree with a plain minute-by-minute replay, part ${part + 1}`, async () => {
  let seed = first;
  const below = (n: number) => Math.floor((seed = (Math.imul(1664525, seed) + 12345) >>> 0) / 2 ** 32 * n);
  const pick = <T>(...xs: T[]) => xs[below(xs.length)]!;
  const minutes = 240 * 60, seen = { closedLater: 0, closedNow: 0, resetWhileClosed: 0, tie: 0 };
  for (let i = 0; i < 100; i++) {
    // Paces that divide an hour, so every meter runs out on a full minute.
    const accounts = Array.from({ length: pick(1, 2, 2, 3) }, (_, k) => {
      const reset = pick(6, 12, 30, 80, 150);
      return { all: m(pick(0, 5, 10, 35, 40), reset, k ? 0 : pick(1, 2, 3, 4, 5, 6) * 10),
        fable: m(pick(0, 20, 60, 70), pick(reset, reset, 3, 20, 100), k ? 0 : pick(0, 1, 2, 3) * 10) };
    });
    const world = { mode: pick("partition", "off", "unknown"), accounts };
    const said = await limits(world), plain = replay(world, minutes);
    for (const id of ["all", "fable"] as const) {
      const wrong = levels(said[id].future, minutes).findIndex((v, k) => Math.abs(v - plain[id].mid[k]!) > 1e-6);
      if (wrong >= 0) throw Error(`${id} differs at minute ${wrong} in ${JSON.stringify(world)}`);
      expect(said[id].empty_at === null ? null : Math.round((said[id].empty_at! - now) / 60_000)).toBe(plain[id].empty);
      expect(said[id].resets.map(r => [(r.t - now) / 60_000, Math.round(r.gain * 1e6) / 1e6]))
        .toEqual(plain[id].gains.map(([t, gain]) => [t!, Math.round(gain! * 1e6) / 1e6]));
    }
    if (accounts.some(a => !a.all.left)) seen.closedNow++;
    if (accounts.every(a => a.all.left) && plain.fable.mid.includes(0) && plain.all.empty) seen.closedLater++;
    if (plain.fable.gains.some(([, gain]) => gain === 0)) seen.resetWhileClosed++;
    if (accounts.some(a => a.all.reset === a.fable.reset)) seen.tie++;
  }
  for (const n of Object.values(seen)) expect(n).toBeGreaterThan(10);
});
