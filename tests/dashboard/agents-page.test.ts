// The Agents page without a browser: how the server counts (src/agents/answer.ts), and the page's own reading of an
// answer (src/dashboard/agents.js). The page in Chrome is tested in tools-render.test.ts, the SQL on a real ClickHouse in
// tests/integration/agents-page.it.test.ts.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import type { AgentsAnswer } from "../../src/agents/answer";
import { agentsDashboard, CHANGES, SATURDAY, type Mac, type Options, type Write } from "./fixtures/agents";

const MIN = 60_000, H = 60 * MIN, DAY = 24 * H;
const context: any = createContext({ Intl });
runInContext(readFileSync("src/dashboard/agents.js", "utf8"), context);
const TL = context.TLAgents;
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const [SPRING, AUTUMN] = CHANGES;
const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
/** The midnight in Israel that began the day `days` before t's. */
const midnight = (t: number, days = 0) => { for (let at = Math.floor(t / H) * H, n = days; ; at -= H) if (clock.format(at) === "00:00" && n-- === 0) return at; };
const again = { headers: { "X-Tokenlayer-Refresh": "1" } };
const heardFrom = (now: number, days = 30) => { const w = { first: now - days * DAY, last: now - 20_000 }; return { m1: w, m4: w }; };
const write = (mac: Mac, id: string, t: number): Write => ({ mac, id, t });
/** Asks until the server has nothing newer on its way. */
async function settled(d: ReturnType<typeof agentsDashboard>, init?: RequestInit) {
  let r = await d.ask("/api/agents-page", init);
  for (let i = 0; r.headers.get("X-Tokenlayer-Pending") && i < 100; i++) { await Bun.sleep(2); r = await d.ask("/api/agents-page"); }
  return await r.json() as AgentsAnswer;
}
const answer = (o: Options) => settled(agentsDashboard(o));

// ---------- the server's part ----------
test("a conversation seen on both Macs counts once for both, and only counts leave the server", async () => {
  const now = SATURDAY + 37 * MIN, d = agentsDashboard({ now: () => now, words: heardFrom(now), writes: [
    write("m1", "shared", now - 2 * MIN), write("m4", "shared", now - MIN), write("m4", "solo", now - 30 * MIN), write("m1", "before", now - 61 * MIN)] });
  const r = await d.ask("/api/agents-page"), text = await r.text(), a = JSON.parse(text) as AgentsAnswer;
  expect([a.m1, a.m4, a.both].map((c) => [c.now, c.hour])).toEqual([[1, 1], [1, 2], [1, 2]]);
  expect(Object.keys(a).sort()).toEqual(["at", "both", "hours", "m1", "m4", "since", "six"]);
  expect(text).not.toMatch(/shared|solo|before/);
  // The hour so far, and the one before it.
  expect([a.hours.m1.slice(-2), a.hours.m4.slice(-2), a.hours.both.slice(-2)]).toEqual([[1, 1], [0, 2], [1, 2]]);
  expect(a.hours.from + (a.hours.both.length - 1) * H).toBe(SATURDAY);
  expect(a.six.both.at(-1)).toBe(3);
});

test("usually: the middle of the same 60 minutes on the last 14 days, not of whole clock hours", async () => {
  const now = SATURDAY + 20 * MIN, writes: Write[] = [];
  // 1 to 14 conversations between 16:20 and 17:20, and 50 more in the same clock hours that lie outside those minutes.
  for (let d = 1; d <= 14; d++) {
    for (let i = 0; i < d; i++) writes.push(write("m4", `d${d}-${i}`, now - d * DAY - (i % 2 ? 2 : 58) * MIN));
    for (let i = 0; i < 50; i++) writes.push(write("m4", `x${d}-${i}`, now - d * DAY + (i % 2 ? 10 : -75) * MIN));
  }
  const a = await answer({ now: () => now, words: heardFrom(now), writes });
  expect([a.m4.usual, a.m1.usual, a.both.usual]).toEqual([8, 0, 8]); // the middle of 1..14 is 7.5
});

