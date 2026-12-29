export const H = 3_600_000, DAY = 24 * H, WEEK = 168 * H;
// Points an hour at a time; the same all through a clock hour.
export type Rate = (t: number) => number;
// What a limit's own readings say of an average week (`usual` in average.ts).
export type Usual = { weeks: number; per_h: number; rate: Rate };
export type Point = [number, number];
// From the first moment up to, not including, the second.
export type Span = [from: number, until: number];
// `closed`: later stretches in which the All models forecast has this account at 0.
export type Account = { account: string; left: number; reset: number | null; windowMs?: number; cool?: number;
  read_at?: number; blockedUntil?: number; closed?: Span[] };
export type Short = { left: number; reset: number | null; share: number };

/** The first reset strictly after now, anchored to the reported deadline. */
export const nextReset = (reset: number, now: number, windowMs = WEEK) =>
  reset + Math.max(0, Math.floor((now - reset) / windowMs) + 1) * windowMs;

// Inputs are in hub order. Stable sorting preserves that order for equal deadlines.
export function project(input: Account[], now: number, demand: number | Rate, mode?: string, short?: Short) {
  const state = input.map(a => a.reset !== null && a.reset < now
    ? { ...a, left: 100, reset: nextReset(a.reset, now, a.windowMs) } : { ...a });
  const resets: { account: string; t: number; gain: number }[] = [];
  const outages = new Map<string, Span[]>(); // from running out here to the account's own reset
  let t = now, empty_at: number | null = null, spent = 0;
  const emptyNow = (a: Account) => (a.blockedUntil ?? 0) > t;
  const blocked = (a: Account) => emptyNow(a) || !!a.closed?.some(([from, until]) => from <= t && t < until);
  const levels = () => state.map(a => blocked(a) ? 0 : a.left);
  const sum = (each: number[]) => each.reduce((all, left) => all + left, 0), total = () => sum(levels());
  const future: Point[] = [];
  // The same forecast account by account: each point of `future` has one here, and together they are its number.
  const own = state.map(a => ({ account: a.account, line: [] as Point[], serves: [] as Span[] }));
  const mark = (each: number[]) => {
    future.push([t, sum(each)]);
    own.forEach((o, i) => o.line.push([t, each[i]!]));
  };
  if (state.length) mark(levels());
  const end = now + 240 * H;
  const most = short ? short.share / 5 : Infinity;
  // A rolling unused meter has no fixed start. Only a partly spent window has a remaining budget.
  let refresh = short && short.left < 100 && short.reset && short.reset > now ? short.reset : Infinity;
  let budget = short && refresh < Infinity ? short.share * short.left / 100 : Infinity;
  const hold = budget === 0 ? { until: refresh, left: total() } : null;
  const choose = () => {
    const ready = state.filter(a => !blocked(a) && a.left > 0 && (a.cool ?? 0) <= t);
    if (mode !== "off") ready.sort((a,b) => (a.reset ?? Infinity) - (b.reset ?? Infinity));
    return budget > 0 ? ready[0] : undefined;
  };
  function refill() {
    for (const a of state) if (a.reset === t) {
      // A reset inside a closed stretch gives nothing back yet, but what was left is lost here all the same.
      if (!resets.length) spent = 100 - a.left;
      resets.push({ t, account: a.account, gain: blocked(a) ? 0 : 100 - a.left });
      a.left = 100;
      a.reset += a.windowMs ?? WEEK;
      mark(levels());
    }
  }
  refill();
  const first = choose();
  const each = state.map(a => ({ account: a.account, left: blocked(a) ? 0 : a.left, reset: a.reset,
    read_at: a.read_at ?? null, serving: a === first, ...(blocked(a) ? { blocked_by: "all" } : {}) }));
  const left = each.length ? total() : null;
  if (left === 0) empty_at = now;
  while (t < end && state.length && state.every(a => a.reset !== null && a.reset > t)) {
    const serving = choose(), rate = Math.min(typeof demand === "number" ? demand : demand(t), most);
    const exhaust = serving && rate ? t + serving.left * H / rate : Infinity;
    const pause = serving && rate ? t + budget * H / rate : Infinity;
    const hour = typeof demand === "number" ? Infinity : (Math.floor(t / H) + 1) * H;
    const next = Math.min(end, refresh, exhaust, pause, hour, ...state.map(a => a.reset!),
      ...state.map(a => a.cool && a.cool > t ? a.cool : Infinity),
      ...state.map(a => emptyNow(a) ? a.blockedUntil! : Infinity),
      ...state.flatMap(a => a.closed?.flat() ?? []).filter(edge => edge > t));
    if (serving) {
      const used = rate * (next - t) / H;
      serving.left = next === exhaust ? 0 : Math.max(0, serving.left - used);
      budget = next === pause ? 0 : Math.max(0, budget - used);
      if (!serving.left && serving.reset! > next)
        outages.set(serving.account, [...outages.get(serving.account) ?? [], [next, serving.reset!]]);
      const { serves } = own[state.indexOf(serving)]!, last = serves.at(-1);
      if (last?.[1] === t) last[1] = next; else serves.push([t, next]);
    }
    const then = levels(), before = sum(then);
    t = next;
    mark(then);
    if (before === 0) empty_at ??= t;
    // A drop to 0 waits for the refills of the same moment: with one, the pool is never empty.
    if (total() && total() !== before) mark(levels());
    if (t === refresh) budget = refresh = Infinity;
    refill();
    if (!total()) empty_at ??= t;
    if (total() !== future.at(-1)![1]) mark(levels());
  }
  const next = resets[0];
  const unused_at_reset = state.length === 1 && next && spent < 100
    ? { t: next.t, left: 100 - spent } : null;
  return { left, each, future, resets, empty_at, unused_at_reset, hold, outages, own };
}

const round = (n: number) => Math.round(n * 100) / 100;
/** The dotted line: a forecast at the average week's pace, up to where it runs out, else to the end of the running week
 * (with two accounts the later of their next resets), else, with a reset further away than is drawn, to the end of the
 * drawn time. Null where there is no such line: the level is not known, nobody can serve, or the vendor names no reset.
 * A point every three hours is enough for the eye; steps keep their own, and so does every start and end of standing still. */
export function dotted(u: Usual, p: ReturnType<typeof project>) {
  if (!p.left || p.each.some(a => a.reset === null)) return null;
  const next = new Map<string, number>();
  for (const r of p.resets) if (!next.has(r.account)) next.set(r.account, r.t);
  const until = p.empty_at ?? Math.max(...p.each.map(a => next.get(a.account) ?? Infinity)), stop = p.future.findIndex(([t, v]) => t >= until && (p.empty_at === null || v <= 0));
  const pts = stop < 0 ? p.future : p.future.slice(0, stop + 1), last = pts.length - 1;
  const still = (i: number) => pts[i]![1] === pts[i - 1]![1];
  const future = pts.filter(([t], i) => !i || i === last || t % (3 * H) === 0 || t % H !== 0 || pts[i - 1]![0] === t || pts[i + 1]![0] === t || still(i) !== still(i + 1))
    .map(([t, v]): Point => [Math.round(t), round(v)]);
  return { weeks: u.weeks, per_h: round(u.per_h), empty_at: p.empty_at === null ? null : Math.round(p.empty_at), future };
}
