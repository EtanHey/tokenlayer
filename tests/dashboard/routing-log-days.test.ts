// The Routing log's day headings: "Yesterday" is the calendar day before today in Israel, not the moment 24 hours ago.
// The page's own drawLog() runs here with a stand-in page around it. The clock-change days are looked up in this year's
// calendar, so the file holds no fixed date.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const MIN = 60_000, HOUR = 60 * MIN;
const source = readFileSync("src/dashboard/routing.js", "utf8");
const drawLog = source.match(/^  const RES = \{[\s\S]*?^  function drawLog\(\) \{[\s\S]*?^  \}$/m)?.[0];
if (!drawLog) throw Error("routing.js has no drawLog() after its RES table");

let clock = 0;
class PageDate extends Date { static override now() { return clock; } }
const box = { innerHTML: "" }, tabs = { innerHTML: "" };
const ctx: any = createContext({ Intl, Date: PageDate, box, tabs });
runInContext(readFileSync("src/dashboard/model-families.js", "utf8"), ctx);
runInContext(source, ctx);
runInContext(`{
  let state = null, logKind = "All";
  const open = new Set(), esc = String, labelOf = String;
  const $ = (id) => id === "#log-list" ? box : tabs;
  const setList = (list, html) => { list.innerHTML = html; };
${drawLog}
  globalThis.draw = (events) => { state = { events }; drawLog(); };
}`, ctx);

/** The headings the log shows at `now` for one entry at each of these times, top to bottom. */
function headings(now: number, times: number[]): string[] {
  clock = now;
  ctx.draw(times.map((t, i) => ({ op: `op-${i}`, stage: "off", status: "readback", at: new Date(t).toISOString() })));
  return [...box.innerHTML.matchAll(/<div class="day">(.*?)<\/div>/g)].map((m) => m[1]!);
}

// A calendar day is its noon in UTC, so stepping from one to the next never meets a clock change.
const words = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });
const name = (day: number) => words.format(day);
const next = (day: number, n = 1) => day + n * 24 * HOUR;
const wall = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", day: "numeric", hour: "2-digit", hourCycle: "h23" });
/** The instant Israel's clock starts this calendar day: midnight there is 21:00 or 22:00 UTC the evening before. */
function midnight(day: number): number {
  const at = [day - 15 * HOUR, day - 14 * HOUR].find((t) => {
    const p = Object.fromEntries(wall.formatToParts(t).map((x) => [x.type, Number(x.value)]));
    return p.hour === 0 && p.day === new Date(day).getUTCDate();
  });
  if (at === undefined) throw Error("no Israel midnight for " + name(day));
  return at;
}
const year = new Date().getUTCFullYear();
const days: number[] = [];
for (let d = new Date(0).setUTCFullYear(year, 0, 1) + 12 * HOUR; new Date(d).getUTCFullYear() === year; d = next(d)) days.push(d);
const lasting = (hours: number) => days.filter((d) => midnight(next(d)) - midnight(d) === hours * HOUR);

test("the calendar has one 23-hour Friday and one 25-hour Sunday", () => {
  expect(lasting(23).map((d) => name(d).slice(0, 3))).toEqual(["Fri"]);
  expect(lasting(25).map((d) => name(d).slice(0, 3))).toEqual(["Sun"]);
});

test("just after the short Friday of the spring clock change, Friday is Yesterday and Thursday is only a date", () => {
  const friday = lasting(23)[0]!, thursday = next(friday, -1), saturday = next(friday);
  const now = midnight(saturday) + 30 * MIN;
  expect(headings(now, [now - 10 * MIN, midnight(friday) + 15 * HOUR, midnight(thursday) + 15 * HOUR]))
    .toEqual(["Today, " + name(saturday), "Yesterday, " + name(friday), name(thursday)]);
});

test("late on the long Sunday of the autumn clock change, Saturday is still Yesterday", () => {
  const sunday = lasting(25)[0]!, saturday = next(sunday, -1), friday = next(sunday, -2);
  const now = midnight(next(sunday)) - 30 * MIN;
  expect(headings(now, [now - 10 * MIN, midnight(saturday) + 15 * HOUR, midnight(friday) + 15 * HOUR]))
    .toEqual(["Today, " + name(sunday), "Yesterday, " + name(saturday), name(friday)]);
});

test("on an ordinary day the three headings are Today, Yesterday and a date", () => {
  const day = days[14]!, now = midnight(day) + 15 * HOUR;
  expect(headings(now, [now - HOUR, now - 24 * HOUR, now - 48 * HOUR]))
    .toEqual(["Today, " + name(day), "Yesterday, " + name(next(day, -1)), name(next(day, -2))]);
});

test("in the first minute after midnight, an entry two minutes old is Yesterday's", () => {
  const day = days[14]!, now = midnight(day) + 30_000;
  expect(headings(now, [now - 10_000, now - 2 * MIN]))
    .toEqual(["Today, " + name(day), "Yesterday, " + name(next(day, -1))]);
});

test("on every day of the year, from its first second to its last, Yesterday is the date before", () => {
  const wrong: string[] = [];
  for (const day of days) {
    const start = midnight(day), end = midnight(next(day));
    const times = [start, midnight(next(day, -1)), midnight(next(day, -2))];
    const want = ["Today, " + name(day), "Yesterday, " + name(next(day, -1)), name(next(day, -2))].join(" | ");
    for (const now of [start, start + 30 * MIN, end - 30 * MIN, end - 1]) {
      const got = headings(now, times).join(" | ");
      if (got !== want) wrong.push(`${got} (wanted ${want})`);
    }
  }
  expect(wrong).toEqual([]);
});