test("usually keeps the Israel time of day over a clock change", async () => {
  // 09:20, four days after 02:00 became 03:00. The same wall time a week before lies 169 hours back.
  const now = SPRING + 4 * DAY + 6 * H + 20 * MIN, writes: Write[] = [];
  for (let d = 1; d <= 14; d++) {
    const t = now - d * DAY + (d >= 5 ? H : 0);
    for (let i = 0; i < 3; i++) writes.push(write("m1", `d${d}-${i}`, t - 30 * MIN)); // 08:50 on every day
  }
  expect((await answer({ now: () => now, words: heardFrom(now), writes })).m1.usual).toBe(3);
});

test("with under seven known days nothing is said about a usual hour", async () => {
  const now = SATURDAY + 20 * MIN, writes = Array.from({ length: 14 }, (_, d) => write("m1", "d" + d, now - (d + 1) * DAY - 5 * MIN));
  // A day counts once its whole 60 minutes lie after the Mac's first word.
  for (const [days, usual] of [[6.9, null], [7 + 0.9 / 24, null], [7 + 1.2 / 24, 1]] as const)
    expect([days, (await answer({ now: () => now, words: heardFrom(now, days), writes: writes.filter((w) => w.t > now - days * DAY) })).m1.usual]).toEqual([days, usual]);
});

for (const [name, change, hours] of [["spring", SPRING, 5], ["autumn", AUTUMN, 7]] as const)
  test(`the night of the ${name} clock change is a bar of ${hours} hours, and no hour is lost at the oldest end`, async () => {
    const at = change + 14 * DAY + 9 * H, night = change - 2 * H, writes = Array.from({ length: hours }, (_, i) => write("m1", "n" + i, night + i * H + 5 * MIN));
    const oldest = (await answer({ now: () => at, words: heardFrom(at, 40), writes: [] })).hours.from;
    const a = await answer({ now: () => at, words: heardFrom(at, 40), writes: [...writes, write("m1", "first", oldest + MIN), write("m1", "six", at - 29 * DAY)] });
    const i = a.six.t.indexOf(night);
    expect([a.six.t[i + 1]! - night, a.six.m1[i], a.six.m1[i + 1]]).toEqual([hours * H, hours, 0]);
    expect(a.six.t).toHaveLength(120);
    // Every bar starts at midnight, 06:00, 12:00 or 18:00 in Israel, on both sides of the change.
    expect(new Set(a.six.t.map((t) => clock.format(t)))).toEqual(new Set(["00:00", "06:00", "12:00", "18:00"]));
    expect(a.hours.m1[0]).toBe(1);
    expect(a.hours.both).toHaveLength((Math.floor(at / H) * H - a.hours.from) / H + 1);
    expect(a.six.m1.every((n) => n !== null)).toBe(true);
  });

test("a late Mac: its number at its last word, no hours after it, and both Macs count the other one only", async () => {
  const now = SATURDAY + 40 * MIN, word = now - 4 * H, words = { m1: { first: now - 30 * DAY, last: word }, m4: heardFrom(now).m4 };
  const a = await answer({ now: () => now, words, writes: [write("m1", "a", word - 2 * MIN), write("m1", "b", word - 3 * MIN), write("m1", "c", word - 20 * MIN), write("m4", "d", now - MIN)] });
  expect(a.m1).toEqual({ now: 2, hour: null, usual: null, heard: word, late: true });
  expect(a.both).toEqual({ now: 1, hour: 1, usual: null });
  expect(a.hours.m1.slice(-6)).toEqual([0, 3, null, null, null, null]);
  expect(a.hours.both.slice(-6)).toEqual([0, 3, 0, 0, 0, 1]);
  // Three missed words in a row, not one slow one.
  const slow = await answer({ now: () => now, words: { ...words, m1: { first: 1, last: now - 2.9 * MIN } }, writes: [] });
  expect([slow.m1.late, slow.m1.now]).toEqual([false, 0]);
});

