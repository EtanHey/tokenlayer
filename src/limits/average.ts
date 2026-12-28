// An average week: how fast a limit is used when his last weeks are any guide, for the dotted line beside the dashed one
// of the last 24 hours. One definition for every limit; the words for it stand in docs/dashboard-data.md.
//  1. A week's pace is the points used in it, divided by its hours in which somebody could serve.
//  2. The average pace is the middle one of up to four weeks (of an even number, halfway between the two in the middle),
//     so one week of five times the use does not move it. Fewer than two full weeks: there is none.
//  3. It is laid over the hours of his week, in Israel's time: busy hours take more of it, nights less.
import { holdsOf, timeline, validReading, type Sample, type Series } from "./history";
import { H, WEEK, type Span, type Usual } from "./project";

export const WEEKS = 4;
const FEWEST = 2;
/** A week counts when the account was read before the week began, half of the week is known (its start may lie in a gap),
 * and somebody could serve for a day of it. */
const KNOWN = 84 * H, SERVED = 24;
/** Readings further apart than this left a gap (as in `timeline`). */
const GAP = 2 * H;
/** In the shape, an hour counts for at most this many times its own week's pace, and what one hour says is mixed with what
 * that hour says on every day, which weighs as much as this many weeks. */
const CAP = 3, PULL = 2;

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const local = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", weekday: "short", hour: "2-digit", hourCycle: "h23" });
/** Which of the 168 hours of his week a time is in. Israel's clocks change by whole hours, so a UTC hour is in one of them. */
export function hourOfWeek(t: number) {
  const said = local.format(t);
  return DAYS.indexOf(said.slice(0, 3)) * 24 + Number(said.slice(-2));
}

const join = (spans: Span[]) => {
  const out: [number, number][] = [];
  for (const [from, until] of spans.filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], until);
    else out.push([from, until]);
  }
  return out;
};
/** What is left of joined spans without the others. */
const without = (spans: Span[], others: Span[]) => {
  let rest = spans;
  for (const [a, b] of join(others)) rest = rest.flatMap(([from, until]): Span[] =>
    b <= from || a >= until ? [[from, until]] : [[from, Math.min(a, until)] as const, [Math.max(b, from), until] as const].filter(([x, y]) => y > x) as Span[]);
  return rest;
};
const within = (spans: Span[], from: number, until: number) =>
  spans.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(b, until) - Math.max(a, from)), 0);

/** Points used and hours in which somebody could serve, per hour of [from, end), and the time in which a level was known. */
function use(series: Series[], from: number, end: number, short: Sample[]) {
  const used = Array<number>((end - from) / H).fill(0);
  const known: Span[] = [], serving: Span[] = [];
  const add = (a: number, b: number, points: number) => {
    if (b <= a) { if (a >= from && a < end) used[Math.floor((a - from) / H)]! += points; return; }
    for (let i = Math.max(0, Math.floor((a - from) / H)); i < used.length && from + i * H < b; i++)
      used[i]! += points * within([[a, b]], from + i * H, from + (i + 1) * H) / (b - a);
  };
  for (const s of series) {
    const events = timeline({ rows: s.rows, saved: s.saved, refills: s.refills }, end), own: Span[] = [];
    let low = events[0]?.left ?? 0;
    events.forEach((e, i) => {
      const p = events[i - 1];
      if (p) {
        // Of a meter we only look at, nobody knows what was used before a reset inside a gap: that time says nothing.
        const lost = s.refills === false && p.left > 0 && (e.step ? e.gap === "unknown" || e.at - p.at > GAP : e.at - p.at > WEEK);
        if (!lost) {
          known.push([p.at, e.at]);
          if (p.left > 0) own.push([p.at, e.at]);
          if (!e.step) add(p.at, e.at, Math.max(0, low - e.left));
        }
      }
      low = e.step ? 100 : Math.min(low, e.left);
    });
    // An account of the hub that nobody asks is not used either.
    const last = events.at(-1);
    if (last && s.refills !== false) {
      known.push([last.at, end]);
      if (last.left > 0) own.push([last.at, end]);
    }
    // Fable stops while the account's All models week is empty.
    const all = s.all ? timeline(s.all, end) : [];
    serving.push(...without(own, all.flatMap((e, i): Span[] => e.left === 0 ? [[e.at, all[i + 1]?.at ?? end]] : [])));
  }
  const open = without(join(serving), holdsOf(short));
  return { used, known: join(known), served: used.map((_, i) => within(open, from + i * H, from + (i + 1) * H) / H) };
}

