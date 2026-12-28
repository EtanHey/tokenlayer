// The average week (src/limits/average.ts): the pace of his last four full weeks, laid over the hours of his week, and the
// dotted line made of it. First the calculation on invented readings, then the answer that carries it.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { createHandler } from "../../src/dashboard/server";
import { labelHash } from "../../src/lib/hash";
import { hourOfWeek, usual } from "../../src/limits/average";
import { forecast, history, type Sample, type Series } from "../../src/limits/history";
import { H, type Usual } from "../../src/limits/project";

const DAY = 24 * H, WEEK = 7 * DAY;
const hour = (t: number) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", hourCycle: "h23" }).format(t));
/** Three days after Israel's clocks last changed, and a day with no change in the five weeks before it. */
const CHANGED = (() => { let t = Math.floor(Date.now() / DAY) * DAY; while (hour(t) === hour(t - DAY)) t -= DAY; return t + 2 * DAY; })();
const CALM = (() => { let t = Math.floor(Date.now() / DAY) * DAY; while (Array.from({ length: 36 }, (_, i) => hour(t - i * DAY)).some((h) => h !== hour(t))) t -= DAY; return t; })();

/** Hourly readings from `from` to `to` of a meter that resets at `reset` and whole weeks from it; `points` is what is used in an hour. */
function meter(from: number, to: number, reset: number, points: (t: number) => number): Sample[] {
  const rows: Sample[] = [];
  let left = 100, end = reset + Math.ceil((from + 1 - reset) / WEEK) * WEEK;
  for (let t = from; t < to; t += H) {
    while (t >= end) { left = 100; end += WEEK; }
    rows.push({ at: t, left, reset: end });
    left = Math.max(0, left - points(t));
  }
  return rows;
}
const one = (rows: Sample[], more: Partial<Series> = {}): Series[] => [{ account: "x", rows, ...more }];
const vendor = (rows: Sample[]) => one(rows, { refills: false });
/** What a whole average week takes, hour by hour. */
const aWeek = (u: Usual, from: number) => Array.from({ length: 168 }, (_, i) => u.rate(from + i * H));
const sum = (all: number[]) => all.reduce((a, b) => a + b, 0);

test("one reading before the period cannot establish four weeks of zero burn", () => {
  const end = Math.floor(Date.now() / DAY) * DAY;
  const seed = { at: end - 29 * DAY, left: 50, reset: end - 28 * DAY };
  expect(usual(one([seed]), end)).toBeNull();
  expect(usual(one([seed, { at: end, left: 100, reset: null }]), end)).toBeNull();
  // A single reading inside the period suffices. The idle weeks between readings still count.
  expect(usual(one([seed, { at: end - DAY, left: 100, reset: null }]), end)).toMatchObject({ weeks: 4, per_h: 0 });
});

// ---------- the pace ----------
test("a week's pace is what the burn says of the same seven days: one meaning for both numbers", () => {
  // The burn takes seven days when less than six hours of the last day could serve, so every week ends empty here.
  const now = CALM, rows = meter(now - 5 * WEEK, now, now, (t) => t % DAY < 9 * H ? 1.4 : 0.1).map((r) => r.reset! - r.at <= 20 * H ? { ...r, left: 0 } : r);
  const { burn } = history(one(rows.filter((r) => r.at >= now - WEEK)), now - 1);
  expect(burn.basis_h).toBeGreaterThan(140);
  expect(usual(one(rows), now)!.per_h).toBeCloseTo(burn.per_h, 2);
});