test("unknown is never 0: a Mac that never sent, both of them, and a Mac that answers with no agent", async () => {
  const now = SATURDAY, one = await answer({ now: () => now, words: { m1: null, m4: heardFrom(now, 31).m4 }, writes: [] });
  expect([one.m1.now, one.m1.hour, one.m1.heard, one.m4.now, one.m4.hour, one.both.now]).toEqual([null, null, null, 0, 0, 0]);
  expect(one.hours.m1.every((n) => n === null)).toBe(true);
  expect(one.hours.m4.every((n) => n === 0)).toBe(true);
  const none = await answer({ now: () => now, words: { m1: null, m4: null }, writes: [] });
  expect(none.both).toEqual({ now: null, hour: null, usual: null });
  expect([...none.hours.both, ...none.six.both].every((n) => n === null)).toBe(true);
  // A Mac whose shipper sends no word, but whose conversations arrive, is known by them.
  const quiet = await answer({ now: () => now, words: { m1: null, m4: null }, writes: [write("m1", "a", now - MIN), write("m1", "b", now - 5 * DAY)] });
  expect([quiet.m1.now, quiet.m1.late, quiet.m4.now]).toEqual([1, false, null]);
});

test("closed days are read once; the open day every time; a day that closes is read again with its last rows", async () => {
  let now = SATURDAY;
  const writes = [write("m4", "old", now - 9 * DAY)], d = agentsDashboard({ now: () => now, writes, words: heardFrom(now) });
  const today = midnight(now), tomorrow = today + DAY, from = () => d.state.asked.splice(0).map((sql) => Number(/slot \* 300 >= (\d+)/.exec(sql)![1]) * 1000);
  await settled(d);
  // First today and yesterday; then the days before them, eight at a time, each beside today's own read.
  expect(from()).toEqual([1, 0, 9, 0, 17, 0, 25, 0, 30].map((n) => midnight(now, n)));
  // What the kept days hold no longer depends on the store.
  d.state.writes = [write("m4", "today", now - MIN)];
  const a = await settled(d, again);
  expect(from()).toEqual([today]);
  expect(a.hours.m4.filter((n) => n).length).toBe(2);
  // Ten minutes past midnight, then an hour past it: only then every Mac's last rows of that day are sure to be in.
  for (const [later, read] of [[7 * H + 10 * MIN, [today, tomorrow]], [7 * H + 15 * MIN, [tomorrow]], [8 * H, [today]], [9 * H, [tomorrow]]] as const) {
    now = SATURDAY + later;
    d.state.words = heardFrom(now);
    await settled(d, again);
    const starts = from();
    expect([later / MIN, Math.min(...starts)]).toEqual([later / MIN, Math.min(...read)]);
  }
});

test("a Mac that comes back brings the days it was away, and they are read again then", async () => {
  let now = SATURDAY;
  const away = now - 60 * H, m4 = () => ({ first: now - 30 * DAY, last: now - 20_000 });
  const d = agentsDashboard({ now: () => now, writes: [], words: { m1: { first: now - 30 * DAY, last: away }, m4: m4() } });
  expect((await settled(d)).hours.m1.at(-30)).toBeNull();
  d.state.asked.length = 0;
  now += 15 * MIN;
  d.state.words = { m1: { first: now - 30 * DAY, last: away }, m4: m4() };
  await settled(d, again);
  expect(d.state.asked).toHaveLength(1); // still away: today only
  now += 15 * MIN;
  d.state.words = { m1: m4(), m4: m4() };
  d.state.writes = [write("m1", "kept", now - 30 * H)];
  const a = await settled(d, again);
  expect(a.hours.m1.at(-31)).toBe(1);
  expect(a.hours.m1.at(-30)).toBe(0);
});

