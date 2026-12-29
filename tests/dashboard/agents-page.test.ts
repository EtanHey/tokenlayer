// The Agents page without a browser: how the server counts (src/agents/answer.ts), and the page's own reading of an
// answer (src/dashboard/agents.js). The page in Chrome is tested in tools-render.test.ts, the SQL on a real ClickHouse in
// tests/integration/agents-page.it.test.ts.
import { expect, setSystemTime, test } from "bun:test";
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
/** Which whole days a question for days asks for, as [the oldest, the newest] days before now's own; null for any other question. */
function daysOf(sql: string, now: number) {
  if (!sql.includes("arrayMap(i -> ('w'")) return null;
  const from = Number(/slot \* 300 >= (\d+)/.exec(sql)![1]) * 1000, to = Number([...sql.matchAll(/Milli\((\d+)\)/g)][1]![1]), ago = (t: number) => Math.round((midnight(now) - midnight(t)) / DAY);
  return [ago(from), ago(to - 1)] as [number, number];
}
/** The days asked for since the last look. */
const asked = (d: ReturnType<typeof agentsDashboard>, now: number) => d.state.asked.splice(0).map((sql) => daysOf(sql, now)!);
const hourAt = (a: AgentsAnswer, t: number, id: Mac | "both" = "m4") => a.hours[id][Math.floor((t - a.hours.from) / H)];

test("combined hours exclude writes after the last good heartbeat of a missing Mac", async () => {
  const now = midnight(Date.now(), 1) + 12 * H, hour = now - H, words = heardFrom(now);
  words.m1 = { ...words.m1, last: hour - 90 * MIN };
  const a = await answer({ now: () => now, words, writes: [
    write("m1", "late", hour + 10 * MIN), write("m4", "present", hour + 10 * MIN),
  ] });
  expect([hourAt(a, hour, "m1"), hourAt(a, hour, "m4"), hourAt(a, hour, "both")]).toEqual([null, 1, 1]);
});

test("the running hour and six-hour bar count only the Mac still reporting", async () => {
  const now = midnight(Date.now(), 1) + 12 * H + 30 * MIN, words = heardFrom(now);
  words.m4 = { ...words.m4, last: now - H };
  const a = await answer({ now: () => now, words, writes: [
    write("m4", "late", now - MIN), write("m1", "present", now - MIN),
  ] });
  for (const bars of [a.hours, a.six])
    expect([bars.m1.at(-1), bars.m4.at(-1), bars.both.at(-1)]).toEqual([1, null, 1]);
  expect([a.both.now, a.both.hour]).toEqual([1, 1]);
});

// SATURDAY is 17:00 in Israel.
const noon = SATURDAY - 5 * H;
test("heartbeat coverage: a write at 12:29 cannot change either Both bar after M4 stopped at 12:10", async () => {
  const now = noon + 30 * MIN, words = heardFrom(now);
  words.m4 = { ...words.m4, last: noon + 10 * MIN };
  const d = agentsDashboard({ now: () => now, words, writes: [write("m1", "here", now - 2 * MIN)] });
  const counts = (a: AgentsAnswer) => [a.both.hour, a.hours.both.at(-1), a.six.both.at(-1)];
  expect(counts(await settled(d))).toEqual([1, 1, 1]);
  d.state.writes!.push(write("m4", "after", now - MIN));
  expect(counts(await settled(d, again))).toEqual([1, 1, 1]);
});

test("heartbeat coverage: the noon six-hour bar excludes a missing Mac's later hours", async () => {
  const now = noon + 2 * H + 30 * MIN, words = heardFrom(now);
  words.m4 = { ...words.m4, last: noon + 10 * MIN };
  const a = await answer({ now: () => now, words, writes: [write("m1", "here", now - MIN), write("m4", "after", now - MIN)] });
  expect(a.hours.both.slice(-3)).toEqual([0, 0, 1]);
  expect([a.six.m4.at(-1), a.six.both.at(-1)]).toEqual([0, 1]);
});

