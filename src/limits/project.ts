export const H = 3_600_000, WEEK = 168 * H;
export type Point = [number, number];
// From the first moment up to, not including, the second.
export type Span = [from: number, until: number];
// `closed`: later stretches in which the All models forecast has this account at 0.
export type Account = { account: string; left: number; reset: number | null; cool?: number;
  read_at?: number; blockedUntil?: number; closed?: Span[] };
export type Short = { left: number; reset: number | null; share: number };

export const nextWeek = (reset: number, now: number) =>
  reset + Math.max(0, Math.floor((now - reset) / WEEK) + 1) * WEEK;

// Inputs are in hub order. Stable sorting preserves that order for equal deadlines.
export function project(input: Account[], now: number, demand: number, mode?: string, short?: Short) {
  const state = input.map(a => a.reset !== null && a.reset < now
    ? { ...a, left: 100, reset: nextWeek(a.reset, now) } : { ...a });
  const resets: { account: string; t: number; gain: number }[] = [];
  const outages = new Map<string, Span[]>(); // from running out here to the account's own reset
  let t = now, empty_at: number | null = null, spent = 0;
  const emptyNow = (a: Account) => (a.blockedUntil ?? 0) > t;
  const blocked = (a: Account) => emptyNow(a) || !!a.closed?.some(([from, until]) => from <= t && t < until);
  const total = () => state.reduce((sum, a) => sum + (blocked(a) ? 0 : a.left), 0);
  const future: Point[] = state.length ? [[now, total()]] : [];
  const end = now + 240 * H;
  const rate = short ? Math.min(demand, short.share / 5) : demand;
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
      // A reset inside a forecast stretch gives nothing back yet, but what was left is lost here all the same.
      if (!resets.length) spent = emptyNow(a) ? 0 : 100 - a.left;
      resets.push({ t, account: a.account, gain: blocked(a) ? 0 : 100 - a.left });
      a.left = 100;
      a.reset += WEEK;
      future.push([t, total()]);
    }
  }
  refill();
  const first = choose();
  const each = state.map(a => ({ account: a.account, left: blocked(a) ? 0 : a.left, reset: a.reset,
    read_at: a.read_at ?? null, serving: a === first, ...(blocked(a) ? { blocked_by: "all" } : {}) }));
  const left = each.length ? total() : null;
  if (left === 0) empty_at = now;
  while (t < end && state.length && state.every(a => a.reset !== null && a.reset > t)) {
    const serving = choose();
    const exhaust = serving && rate ? t + serving.left * H / rate : Infinity;
    const pause = serving && rate ? t + budget * H / rate : Infinity;
    const next = Math.min(end, refresh, exhaust, pause, ...state.map(a => a.reset!),
      ...state.map(a => a.cool && a.cool > t ? a.cool : Infinity),
      ...state.map(a => emptyNow(a) ? a.blockedUntil! : Infinity),
      ...state.flatMap(a => a.closed?.flat() ?? []).filter(edge => edge > t));
    if (serving) {
      const used = rate * (next - t) / H;
      serving.left = next === exhaust ? 0 : Math.max(0, serving.left - used);
      budget = next === pause ? 0 : Math.max(0, budget - used);
      if (!serving.left && serving.reset! > next)
        outages.set(serving.account, [...outages.get(serving.account) ?? [], [next, serving.reset!]]);
    }
    const before = total();
    t = next;
    future.push([t, before]);
    if (before === 0) empty_at ??= t;
    // A drop to 0 waits for the refills of the same moment: with one, the pool is never empty.
    if (total() && total() !== before) future.push([t, total()]);
    if (t === refresh) budget = refresh = Infinity;
    refill();
    if (!total()) empty_at ??= t;
    if (total() !== future.at(-1)![1]) future.push([t, total()]);
  }
  const next = resets[0];
  const unused_at_reset = state.length === 1 && next && spent < 100
    ? { t: next.t, left: 100 - spent } : null;
  return { left, each, future, resets, empty_at, unused_at_reset, hold, outages };
}