test("the first answer waits for today and yesterday only; what is not read yet is unknown, never 0 and never a usual hour", async () => {
  let gate = Promise.withResolvers<void>();
  const now = SATURDAY + 37 * MIN, end = await answer({ now: () => now }), read = async () => await (await d.ask("/api/agents-page")).json() as AgentsAnswer;
  // Every stretch of older days is held until the answer before it was looked at.
  const d = agentsDashboard({ now: () => now, before: (sql) => Number(/slot \* 300 >= (\d+)/.exec(sql)?.[1] ?? Infinity) * 1000 < midnight(now, 1) ? gate.promise : undefined });
  const seen = [await read()];
  while (seen.at(-1)!.since !== null) {
    const held = gate;
    gate = Promise.withResolvers();
    held.resolve();
    let a = await read();
    for (let i = 0; a.since === seen.at(-1)!.since && i < 500; i++) { await Bun.sleep(1); a = await read(); }
    seen.push(a);
  }
  expect(end.since).toBeNull();
  expect(seen.map((a) => a.since)).toEqual([midnight(now, 1), midnight(now, 9), midnight(now, 17), midnight(now, 25), null]);
  for (const a of seen) {
    expect([a.m1.now, a.m1.hour, a.both.now, a.both.hour]).toEqual([end.m1.now, end.m1.hour, end.both.now, end.both.hour]);
    expect(a.both.usual).toBe((a.since ?? 0) > midnight(now, 14) ? null : end.both.usual);
    for (const id of ["m1", "m4", "both"] as const) {
      expect(a.hours[id]).toEqual(end.hours[id].map((n, i) => end.hours.from + i * H < (a.since ?? 0) ? null : n));
      expect(a.six[id]).toEqual(end.six[id].map((n, i) => end.six.t[i]! < (a.since ?? 0) ? null : n));
    }
  }
  expect(end.both.usual).toBeGreaterThan(0);
});

test("a stretch of older days that fails takes nothing from today's numbers, and is asked for again five minutes later", async () => {
  let now = SATURDAY + 37 * MIN, slow = true;
  const old = () => midnight(now, 9), d = agentsDashboard({ now: () => now, before: (sql) => { if (slow && sql.includes(`slot * 300 >= ${old() / 1000}`)) throw Error("Timeout exceeded"); } });
  const starts = () => d.state.asked.splice(0).length;
  const a = await settled(d);
  expect([a.since, a.both.now! > 0, a.both.usual]).toEqual([midnight(now, 1), true, null]);
  starts();
  now += 2 * MIN;
  const b = await settled(d, again);
  expect([b.at, b.since, starts()]).toEqual([now, midnight(now, 1), 1]); // today alone: the store is left in peace
  slow = false;
  now += 4 * MIN;
  expect((await settled(d, again)).since).toBeNull();
});

test("the last answer is given at once while the next is worked out; a failed one keeps the numbers and their time", async () => {
  let now = SATURDAY, down = false, gate = null as null | ReturnType<typeof Promise.withResolvers<void>>;
  const d = agentsDashboard({ now: () => now, writes: [write("m1", "a", now - MIN)], words: heardFrom(now), before: async () => { if (gate) await gate.promise; if (down) throw Error("offline"); } });
  const first = await settled(d);
  now += 10 * MIN;
  gate = Promise.withResolvers();
  const r = await d.ask("/api/agents-page", again);
  expect(r.headers.get("X-Tokenlayer-Pending")).toBe("1");
  expect(await r.json()).toEqual(first);
  down = true;
  gate.resolve(); gate = null;
  await Bun.sleep(5);
  expect((await (await d.ask("/api/agents-page", again)).json() as AgentsAnswer).at).toBe(first.at);
  // Nothing was ever read: the page is told so, and gets no numbers.
  expect((await agentsDashboard({ before: () => { throw Error("offline"); } }).ask("/api/agents-page")).status).toBeGreaterThanOrEqual(500);
});

// ---------- the page's part ----------
const base = await answer({ now: () => SATURDAY + 37 * MIN }), at = base.at;