test("heartbeat coverage: count through the last millisecond and union with a Mac known only by writes", async () => {
  const now = noon + 30 * MIN, last = noon + 10 * MIN, words = { m1: null, m4: { first: now - DAY, last } };
  const a = await answer({ now: () => now, words, writes: [
    write("m4", "shared", last - MIN), write("m4", "edge", last), write("m4", "edge", last + 1),
    write("m4", "after", last + 1), write("m1", "shared", now - MIN), write("m1", "here", now - 1),
  ] });
  expect([a.m4.now, a.m4.heard, a.both.hour]).toEqual([2, last, 2]);
  expect([a.hours, a.six].map(b => [b.m1.at(-1), b.m4.at(-1), b.both.at(-1)])).toEqual([[2, 2, 3], [2, 2, 3]]);
});

test("heartbeat coverage: M4 alone has a known zero before its only write, then recovers on the same handler", async () => {
  let now = noon + 30 * MIN;
  const words = { m1: null, m4: { first: now - DAY, last: noon + 10 * MIN } };
  const d = agentsDashboard({ now: () => now, words, writes: [write("m4", "after", now - MIN)] });
  const counts = (a: AgentsAnswer) => [a.m1.now, a.m4.now, a.hours.m4.at(-1), a.hours.both.at(-1), a.six.m4.at(-1), a.six.both.at(-1)];
  const late = await settled(d);
  now += MIN;
  words.m4.last = now;
  const live = await settled(d, again);
  expect([counts(late), counts(live)]).toEqual([[null, 0, 0, 0, 0, 0], [null, 1, 1, 1, 1, 1]]);
});

test("heartbeat coverage: yesterday's two cutoffs stop applying as soon as both Macs return", async () => {
  let now = noon + DAY + 30 * MIN;
  const words = heardFrom(now);
  words.m4 = { ...words.m4, last: noon + 10 * MIN };
  words.m1 = { ...words.m1, last: noon + H + 10 * MIN };
  const d = agentsDashboard({ now: () => now, words, writes: [
    write("m4", "earlier", noon - MIN), write("m4", "shared", noon + MIN), write("m4", "after", noon + 15 * MIN),
    write("m1", "shared", noon + H), write("m1", "after2", noon + H + 15 * MIN),
  ] });
  const counts = (a: AgentsAnswer) => [hourAt(a, noon - H, "both"), hourAt(a, noon, "both"), hourAt(a, noon + H, "both"), a.six.both[a.six.t.indexOf(noon)]];
  const late = await settled(d);
  now += MIN;
  d.state.words = heardFrom(now);
  const live = await settled(d, again);
  expect([counts(late), counts(live)]).toEqual([[1, 1, 1, 1], [1, 2, 2, 3]]);
});