test("one week with five times the use does not move it, neither its level nor its hours", () => {
  const now = CALM, day = (t: number) => t % DAY >= 6 * H && t % DAY < 16 * H ? 0.2 : 0.02;
  const calm = usual(one(meter(now - 5 * WEEK, now, now, day)), now)!;
  expect(calm.weeks).toBe(4);
  for (const k of [0, 1, 2, 3]) {
    const wild = usual(one(meter(now - 5 * WEEK, now, now, (t) => day(t) * (t >= now - (k + 1) * WEEK && t < now - k * WEEK ? 5 : 1))), now)!;
    expect(wild.per_h).toBeCloseTo(calm.per_h, 1);
    expect(Math.max(...aWeek(wild, now).map((x, i) => Math.abs(x - aWeek(calm, now)[i]!)))).toBeLessThan(0.02);
  }
  // All of the wild use in one night: that night's hours stay near what they were.
  const night = usual(one(meter(now - 5 * WEEK, now, now, (t) => day(t) + (t >= now - 10 * DAY && t < now - 10 * DAY + 4 * H ? 20 : 0))), now)!;
  expect(night.per_h).toBeCloseTo(calm.per_h, 1);
  expect(Math.max(...aWeek(night, now))).toBeLessThan(2 * Math.max(...aWeek(calm, now)));
});

test("of three weeks it is the middle one, of two halfway; of one there is none", () => {
  const now = CALM, paces = [0.1, 0.4, 0.2, 0.3], pace = (t: number) => paces[Math.floor((now - 1 - t) / WEEK)] ?? 0.5;
  const of = (weeks: number, more = 0) => usual(vendor(meter(now - weeks * WEEK - more, now, now, pace)), now);
  expect([4, 3, 2].map((n) => { const u = of(n)!; return [u.weeks, Number(u.per_h.toFixed(2))]; })).toEqual([[4, 0.25], [3, 0.2], [2, 0.25]]);
  expect(of(1)).toBeNull();
  expect(of(1, 6 * DAY)).toBeNull(); // the second week is not a full one yet
  expect(of(2, -H)).toBeNull(); // by an hour
  expect(usual(vendor([]), now)).toBeNull();
});

test("a gap in the readings: what was used across it is spread over it; across a vendor's reset nobody knows, so it counts for nothing", () => {
  const now = CALM, even = () => 0.3, rows = meter(now - 5 * WEEK, now, now - 3 * DAY, even), without = (from: number, to: number) => rows.filter((r) => r.at < from || r.at >= to);
  expect(usual(vendor(rows), now)!.per_h).toBeCloseTo(0.3, 2);
  // Two days without a reading, no reset between them: nothing is lost, in any week.
  for (const k of [1, 2, 3]) expect(usual(vendor(without(now - k * WEEK - 60 * H, now - k * WEEK - 12 * H)), now)).toMatchObject({ weeks: 4, per_h: expect.closeTo(0.3, 2) });
  // Two days across the reset: those before it are left out, not taken for two days without use.
  const holes = [0, 1, 2, 3].reduce((all, k) => all.filter((r) => r.at < now - 5 * DAY - k * WEEK || r.at >= now - 2 * DAY - k * WEEK), rows);
  expect(usual(vendor(holes), now)!.per_h).toBeCloseTo(0.3, 2);
  // Four of a week's seven days unknown: that week is not a full one.
  expect(usual(vendor(without(now - WEEK - 7 * DAY + H, now - WEEK - 2 * DAY)), now)!.weeks).toBe(3);
  // An account of the hub that is not asked is not used: its silence is known, and counts as no use.
  const quiet = one(rows.filter((r) => r.at < now - 5 * DAY));
  expect(usual(quiet, now)!.weeks).toBe(4);
  expect(usual([{ ...quiet[0]!, refills: false }], now)!.weeks).toBe(3);
});