test("a half answer never reaches the page", () => {
  expect(plain(TL.usable({ ...base, extra: 1 }))).toEqual(plain(base));
  const spoil = (change: (a: any) => void) => { const a = plain(base); change(a); return TL.usable(a); };
  for (const change of [(a: any) => { delete a.m1; }, (a: any) => { a.m1.now = "3"; }, (a: any) => { a.m4.now = -1; }, (a: any) => { a.m4.hour = null; }, (a: any) => { a.hours.m1.pop(); },
    (a: any) => { a.six.both[3] = 1.5; }, (a: any) => { a.six.t[4] = a.six.t[3]; }, (a: any) => { a.at = null; }, (a: any) => { a.hours.from += 5; }, (a: any) => { a.m1.late = true; a.m1.heard = null; }])
    expect([String(change), spoil(change)]).toEqual([String(change), null]);
  expect(TL.usable(null)).toBeNull();
});

test("days the server has not read yet are drawn from the answer before; a day it did read is not", () => {
  const since = midnight(at, 1), cut = (a: any) => { for (const id of ["m1", "m4", "both"]) { a.hours[id] = a.hours[id].map((n: any, i: number) => a.hours.from + i * H < since ? null : 7); a.six[id] = a.six[id].map((n: any, i: number) => a.six.t[i] < since ? null : 7); } return { ...a, since }; };
  const young = TL.usable(cut(plain(base))), a = plain(TL.filled(young, base)), before = (since - base.hours.from) / H;
  expect(a.hours.both).toEqual([...base.hours.both.slice(0, before), ...base.hours.both.slice(before).map(() => 7)]);
  expect(a.six.m4).toEqual(base.six.m4.map((n, i) => base.six.t[i]! < since ? n : 7));
  // An hour the answer before does not reach stays unknown, and a whole answer is taken as it is.
  const later = plain(base); later.hours.from += 5 * H;
  expect(plain(TL.filled(young, later)).hours.m1.slice(0, 6)).toEqual([null, null, null, null, null, base.hours.m1[0]]);
  expect(TL.filled(base, young)).toBe(base);
  expect(TL.filled(young, TL.blank(at))).toBe(young);
  // "Nothing in the last 30 days" is not said before all thirty were read.
  expect(TL.facts({ ...young, m1: { ...young.m1, now: null, hour: null } }, "m1", at)).toMatchObject({ big: "No reading", note: "" });
});

test("no question of the dashboard asks for more than the hub's login may have", () => {
  const template = readFileSync("config/clickhouse.xml.template", "utf8"), limits = /<constraints>(.*?)<\/constraints>/s.exec(template)![1]!;
  const most = new Map([...limits.matchAll(/<(\w+)><min>\d+<\/min><max>(\d+)<\/max>/g)].map((m) => [m[1]!, Number(m[2])]));
  expect(most.get("max_threads")).toBe(2);
  const asks = ["dashboard", "limits", "agents", "forecast"].flatMap((dir) => [...new Bun.Glob("**/*.ts").scanSync("src/" + dir)].flatMap((file) =>
    [...readFileSync(`src/${dir}/${file}`, "utf8").matchAll(/\b(max_\w+)\s*=\s*(\d+)/g)].map((m) => ({ file, name: m[1]!, value: Number(m[2]) }))));
  expect(asks.filter((x) => x.name === "max_threads").length).toBeGreaterThan(0);
  expect(asks.filter((x) => most.has(x.name) && (x.value > most.get(x.name)! || x.value < 1))).toEqual([]);
});

test("the bars: a week of hours, the weeks before it, thirty days of six hours; the time since a kept copy is unknown", () => {
  const v = TL.bars(base, "7d", 0, at), before = TL.bars(base, "7d", 1, at), month = TL.bars(base, "30d", 0, at);
  expect([v.t.length, v.both.length, v.t[167], v.t[168]]).toEqual([169, 168, SATURDAY, SATURDAY + H]);
  expect(before.t[168]).toBe(v.t[0]);
  expect(plain(v.both)).toEqual(base.hours.both.slice(-168));
  expect(plain(month.both)).toEqual(base.six.both);
  expect([TL.older(base, "7d", v), TL.older(base, "7d", TL.bars(base, "7d", 4, at)), TL.older(base, "30d", month)]).toEqual([true, false, false]);
  const oldest = TL.bars(base, "7d", 4, at); // it reaches back past what the store holds
  expect([oldest.both.length, oldest.both[0], oldest.both[167]]).toEqual([168, null, base.hours.both.at(-168 * 4 - 1)]);
  const later = TL.bars(base, "7d", 0, at + 3 * H);
  expect(plain(later.both.slice(-4))).toEqual([base.hours.both.at(-1), null, null, null]);
  expect(plain(TL.bars(base, "30d", 0, at + 7 * H).both.slice(-3))).toEqual([base.six.both.at(-1), null, null]);
});