/** The middle one; of an even number halfway between the two in the middle. */
const middle = (all: number[]) => {
  const s = [...all].sort((a, b) => a - b), i = s.length >> 1;
  return s.length % 2 ? s[i]! : (s[i - 1]! + s[i]!) / 2;
};
const sum = (all: number[]) => all.reduce((a, b) => a + b, 0);

type Week = { used: number[]; served: number[]; slots: number[]; pace: number };
/** How his use lies over the 168 hours of the week, 1 on average. Every week counts by its own pace, so a wild one weighs
 * no more than the others. */
function shapeOf(weeks: Week[]) {
  const n = Array<number>(168).fill(0), o = [...n], dayN = Array<number>(24).fill(0), dayO = [...dayN];
  for (const w of weeks) if (w.pace > 0) w.slots.forEach((slot, i) => {
    const served = w.served[i]!, x = Math.min(CAP * served, w.used[i]! / w.pace);
    n[slot]! += x; o[slot]! += served;
    dayN[slot % 24]! += x; dayO[slot % 24]! += served;
  });
  // An hour and its neighbours: he does not start on the stroke of nine.
  const smooth = (a: number[], i: number) => (a.at(i - 1)! + 2 * a[i]! + a[(i + 1) % a.length]!) / 4;
  const day = dayN.map((_, i) => smooth(dayO, i) ? smooth(dayN, i) / smooth(dayO, i) : 1);
  let shape = n.map((_, i) => (smooth(n, i) + PULL * day[i % 24]!) / (smooth(o, i) + PULL));
  // 1 on average with no hour above CAP: bringing the average back lifts a trimmed hour again, so both until they hold.
  for (let round = 0; round < 20; round++) {
    const mean = sum(shape) / 168;
    if (!mean) return Array<number>(168).fill(1);
    shape = shape.map(x => Math.min(CAP, x / mean));
    if (Math.abs(sum(shape) / 168 - 1) < 1e-3) break;
  }
  // With use in few hours all of those stand at CAP and the average is still below 1. What the cap took away goes to the
  // other hours, by the room each has left, so a whole week always takes the pace of a week.
  // Never below 0: an average a rounding error above 1 would give an unused hour a negative rate, which has no forecast.
  const mean = sum(shape) / 168, share = Math.max(0, (1 - mean) / (CAP - mean));
  return shape.map(x => x + (CAP - x) * share);
}

/** The average week of a limit from its accounts' readings up to `end`, the start of a UTC day. Null: no two full weeks. */
export function usual(series: Series[], end: number, short: Sample[] = []): Usual | null {
  const from = end - WEEKS * WEEK;
  // A seed can join the line to the first reading, but its inferred refill alone says nothing about these weeks.
  if (!series.some(s => s.rows.some(r => r.at >= from && r.at < end && validReading(r)))) return null;
  const { used, known, served } = use(series, from, end, short);
  if (!known.length) return null;
  const weeks: Week[] = [];
  for (let k = 0; k < WEEKS; k++) {
    const start = from + k * WEEK, part = <T>(all: T[]) => all.slice(k * 168, (k + 1) * 168), hours = sum(part(served));
    if (known[0]![0] > start || within(known, start, start + WEEK) < KNOWN || hours < SERVED) continue;
    weeks.push({ used: part(used), served: part(served), pace: sum(part(used)) / hours,
      slots: Array.from({ length: 168 }, (_, i) => hourOfWeek(start + i * H)) });
  }
  if (weeks.length < FEWEST) return null;
  const per_h = middle(weeks.map(w => w.pace)), shape = shapeOf(weeks);
  return { weeks: weeks.length, per_h, rate: t => per_h * shape[hourOfWeek(t)]! };
}