test("hours in which nobody could serve do not count: empty, held by the five-hour limit, or Fable while All models is empty", () => {
  const now = CALM, end = now, pace = () => 1; // empty after 100 of the 168 hours
  const u = usual(vendor(meter(now - 5 * WEEK, now, now, pace)), end)!;
  expect(u.per_h).toBeCloseTo(1, 1);
  // Held for half of every day, used in the other half.
  const half = meter(now - 5 * WEEK, now, now, (t) => t % DAY < 12 * H ? 0.5 : 0);
  const short: Sample[] = Array.from({ length: 35 }, (_, d) => now - (d + 1) * DAY).flatMap((t) => [{ at: t, left: 100, reset: null }, { at: t + 12 * H, left: 0, reset: t + DAY }]);
  expect(usual(vendor(half), end)!.per_h).toBeCloseTo(0.25, 1);
  expect(usual(vendor(half), end, short)!.per_h).toBeCloseTo(0.5, 1);
  // All models is empty for the last 68 hours of every week, in which Fable stands still.
  const all = { rows: meter(now - 5 * WEEK, now, now, pace) }, fable = meter(now - 5 * WEEK, now, now, (t) => (t - now + 6 * WEEK) % WEEK < 100 * H ? 0.5 : 0);
  expect(usual(one(fable), end)!.per_h).toBeCloseTo(0.3, 1);
  expect(usual(one(fable, { all }), end)!.per_h).toBeCloseTo(0.5, 1);
});

test("two accounts are one: their use is added up, an hour counts once, and a new account does not start the weeks anew", () => {
  const now = CALM, a = meter(now - 5 * WEEK, now, now, () => 0.2), b = meter(now - 5 * WEEK, now, now - 3 * DAY, () => 0.3);
  expect(usual([{ account: "a", rows: a }, { account: "b", rows: b }], now)!.per_h).toBeCloseTo(0.5, 1);
  // One serves while the other is empty: the hours of both are served.
  const turns = usual([{ account: "a", rows: meter(now - 5 * WEEK, now, now, (t) => (t - now + 6 * WEEK) % WEEK < 80 * H ? 1.25 : 0) },
    { account: "b", rows: meter(now - 5 * WEEK, now, now, (t) => (t - now + 6 * WEEK) % WEEK >= 80 * H ? 1 : 0) }], now)!;
  expect(turns.per_h).toBeCloseTo(188 / 168, 1);
  expect(usual([{ account: "a", rows: a }, { account: "b", rows: b.filter((r) => r.at > now - 3 * DAY) }], now)!.weeks).toBe(4);
});

// ---------- the hours of his week ----------
test("it is laid over his week: busy hours take more, and a whole week takes the pace of a week", () => {
  const now = CALM, work = (t: number) => { const s = hourOfWeek(t), h = s % 24, d = Math.floor(s / 24); return d < 5 && h >= 9 && h < 18 ? 1.2 : 0.05; };
  const u = usual(vendor(meter(now - 5 * WEEK, now, now, work)), now)!, at = (day: number, h: number) => { let t = now; while (hourOfWeek(t) !== day * 24 + h) t += H; return u.rate(t); };
  expect(sum(aWeek(u, now)) / 168).toBeCloseTo(u.per_h, 2);
  expect(at(1, 13)).toBeGreaterThan(6 * at(1, 3)); // Monday at one, against three in the night
  expect(at(1, 13)).toBeGreaterThan(2 * at(6, 13)); // against Saturday at one
  expect(Math.max(...aWeek(u, now))).toBeLessThanOrEqual(3 * u.per_h + 1e-9);
});

test("use in few hours of the week: a whole week still takes the pace of a week, no hour above three times it", () => {
  const now = CALM, slot = (t: number) => hourOfWeek(t);
  const cases: [string, (t: number) => number][] = [["one hour a day", (t) => slot(t) % 24 === 13 ? 9 : 0], ["one day a week", (t) => slot(t) >= 48 && slot(t) < 72 ? 2.5 : 0], ["one hour a week", (t) => slot(t) === 60 ? 60 : 0]];
  for (const [name, points] of cases) {
    const u = usual(vendor(meter(now - 5 * WEEK, now, now, points)), now)!, week = aWeek(u, now);
    expect([name, Math.abs(sum(week) / (168 * u.per_h) - 1) < 0.01]).toEqual([name, true]);
    expect(Math.max(...week)).toBeLessThanOrEqual(3 * u.per_h + 1e-9);
    expect(Math.max(...week)).toBeGreaterThan(2.9 * u.per_h); // his hours still take the most
    // And so does the line: over seven days it goes down by what the card's own number says.
    const l = forecast("weekly", "x", [{ account: "x", rows: [{ at: now - 60_000, left: 100, reset: now + WEEK }] }], now, undefined, undefined, undefined, u).average!;
    expect([name, Math.abs((100 - l.future.at(-1)![1]) / (168 * u.per_h) - 1) < 0.01]).toEqual([name, true]);
  }
});