test("the days stand at Israel's midnights in the weeks the clock changes", () => {
  for (const [change, long] of [[SPRING, 23], [AUTUMN, 25]] as const) {
    const night = change - 2 * H;
    expect(plain(TL.midnights(night - 12 * H, night + 36 * H))).toEqual([night - DAY, night, night + long * H, night + long * H + DAY]);
  }
});

test("a card's words: now, late, never seen, none, too little history, and a copy that could not be renewed", () => {
  const card = (c: object, id = "m1", now = at) => plain(TL.facts({ ...base, [id]: { now: 3, hour: 5, usual: 4, heard: at, late: false, ...c } }, id, now));
  expect(card({})).toEqual({ big: "3", unit: "working now", note: "5 in the last hour", quiet: "usually 4" });
  expect(card({ usual: null }).quiet).toBe("");
  expect(card({ usual: 0 }).quiet).toBe("usually none");
  expect(card({ now: 0, hour: 0 })).toMatchObject({ big: "0", note: "0 in the last hour" });
  expect(card({ late: true, heard: at - 2 * H })).toMatchObject({ big: "3", old: true, unit: "at 15:37", note: "No word from this Mac since 15:37" });
  expect(card({ late: true, heard: at - 2 * DAY })).toMatchObject({ unit: "Thu 17:37", note: "No word from this Mac since Thu 17:37" });
  expect(card({ now: null, hour: null, usual: null })).toMatchObject({ big: "No reading", note: "Nothing from this Mac in the last 30 days" });
  expect(card({}, "m1", at + 20 * MIN)).toMatchObject({ big: "3", old: true, unit: "at 17:37", note: "" }); // never "working now"
  expect(plain(TL.facts({ ...base, m1: { ...base.m1, late: true }, both: { now: 6, hour: 9, usual: null } }, "both", at))).toMatchObject({ big: "6", quiet: "M1 not counted" });
  expect(TL.facts(TL.blank(at), "m1", at).big).toBe("");
  expect(TL.facts(TL.blank(at, null), "m1", at)).toMatchObject({ big: "No reading", note: "" });
});

test("the readout says what is counted once and what is not counted; the peak and the scale fit the bars", () => {
  const v = { m1: [2, null, 1, null], m4: [3, 4, 0, null], both: [4, 4, 1, null], t: [0, 1, 2, 3, 4].map((i) => SATURDAY + i * H) };
  expect([0, 1, 2, 3].map((i) => plain(TL.said(v, "both", i)))).toEqual([["4 conversations", "1 on both Macs"], ["4 conversations", "M1 not counted"], ["1 conversation"], ["No reading"]]);
  expect([plain(TL.said(v, "m1", 0)), plain(TL.said(v, "m1", 1)), plain(TL.said(v, "m4", 2))]).toEqual([["2"], ["No reading"], ["0"]]);
  expect([TL.range(v, 0, false, false), TL.range(v, 3, true, true)]).toEqual(["Sat 17:00 to 18:00", TL.range(v, 3, true, false).replace("21:00", "now")]);
  expect([TL.peak([1, 5, 5, null]), TL.peak([0, 0]), TL.peak([null])]).toEqual([1, -1, -1]);
  for (let n = 0; n < 2000; n++) { const top = TL.nice(n); expect(Number.isInteger(top) && top >= Math.max(4, n) && top <= Math.max(4, n * 1.5)).toBe(true); }
});