// ---------- the server's part ----------
test("a conversation seen on both Macs counts once for both, and only counts leave the server", async () => {
  const now = SATURDAY + 37 * MIN, d = agentsDashboard({ now: () => now, words: heardFrom(now), writes: [
    write("m1", "shared", now - 2 * MIN), write("m4", "shared", now - MIN), write("m4", "solo", now - 30 * MIN), write("m1", "before", now - 61 * MIN)] });
  const r = await d.ask("/api/agents-page"), text = await r.text(), a = JSON.parse(text) as AgentsAnswer;
  expect([a.m1, a.m4, a.both].map((c) => [c.now, c.hour])).toEqual([[1, 1], [1, 2], [1, 2]]);
  expect(Object.keys(a).sort()).toEqual(["at", "both", "hours", "m1", "m4", "six", "unread"]);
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

test("without a heartbeat an expired last write leaves the same unknown answer as a cold start", async () => {
  let now = SATURDAY + 37 * MIN, lookups = 0;
  const last = now - 30 * DAY + H, words = () => ({ m1: null, m4: heardFrom(now).m4 });
  const d = agentsDashboard({ now: () => now, words: words(), writes: [write("m1", "old", last)],
    before: (sql) => { if (sql.includes("AS running,") && sql.includes(`Milli(${last})`)) lookups++; } });
  expect((await settled(d)).m1).toEqual({ now: 1, hour: null, usual: null, heard: last, late: true });

  now += 2 * H;
  d.state.words = words();
  d.state.writes = [write("m4", "here", now - MIN)];
  const warm = await settled(d, again), cold = await answer({ now: () => now, words: words(), writes: d.state.writes });
  expect(cold.m1).toEqual({ now: null, hour: null, usual: null, heard: null, late: false });
  expect(cold.both).toEqual({ now: 1, hour: 1, usual: null });
  expect(warm.m1).toEqual(cold.m1);
  expect(warm).toEqual(cold);

  const before = lookups;
  expect(await settled(d, again)).toEqual(cold);
  expect(lookups).toBe(before); // no more counts at the vanished write
  d.state.writes.push(write("m1", "back", now - MIN));
  const back = await settled(d, again);
  expect([back.m1.now, back.m1.hour, back.m1.late, back.both.now]).toEqual([1, 1, false, 2]);
});

test("a closed day is read again now and then: rows that come after every good word still reach its bar and the usual hour", async () => {
  const start = SATURDAY + 37 * MIN;
  let now = start;
  // The hour before this time of day held 2, 1, 3, 4 ... 14 conversations on the last 14 days: one of them two days ago.
  const rows = [2, 1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].flatMap((n, i) => Array.from({ length: n }, (_, k) => write("m4", `d${i}-${k}`, start - (i + 1) * DAY - 20 * MIN)));
  const late = (days: number) => Array.from({ length: 20 }, (_, k) => write("m4", `late${days}-${k}`, start - days * DAY - 20 * MIN));
  const d = agentsDashboard({ now: () => now, words: heardFrom(now), writes: rows }), step = async (ms: number) => { now += ms; d.state.words = heardFrom(now); return await settled(d, again); };
  const bar = (a: AgentsAnswer, days: number) => hourAt(a, start - days * DAY - 20 * MIN), first = await settled(d);
  expect([first.m4.usual, bar(first, 2), bar(first, 9)]).toEqual([8, 1, 9]);
  d.state.writes = [...rows, ...late(2), ...late(9)]; // both Macs gave good words long after those days
  const soon = await step(11 * MIN);
  expect([soon.m4.usual, bar(soon, 2), bar(soon, 9)]).toEqual([9, 21, 9]);
  expect(bar(await step(23 * H), 9)).toBe(9);
  expect(bar(await step(H), 9)).toBe(29);
});

test("what an open page asks for: today every minute, three closed days every ten, the older ones once a day", async () => {
  let now = midnight(SATURDAY) + 9 * H;
  const d = agentsDashboard({ now: () => now, writes: [], words: heardFrom(now) }), all: [number, number][] = [];
  const later = async (ms: number, init?: RequestInit) => { setSystemTime(now += ms); d.state.words = heardFrom(now); await settled(d, init); return asked(d, now); };
  try {
    setSystemTime(now);
    // After a start: today and yesterday, then the days before them, eight at a time and one stretch after the other.
    expect(await later(0)).toEqual([[1, 0], [9, 2], [17, 10], [25, 18], [30, 26]]);
    for (let i = 0; i < 60; i++) all.push(...await later(MIN));
    expect(all.filter(([, to]) => to === 0)).toHaveLength(60);
    expect(all.filter(([, to]) => to > 0)).toEqual(Array(6).fill([3, 1]));
    // A Refresh reads yesterday with today when it is due; nothing else goes in front of the answer.
    expect(await later(10 * MIN, again)).toEqual([[1, 0], [3, 2]]);
    // The next morning: the day that has closed, the young ones, and those that were read a day ago. The fourth was read later than that.
    expect(await later(23 * H)).toEqual([[1, 0], [3, 2], [12, 5], [20, 13], [28, 21], [30, 29]]);
  } finally { setSystemTime(); }
});

test("a Mac that comes back brings the days it was away, and they are read again then", async () => {
  let now = SATURDAY;
  const kept = now - 5 * DAY, gone = { first: now - 30 * DAY, last: kept - 12 * H }, here = () => ({ first: now - 30 * DAY, last: now - 20_000 });
  const d = agentsDashboard({ now: () => now, writes: [], words: { m1: gone, m4: here() } });
  expect(hourAt(await settled(d), kept, "m1")).toBeNull();
  asked(d, now);
  now += 15 * MIN;
  d.state.words = { m1: gone, m4: here() };
  await settled(d, again);
  expect(asked(d, now)).toEqual([[1, 0], [3, 2]]); // still away: only what is read again anyway
  now += 15 * MIN;
  d.state.words = { m1: here(), m4: here() };
  d.state.writes = [write("m1", "kept", kept + MIN)];
  const a = await settled(d, again);
  expect([hourAt(a, kept, "m1"), hourAt(a, kept + H, "m1")]).toEqual([1, 0]);
});

test("an hour the store has begun to drop is not known: after a start, and in what was kept", async () => {
  let now = SATURDAY + 37 * MIN;
  const start = now, all = Array.from({ length: 200 }, (_, i) => write("m4", "x" + i, start - 30 * DAY - 12 * H + i * 10 * MIN));
  // What a server finds that has just started: the rows of the last 30 days.
  const d = agentsDashboard({ now: () => now, words: heardFrom(now, 40), writes: all.filter((w) => w.t >= start - 30 * DAY) });
  const edge = (a: AgentsAnswer) => { const v = TL.bars(a, "7d", 4, now), i = v.t.findIndex((t: number) => t >= now - 30 * DAY); return plain(v.m4.slice(i - 3, i + 2)); };
  expect(edge(await settled(d))).toEqual([null, null, null, 6, 6]);
  now += 3 * H;
  d.state.words = heardFrom(now, 40);
  const a = await settled(d, again);
  expect(edge(a)).toEqual([null, null, null, 6, 6]);
  expect(a.six.t[0]!).toBeGreaterThan(now - 30 * DAY); // the 30 days of six-hour bars never reach that far
});

test("the first answer waits for today and yesterday only; what is not read yet is unknown, never 0 and never a usual hour", async () => {
  let gate = Promise.withResolvers<void>();
  const now = SATURDAY + 37 * MIN, end = await answer({ now: () => now }), read = async () => await (await d.ask("/api/agents-page")).json() as AgentsAnswer;
  // Every stretch of older days is held until the answer before it was looked at.
  const d = agentsDashboard({ now: () => now, before: (sql) => Number(/slot \* 300 >= (\d+)/.exec(sql)?.[1] ?? Infinity) * 1000 < midnight(now, 1) ? gate.promise : undefined });
  const seen = [await read()], since = (a: AgentsAnswer) => a.unread.at(-1)?.[1] ?? 0;
  while (seen.at(-1)!.unread.length && seen.length < 9) {
    const held = gate;
    gate = Promise.withResolvers();
    held.resolve();
    let a = await read();
    for (let i = 0; since(a) === since(seen.at(-1)!) && i < 500; i++) { await Bun.sleep(1); a = await read(); }
    seen.push(a);
  }
  expect(end.unread).toEqual([]);
  expect(seen.map((a) => a.unread)).toEqual([...[1, 9, 17, 25].map((n) => [[midnight(now, 30), midnight(now, n), false] as [number, number, boolean]]), []]); // on their way
  for (const a of seen) {
    expect([a.m1.now, a.m1.hour, a.both.now, a.both.hour]).toEqual([end.m1.now, end.m1.hour, end.both.now, end.both.hour]);
    expect(a.both.usual).toBe(since(a) > midnight(now, 14) ? null : end.both.usual);
    for (const id of ["m1", "m4", "both"] as const) {
      expect(a.hours[id]).toEqual(end.hours[id].map((n, i) => end.hours.from + i * H < since(a) ? null : n));
      expect(a.six[id]).toEqual(end.six[id].map((n, i) => end.six.t[i]! < since(a) ? null : n));
    }
  }
  expect(end.both.usual).toBeGreaterThan(0);
});

test("a stretch that always times out is tried smaller, and full again once one went through", async () => {
  const now = SATURDAY + 37 * MIN, tries: [number, number][] = [];
  const d = agentsDashboard({ now: () => now, before: (sql) => { const x = daysOf(sql, now); if (x) tries.push(x); if (x && x[0] - x[1] >= 4) throw Error("Timeout exceeded"); } }); // five days are too many
  const a = await settled(d);
  expect(tries.filter(([, to]) => to > 0).slice(0, 5)).toEqual([[9, 2], [5, 2], [13, 6], [9, 6], [17, 10]]);
  expect(a.unread).toEqual([]);
  expect(a.both.usual).toBeGreaterThan(0);
});

test("one day that always fails is a hole of its own: the days before it are read, and it is tried again later, alone", async () => {
  let now = SATURDAY + 37 * MIN, bad = true;
  const d = agentsDashboard({ now: () => now, before: (sql) => { const x = daysOf(sql, now); if (bad && x && x[0] >= 5 && x[1] <= 5) throw Error("Timeout exceeded"); } });
  const end = await answer({ now: () => now }), a = await settled(d), hole = [midnight(now, 5), midnight(now, 4)] as const, inside = (t: number) => t >= hole[0] && t < hole[1];
  expect(a.hours.both.filter((n) => n === null)).toHaveLength(24); // the hours of that one day
  expect(a.unread).toEqual([[...hole, true]]);
  for (const id of ["m1", "m4", "both"] as const) {
    expect(a.hours[id]).toEqual(end.hours[id].map((n, i) => inside(end.hours.from + i * H) ? null : n));
    expect(a.six[id]).toEqual(end.six[id].map((n, i) => inside(end.six.t[i]!) ? null : n));
  }
  expect(a.both.usual).toBeGreaterThan(0); // from the thirteen other days
  asked(d, now);
  now += 4 * MIN;
  await settled(d, again);
  expect(asked(d, now)).toEqual([[0, 0]]);
  bad = false;
  now += 2 * MIN;
  expect((await settled(d, again)).unread).toEqual([]);
  expect(asked(d, now)).toEqual([[0, 0], [5, 5]]);
});

test("a yesterday that cannot be read does not keep today's numbers away", async () => {
  let now = SATURDAY + 37 * MIN, bad = false;
  const d = agentsDashboard({ now: () => now, before: (sql) => { const x = daysOf(sql, now); if (bad && x && x[0] >= 1 && x[1] <= 1) throw Error("Timeout exceeded"); } });
  await settled(d);
  bad = true;
  for (const later of [11 * MIN, MIN]) { now += later; await settled(d, again); } // the first Refresh reads it with today, the next one does without
  expect((await settled(d)).at).toBe(now);
  const young = agentsDashboard({ now: () => now, before: (sql) => { const x = daysOf(sql, now); if (x && x[0] >= 1 && x[1] <= 1) throw Error("Timeout exceeded"); } });
  expect((await young.ask("/api/agents-page")).status).toBeGreaterThanOrEqual(500);
  const a = await settled(young);
  expect([a.both.now! > 0, a.unread]).toEqual([true, [[midnight(now, 1), midnight(now), true]]]);
});

test("when every older read fails, today's numbers stand, the store is left in peace, and all of it comes once it can", async () => {
  let now = SATURDAY + 37 * MIN, slow = true, tries = 0;
  const d = agentsDashboard({ now: () => now, before: (sql) => { const x = daysOf(sql, now); if (x) tries++; if (slow && x && x[1] > 0) throw Error("Timeout exceeded"); } });
  const a = await settled(d);
  expect([a.unread, a.both.now! > 0, a.both.usual, tries]).toEqual([[[midnight(now, 30), midnight(now, 1), true]], true, null, 6]); // 8, 4, 2 and 1 days, and one other day
  now += 2 * MIN;
  expect([(await settled(d, again)).at, tries]).toEqual([now, 7]); // today alone
  slow = false;
  now += 4 * MIN;
  expect((await settled(d, again)).unread).toEqual([]);
});

test("never more than two questions at once, and today's answer waits for no older day", async () => {
  let now = SATURDAY + 37 * MIN, running = 0, most = 0, gate: Promise<void> | undefined;
  const d = agentsDashboard({ now: () => now, words: { m1: { first: 1, last: now - H }, m4: { first: 1, last: now - 2 * H } }, before: async (sql) => {
    most = Math.max(most, ++running);
    try { await Bun.sleep(1); if ((daysOf(sql, now)?.[1] ?? 0) > 0) await gate; } finally { running--; }
  } });
  await settled(d);
  now += 11 * MIN;
  await Promise.all([settled(d, again), settled(d, again), settled(d)]);
  expect(most).toBe(2);
  // The older days are held at the store: a Refresh still brings today's new numbers.
  const held = Promise.withResolvers<void>();
  gate = held.promise;
  for (let i = 0; i < 3; i++) {
    now += 11 * MIN;
    const ask = async (init?: RequestInit) => await (await d.ask("/api/agents-page", init)).json() as AgentsAnswer;
    let a = await ask(again);
    for (let k = 0; a.at !== now && k < 300; k++) { await Bun.sleep(1); a = await ask(); }
    expect(a.at).toBe(now);
  }
  expect([running, most]).toEqual([1, 2]);
  held.resolve();
  await settled(d);
});

test("two late Macs an older stretch finds are counted one after the other: a Refresh's first question goes at once", async () => {
  const now = SATURDAY + 37 * MIN, held = Promise.withResolvers<void>(), sent: string[] = [];
  // Neither Mac ever gave a word, and both wrote last five days ago. The counts at those moments are held at the store.
  const kind = (sql: string) => sql.includes("_settled") ? "clock" : sql.includes("AS running,") && !sql.includes(`Milli(${now})`) ? "late" : "";
  const d = agentsDashboard({ now: () => now, words: { m1: null, m4: null }, writes: [write("m1", "a", now - 5 * DAY), write("m4", "b", now - 5 * DAY - H)],
    before: async (sql) => { if (kind(sql)) sent.push(kind(sql)); if (kind(sql) === "late") await held.promise; } });
  await d.ask("/api/agents-page");
  for (let i = 0; !sent.includes("late") && i < 300; i++) await Bun.sleep(1);
  await d.ask("/api/agents-page", again);
  await Bun.sleep(5);
  expect(sent.slice(0, 3)).toEqual(["clock", "late", "clock"]);
  held.resolve();
  const a = await settled(d);
  expect([a.m1.now, a.m1.heard, a.m4.now, a.m4.heard]).toEqual([1, now - 5 * DAY, 1, now - 5 * DAY - H]);
});

for (const [what, late] of [["the counts of now", false], ["a late Mac's count", true]] as const)
  test(`a failed count changes nothing: ${what} cannot be read, the days can, and an older stretch ends after it`, async () => {
    let now = SATURDAY + 37 * MIN, gate: Promise<void> | undefined, fail = false;
    const word = now - 2 * H, words = () => ({ m1: late ? { first: now - 30 * DAY, last: word } : heardFrom(now).m1, m4: heardFrom(now).m4 });
    const rows = [write("m4", "a", now - MIN), write("m1", "b", word - MIN)];
    const d = agentsDashboard({ now: () => now, words: words(), writes: rows, before: async (sql) => {
      if ((daysOf(sql, now)?.[1] ?? 0) > 0) await gate;
      if (fail && sql.includes("AS running,") && sql.includes(`Milli(${now})`) !== late) { fail = false; throw Error("offline"); }
    } });
    await settled(d);
    const held = Promise.withResolvers<void>(), ask = async (init?: RequestInit) => await d.ask("/api/agents-page", init);
    gate = held.promise; // the older days that are due wait at the store
    now += 11 * MIN;
    d.state.words = words();
    await ask(again);
    await Bun.sleep(5);
    const before = await (await ask()).json() as AgentsAnswer;
    expect([before.at, before.m4.hour, before.hours.m4.at(-1)]).toEqual([now, 1, 1]);
    now += MIN;
    d.state.words = words();
    d.state.writes = [...rows, ...Array.from({ length: 5 }, (_, i) => write("m4", "new" + i, now - 30_000))];
    fail = true;
    await ask(again);
    await Bun.sleep(5);
    expect([fail, (await ask()).headers.get("X-Tokenlayer-Old")]).toEqual([false, "1"]);
    held.resolve();
    expect(await settled(d)).toEqual(before);
    expect((await settled(d, again)).hours.m4.at(-1)).toBe(6);
  });

test("the day read of a build that failed ends after the next build: the newer rows stay", async () => {
  let now = SATURDAY + 37 * MIN, fail = false, gate: Promise<void> | undefined, behind: Promise<void> | undefined;
  const rows = [write("m4", "a", now - MIN)], first = Promise.withResolvers<void>(), stretch = Promise.withResolvers<void>();
  const d = agentsDashboard({ now: () => now, words: heardFrom(now), writes: rows, before: async (sql) => {
    if (fail && sql.includes("AS running,")) { fail = false; throw Error("offline"); }
    const x = daysOf(sql, now);
    if (x) await (x[1] > 0 ? behind : gate);
  } });
  await settled(d);
  fail = true;
  gate = first.promise;
  now += MIN;
  await d.ask("/api/agents-page", again); // its counts fail, its day read is held
  await Bun.sleep(5);
  expect([fail, (await d.ask("/api/agents-page")).headers.get("X-Tokenlayer-Old")]).toEqual([false, "1"]);
  gate = undefined;
  behind = stretch.promise; // the older days that are due again wait behind the next answer, and give it anew when they are there
  now += 11 * MIN;
  d.state.words = heardFrom(now);
  d.state.writes = [...rows, write("m4", "b", now - MIN)];
  await d.ask("/api/agents-page", again);
  await Bun.sleep(5);
  const next = await (await d.ask("/api/agents-page")).json() as AgentsAnswer;
  expect([next.at, next.hours.m4.at(-1)]).toEqual([now, 2]);
  first.resolve();
  await Bun.sleep(5);
  stretch.resolve();
  expect(await settled(d)).toEqual(next);
});

test("a yesterday that fails for a build that is over does not count against the one read since", async () => {
  let now = SATURDAY + 37 * MIN, step = 0;
  const held = Promise.withResolvers<void>(), d = agentsDashboard({ now: () => now, before: async (sql) => {
    if (step === 1 && sql.includes("AS running,")) throw Error("offline");
    if (step === 1 && daysOf(sql, now)) { await held.promise; throw Error("Timeout exceeded"); }
  } });
  await settled(d);
  step = 1;
  now += 11 * MIN;
  await d.ask("/api/agents-page", again);
  await Bun.sleep(5);
  step = 2;
  now += MIN;
  await settled(d, again); // reads yesterday
  held.resolve();
  await Bun.sleep(5);
  asked(d, now);
  now += 11 * MIN;
  await settled(d, again);
  expect(asked(d, now)[0]).toEqual([1, 0]);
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
  // The count that was asked for failed: the old answer comes with 200, and says at once that it is the old one.
  const failed = await d.ask("/api/agents-page");
  expect([failed.status, failed.headers.get("X-Tokenlayer-Old"), failed.headers.get("X-Tokenlayer-Pending"), (await failed.json() as AgentsAnswer).at]).toEqual([200, "1", null, first.at]);
  down = false;
  const next = await d.ask("/api/agents-page", again);
  expect([next.headers.get("X-Tokenlayer-Old"), next.headers.get("X-Tokenlayer-Pending")]).toEqual([null, "1"]); // not known yet
  expect((await settled(d)).at).toBe(now);
  expect((await d.ask("/api/agents-page")).headers.get("X-Tokenlayer-Old")).toBeNull();
  // Nothing was ever read: the page is told so, and gets no numbers.
  expect((await agentsDashboard({ before: () => { throw Error("offline"); } }).ask("/api/agents-page")).status).toBeGreaterThanOrEqual(500);
});

// ---------- the page's part ----------
const base = await answer({ now: () => SATURDAY + 37 * MIN }), at = base.at;

test("a half answer never reaches the page", () => {
  expect(plain(TL.usable({ ...base, extra: 1 }))).toEqual(plain(base));
  const spoil = (change: (a: any) => void) => { const a = plain(base); change(a); return TL.usable(a); };
  for (const change of [(a: any) => { delete a.m1; }, (a: any) => { a.m1.now = "3"; }, (a: any) => { a.m4.now = -1; }, (a: any) => { a.m4.hour = null; }, (a: any) => { a.hours.m1.pop(); },
    (a: any) => { a.six.both[3] = 1.5; }, (a: any) => { a.six.t[4] = a.six.t[3]; }, (a: any) => { a.at = null; }, (a: any) => { delete a.unread; }, (a: any) => { a.unread = [[2, 1, true]]; }, (a: any) => { a.unread = [[1, 2]]; },(a: any) => { a.hours.from += 5; }, (a: any) => { a.m1.late = true; a.m1.heard = null; }])
    expect([String(change), spoil(change)]).toEqual([String(change), null]);
  expect(TL.usable(null)).toBeNull();
});

test("days the server has not read yet are drawn from the answer before; a day it did read is not", () => {
  const since = midnight(at, 1), cut = (a: any) => { for (const id of ["m1", "m4", "both"]) { a.hours[id] = a.hours[id].map((n: any, i: number) => a.hours.from + i * H < since ? null : 7); a.six[id] = a.six[id].map((n: any, i: number) => a.six.t[i] < since ? null : 7); } return { ...a, unread: [[a.hours.from - H, since, false]] }; };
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

test("a bar without a count says why: on its way, could not be read, or not known", () => {
  const start = (n: number) => midnight(at, n), cut = { ...base, unread: [[start(6), start(4), false], [start(3), start(2), true]] };
  for (const span of ["7d", "30d"]) {
    const why = (missed: boolean) => { const v = TL.bars(cut, span, 0, at, missed); return [6, 5, 4, 3, 2].map((n) => v.gap[v.t.findIndex((t: number) => t > start(n) + 7 * H) - 1]); };
    expect(why(false)).toEqual(["wait", "wait", "", "lost", ""]);
    expect(why(true)).toEqual(["lost", "lost", "", "lost", ""]); // the page's own question failed: nothing is on its way
  }
  // The time since a kept copy is on its way, and so is everything before the first answer.
  expect(plain(TL.bars(base, "7d", 0, at + 2 * H).gap.slice(-3))).toEqual(["", "wait", "wait"]);
  expect([TL.blank(at), TL.blank(at, null)].map((b) => [...new Set(TL.bars(b, "7d", 0, at).gap)])).toEqual([["wait"], ["lost"]]);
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
  const v = { m1: [2, null, 1, null], m4: [3, 4, 0, null], both: [4, 4, 1, null], t: [0, 1, 2, 3, 4].map((i) => SATURDAY + i * H), gap: ["", "", "", ""] };
  expect([0, 1, 2, 3].map((i) => plain(TL.said(v, "both", i)))).toEqual([["4 conversations", "1 on both Macs"], ["4 conversations", "M1 not counted"], ["1 conversation"], ["No reading"]]);
  expect([plain(TL.said(v, "m1", 0)), plain(TL.said(v, "m1", 1)), plain(TL.said(v, "m4", 2))]).toEqual([["2"], ["No reading"], ["0"]]);
  expect(["", "wait", "lost"].map((why) => plain(TL.said({ ...v, gap: Array(4).fill(why) }, "m1", 1)))).toEqual([["No reading"], ["Reading…"], ["Could not be read"]]);
  // The fixture picks a recent Saturday at 17:00 in Israel, always the same calendar day in UTC.
  const saturday = new Date(SATURDAY);
  const month = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ")[saturday.getUTCMonth()];
  const dated = `Sat ${saturday.getUTCDate()} ${month}, 20:00 to `;
  expect([TL.range(v, 0, false, false), TL.range(v, 3, true, false), TL.range(v, 3, true, true)])
    .toEqual(["Sat 17:00 to 18:00", dated + "21:00", dated + "now"]);
  expect([TL.peak([1, 5, 5, null]), TL.peak([0, 0]), TL.peak([null])]).toEqual([1, -1, -1]);
  for (let n = 0; n < 2000; n++) { const top = TL.nice(n); expect(Number.isInteger(top) && top >= Math.max(4, n) && top <= Math.max(4, n * 1.5)).toBe(true); }
});