test("no hour of the week has a rate below zero, also when the shape's average is a rounding error above 1", () => {
  // Four equal weeks, never empty, one point an hour from eight in the morning to seven in the evening.
  const now = CALM, rows = meter(now - 5 * WEEK, now, now, (t) => hour(t) >= 8 && hour(t) < 19 ? 1 : 0), u = usual(vendor(rows), now)!;
  expect(u.weeks).toBe(4);
  expect(Math.min(...aWeek(u, now))).toBeGreaterThanOrEqual(0);
  // A short window that is full sets no limit; at a rate below zero its budget would end at minus infinity.
  const l = forecast("weekly", "x", [{ account: "x", rows: [{ at: now - 60_000, left: 100, reset: now + WEEK }] }], now, undefined, { left: 100, reset: now + 3 * H, share: 26 }, undefined, u);
  expect(l.average!.future.at(-1)![0]).toBe(now + WEEK);
});

test("a week that begins inside a gap counts when half of it is known", () => {
  const now = CALM, rows = meter(now - 5 * WEEK, now, now - 3 * DAY, () => 0.3), start = now - 2 * WEEK;
  // From two days before the week to two days into it nothing was read, across no reset (that is at three days before its end).
  expect(usual(vendor(rows.filter((r) => r.at < start - 2 * DAY || r.at >= start + 2 * DAY)), now)).toMatchObject({ weeks: 4, per_h: expect.closeTo(0.3, 2) });
});

test("the week the clocks change: nine in the morning stays nine in the morning, before and after", () => {
  // Three days after the change, so that three of the four weeks lie before it.
  const now = CHANGED, nine = (t: number) => hour(t) === 9 ? 0.9 : 0.2, u = usual(vendor(meter(now - 5 * WEEK, now, now, nine)), now)!;
  expect(hour(now - 10 * DAY)).not.toBe(hour(now));
  expect(u.weeks).toBe(4);
  const day = Array.from({ length: 24 }, (_, i) => now + DAY + i * H), top = day.reduce((a, b) => u.rate(b) > u.rate(a) ? b : a);
  expect(hour(top)).toBe(9);
  expect(sum(aWeek(u, now)) / 168).toBeCloseTo(u.per_h, 2);
});

// ---------- the line ----------
const flat = (per_h: number): Usual => ({ weeks: 4, per_h, rate: () => per_h });
const NOW = CALM + 9.4 * H, at = (left: number, h: number, account = "x"): Series => ({ account, rows: [{ at: NOW - 5 * H, left: Math.min(100, left + 10), reset: NOW + h * H }, { at: NOW - 60_000, left, reset: NOW + h * H }] });
const lineOf = (series: Series[], u: Usual | null, o: { mode?: string; short?: any } = {}) => forecast("weekly", "x", series, NOW, o.mode, o.short, undefined, u);

test("the average line has the rules of the dashed one: at the same pace it is the same line, up to where it ends", () => {
  const cases: [string, Series[], any?][] = [["one account", [at(60, 90)]], ["runs out", [at(20, 90)]], ["two accounts", [at(30, 40, "a"), at(80, 100, "b")]], ["order off", [at(30, 100, "a"), at(80, 40, "b")], { mode: "off" }],
    ["a cooldown", [{ ...at(30, 40, "a"), cool: NOW + 9 * H }, at(80, 100, "b")]], ["the five-hour limit is empty", [at(60, 90)], { short: { left: 0, reset: NOW + 3 * H, share: 26 } }],
    ["the five-hour limit is partly used", [at(60, 90)], { short: { left: 40, reset: NOW + 3 * H, share: 50 } }]];
  for (const [name, series, o] of cases) {
    const now = lineOf(series, null, o), l = lineOf(series, flat(now.burn!.per_h), o), a = l.average!;
    expect([name, a.weeks, a.per_h]).toEqual([name, 4, Math.round(now.burn!.per_h * 100) / 100]);
    const end = l.empty_at ?? Math.max(...series.map((s) => l.resets.find((r) => r.account === s.account)!.t));
    expect([name, a.empty_at === null ? null : Math.round(a.empty_at / 1000), Math.round(a.future.at(-1)![0] / 1000)]).toEqual([name, l.empty_at === null ? null : Math.round(l.empty_at / 1000), Math.round(end / 1000)]);
    // Every corner of the dashed line up to there is on the dotted one.
    const on = (t: number, v: number) => a.future.some((p, i) => { const q = a.future[i + 1] ?? p; return p[0] <= t + 1 && t <= q[0] + 1 && Math.abs((q[0] === p[0] ? v >= Math.min(p[1], q[1]) - 0.02 && v <= Math.max(p[1], q[1]) + 0.02 ? v : NaN : p[1] + (q[1] - p[1]) * (t - p[0]) / (q[0] - p[0])) - v) < 0.02; });
    expect([name, l.future.filter(([t]) => t < end).filter(([t, v]) => !on(t, v))]).toEqual([name, []]);
    // And what the page had before is not touched by it.
    const { average: _, outagesUsual: __, ...rest } = l, { average, outagesUsual, ...before } = now;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(before));
    expect(average).toBeNull();
  }
});

test("no line where the dashed one has none: nobody can serve now, a level is not known, the vendor names no reset", () => {
  const u = flat(1);
  expect(lineOf([at(0, 40, "a"), at(0, 90, "b")], u).average).toBeNull();
  expect(lineOf([at(40, 40, "a"), { account: "b", rows: [] }], u).average).toBeNull();
  expect(lineOf([at(40, 40, "a"), { ...at(40, 90, "b"), selected: null }], u).average).toBeNull();
  expect(lineOf([{ account: "x", rows: [{ at: NOW - H, left: 40, reset: null }] }], u).average).toBeNull();
  expect(lineOf([at(40, 40)], null).average).toBeNull();
});

test("Fable's average line stops while All models is empty at its own average pace, not at today's", () => {
  // At today's pace All models holds out until its reset; at the average it is empty after 20 hours, which stops Fable.
  const slow = [{ account: "x", rows: [{ at: NOW - 20 * H, left: 45, reset: NOW + 60 * H }, { at: NOW - 60_000, left: 40, reset: NOW + 60 * H }] }], all = lineOf(slow, flat(2));
  expect(all.empty_at).toBeNull();
  const f = forecast("fable", "Fable", [{ account: "x", rows: [{ at: NOW - 20 * H, left: 93, reset: NOW + 60 * H }, { at: NOW - 60_000, left: 90, reset: NOW + 60 * H }], closed: all.outages.get("x"), closedUsual: all.outagesUsual!.get("x") }], NOW, undefined, undefined, undefined, flat(0.5));
  expect(f.empty_at).toBeNull();
  expect((f.average!.empty_at! - NOW) / H).toBeCloseTo(20, 1);
  expect(f.average!.future.at(-1)![1]).toBe(0);
});

test("Fable has no average line when All models has none, also when only All models' reset is not known", () => {
  const at0 = NOW - 60_000, all = { account: "x", rows: [{ at: at0, left: 40, reset: null }] }, own = { account: "x", rows: [{ at: at0, left: 90, reset: NOW + 60 * H }] };
  const weekly = forecast("weekly", "All models", [all], NOW, undefined, undefined, undefined, flat(1));
  // Missing, not empty: an empty one says that All models never runs out on average.
  expect([weekly.average, weekly.outagesUsual]).toEqual([null, undefined]);
  expect(lineOf([at(60, 90)], flat(0.1)).outagesUsual).toEqual(new Map());
});

test("the line stands still through a five-hour hold and goes down from its end, also when that is on a full hour", () => {
  const full = Math.ceil(NOW / H) * H;
  for (const h of [0, 1, 2, 3, 4]) {
    const until = full + h * H, a = lineOf([at(60, 90)], flat(1), { short: { left: 0, reset: until, share: 50 } }).average!;
    expect([h, a.future.find(([t]) => t === until)]).toEqual([h, [until, 60]]);
    expect(a.future.filter(([t]) => t <= until).every(([, v]) => v === 60)).toBe(true);
  }
});

test("a reset further away than the drawn ten days: the line goes on to their end, or to where it runs out", () => {
  const month = [at(60, 20 * 24)], lasts = lineOf(month, flat(0.1)), out = lineOf(month, flat(1));
  expect([lasts.average!.empty_at, lasts.average!.future.at(-1)]).toEqual([null, [NOW + 240 * H, 36]]);
  expect([(out.average!.empty_at! - NOW) / H, out.average!.future.at(-1)![1]]).toEqual([60, 0]);
});

// ---------- the answer ----------
const T = CALM + 15 * H;
beforeEach(() => { setSystemTime(T); });
afterEach(() => { setSystemTime(); });
type Rows = Record<string, (Sample & { window?: string })[]>;
/** A dashboard over the readings given, by meter: "one/weekly" and "one/fable" are Claude's. Each question is noted, and can be held back or failed. */
function dashboard(rows: Rows, accounts = ["one"]) {
  const asked: { table: string; from: number; until: number }[] = [], state = { accounts, fail: false, held: null as null | Promise<void> };
  const handler = createHandler({ logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
    hub: { observations: async () => state.accounts.map((id) => ({ id, auth_index: id })) } as any,
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      const table = ["proxy_usage", "vendor_usage", "session_events"].find((t) => sql.includes(t))!;
      const [from, until] = [...sql.matchAll(/fromUnixTimestamp64Milli\((\d+)\)/g)].map((m) => Number(m[1])) as [number, number];
      const closed = until % DAY === 0;
      if (closed) { asked.push({ table, from: (from - CALM) / DAY, until: (until - CALM) / DAY }); await state.held; if (state.fail) throw Error("offline"); }
      return Object.entries(rows).filter(([k]) => k.includes("/") === (table === "proxy_usage") && table !== "session_events").flatMap(([k, all]) => all.filter((r) => r.at >= from && r.at < until).map((r) => {
        const [id, meter] = k.split("/");
        return meter ? { credential: labelHash(id!), meter, at: r.at, u: (100 - r.left) / 100, reset: r.reset, available: r.at } : { vendor: k, window: r.window ?? "7d", at: r.at, pct: 100 - r.left, reset: r.reset };
      })) as T[];
    } } });
  const get = async (query = "", headers = {}) => {
    const r = await handler(new Request("https://example.test/api/limits" + query, { headers: { "Tailscale-User-Login": "viewer", ...headers } })), body = await r.json() as any;
    return { pending: r.headers.get("X-Tokenlayer-Pending"), body, of: (provider: string, i = 0) => body.cards.find((c: any) => c.provider === provider).limits[i].average };
  };
  /** The first answer, and the one that follows it with the average weeks. */
  const both = async () => { const first = await get(); await settled(); return [first, await get()] as const; };
  return { get, both, asked, state, forget: () => { asked.length = 0; } };
}
const settled = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); await Bun.sleep(5); };
const steady = (per_h: number, weeks = 6, reset = T + 2 * DAY) => meter(CALM - weeks * WEEK, T, reset, () => per_h);
const FULL = { "one/weekly": steady(0.3), "one/fable": steady(0.2), codex: steady(0.4), cursor: steady(0.1), "antigravity-gemini-weekly": steady(0.25), "antigravity-other-weekly": steady(0.15) };

test("the first answer does not wait for the average week, and says that a newer one is coming; that one has it, for every limit", async () => {
  const d = dashboard(FULL), gate = Promise.withResolvers<void>();
  d.state.held = gate.promise;
  const first = await d.get();
  expect([first.of("claude"), first.of("codex"), first.pending]).toEqual([null, null, "1"]);
  expect(first.body.cards[1].limits[0].future.length).toBeGreaterThan(1);
  await settled();
  expect((await d.get()).pending).toBe("1"); // the store is still held back
  gate.resolve();
  await settled();
  const then = await d.get();
  expect(then.pending).toBeNull();
  const said = [["claude", 0], ["claude", 1], ["codex", 0], ["grok", 0], ["antigravity", 0], ["antigravity", 1]].map(([p, i]) => { const a = then.of(p as string, i as number); return [a.weeks, a.per_h]; });
  expect(said).toEqual([[4, 0.3], [4, 0.2], [4, 0.4], [4, 0.1], [4, 0.25], [4, 0.15]]);
  // Everything else is what it was.
  const plain = (b: any) => JSON.stringify(b.cards.map((c: any) => c.limits.map(({ average, ...rest }: any) => rest)));
  expect(plain(then.body)).toBe(plain(first.body));
});

test("weeks that are over are read once: the next answers ask nothing, the next day only what is new or may still change", async () => {
  const d = dashboard(FULL);
  await d.both();
  expect(d.asked.filter((q) => q.table === "vendor_usage").map((q) => [q.from, q.until])).toEqual([[-35, -28], [-28, -21], [-21, -14], [-14, -7], [-7, 0]]);
  d.forget();
  for (const minutes of [1, 30, 8 * 60]) { setSystemTime(T + minutes * 60_000); await d.both(); }
  await d.get("", { "X-Tokenlayer-Refresh": "1" });
  await settled();
  expect(d.asked).toEqual([]);
  // The next day: the day just closed, and the three that a sleeping Mac may still add to. A week later those are settled too.
  setSystemTime(T + DAY);
  await d.both();
  expect(d.asked.filter((q) => q.table === "vendor_usage").map((q) => [q.from, q.until])).toEqual([[-3, 1]]);
});

test("Fable has its own average from its own readings; without two full weeks of them it has none, and All models keeps its own", async () => {
  const [, then] = await dashboard({ ...FULL, "one/fable": meter(CALM - 13 * DAY, T, T + 2 * DAY, () => 0.2) }).both();
  expect([then.of("claude", 0).per_h, then.of("claude", 1)]).toEqual([0.3, null]);
});

test("a store that fails costs only the average week, which is tried again after five minutes; the last one stays meanwhile", async () => {
  const d = dashboard(FULL);
  d.state.fail = true;
  const [first, then] = await d.both();
  expect([first.of("codex"), then.of("codex"), then.pending, then.body.cards[1].stale_since]).toEqual([null, null, null, null]);
  d.state.fail = false;
  d.forget();
  setSystemTime(T + 4 * 60_000);
  await d.both();
  expect(d.asked).toEqual([]);
  setSystemTime(T + 6 * 60_000);
  await d.both();
  expect((await d.get()).of("codex").per_h).toBe(0.4);
  d.state.fail = true;
  setSystemTime(T + DAY);
  expect((await d.both())[1].of("codex").per_h).toBe(0.4);
});

test("another account at the hub: its own average, never that of the accounts before it", async () => {
  const d = dashboard({ ...FULL, "two/weekly": steady(0.1), "two/fable": steady(0.1) });
  await d.both();
  d.state.accounts = ["two"];
  const next = await d.get("", { "X-Tokenlayer-Refresh": "1" });
  await settled();
  expect(next.body.cards[0].limits[0].average?.per_h ?? 0.3).toBe(0.3); // the kept answer, handed out while the new one is worked out
  setSystemTime(T + 6 * 60_000);
  await d.both();
  expect((await d.get()).of("claude").per_h).toBe(0.1);
  d.state.accounts = ["one", "two"];
  setSystemTime(T + 12 * 60_000);
  await d.both();
  expect((await d.get()).of("claude").per_h).toBe(0.4);
});

test("a hub that names other accounts at every read: the weeks are worked out once in five minutes, and at once on a new day", async () => {
  const d = dashboard({ ...FULL, "two/weekly": steady(0.1), "two/fable": steady(0.1) }), weeks = () => d.asked.filter((q) => q.table === "vendor_usage").length;
  let reads = 0;
  const swap = async (at: number) => { setSystemTime(at); d.state.accounts = [["one"], ["two"]][++reads % 2]!; await d.get("", { "X-Tokenlayer-Refresh": "1" }); await settled(); };
  await d.both();
  // Each day's last read is not kept as settled, so every learning after the first asks the store at least once.
  const pending: (string | null)[] = [];
  for (let i = 1; i <= 8; i++) { await swap(T + i * 30_000); pending.push((await d.get()).pending); }
  expect(pending).toEqual(Array(8).fill(null)); // nothing is being worked out
  expect((await d.get()).of("claude")).toMatchObject({ per_h: 0.3 }); // the ninth is "one" again, and that is what was learned
  await swap(T + 6 * 60_000);
  await d.both();
  expect((await d.get()).of("claude").per_h).toBe(0.1);
  d.forget();
  await swap(T + 7 * 60_000);
  expect((await d.get()).of("claude")).toBeNull();
  await swap(T + DAY);
  await d.both();
  expect(weeks()).toBeGreaterThan(0);
  expect((await d.get()).of("claude")).not.toBeNull();
});

test("a card that changes its meter while the weeks are read: the average of one meter is never kept under the name of the other", async () => {
  const month = (r: Sample) => ({ ...r, window: "30d" }), reset = T + 2 * DAY;
  // Both meters have readings in all the weeks; the card stands on the one read last.
  const codex: Rows[string] = [...steady(0.4), ...meter(CALM - 6 * WEEK, CALM, reset, () => 0.1).map(month)];
  const d = dashboard({ ...FULL, codex }), gate = Promise.withResolvers<void>(), refresh = async (at: number) => { setSystemTime(at); await d.get("", { "X-Tokenlayer-Refresh": "1" }); await settled(); };
  d.state.held = gate.promise;
  await d.get();
  await settled();
  codex.push(month({ at: T + 20_000, left: 80, reset }));
  await refresh(T + 30_000);
  expect(d.asked.length).toBeGreaterThan(0);
  gate.resolve();
  await settled();
  expect((await d.get()).of("codex")).toBeNull(); // the other meter's own is not worked out yet
  codex.push({ at: T + 50_000, left: 30, reset });
  await refresh(T + 60_000);
  expect((await d.get()).of("codex")).toMatchObject({ per_h: 0.4 });
});

test("both accounts empty: no average line, and no forecast in the earlier weeks either", async () => {
  const dry = (reset: number) => [...steady(0.3, 6, reset).filter((r) => r.at < T - 8 * H), { at: T - 6 * H, left: 0, reset }];
  const d = dashboard({ ...FULL, "one/weekly": dry(T + 2 * DAY), "two/weekly": dry(T + 3 * DAY) }, ["one", "two"]), [, then] = await d.both();
  expect([then.body.cards[0].limits[0].left, then.of("claude")]).toEqual([0, null]);
  expect(then.of("codex")).not.toBeNull();
  const back = await d.get("?before=" + (CALM - 2 * DAY));
  expect(JSON.stringify(back.body)).not.toContain("average");
});
