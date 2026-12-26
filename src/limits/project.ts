export const H = 3_600_000, WEEK = 168 * H;
export type Point = [number, number];
export type Account = { account: string; left: number; reset: number | null; cool?: number;
  read_at?: number; blockedUntil?: number };
export type Short = { left: number; reset: number | null; share: number };

export const nextWeek = (reset: number, now: number) =>
  reset + Math.max(0, Math.floor((now - reset) / WEEK) + 1) * WEEK;

// Inputs are in hub order. Stable sorting preserves that order for equal deadlines.
export function project(input: Account[], now: number, demand: number, mode?: string, short?: Short) {
  const state = input.map(a => a.reset !== null && a.reset < now
    ? { ...a, left: 100, reset: nextWeek(a.reset, now) } : { ...a });
  const resets: { account: string; t: number; gain: number }[] = [];
  let t = now, empty_at: number | null = null;
  const blocked = (a: Account) => (a.blockedUntil ?? 0) > t;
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
      ...state.map(a => blocked(a) ? a.blockedUntil! : Infinity));
    if (serving) {
      const used = rate * (next - t) / H;
      serving.left = next === exhaust ? 0 : Math.max(0, serving.left - used);
      budget = next === pause ? 0 : Math.max(0, budget - used);
    }
    const before = total();
    t = next;
    future.push([t, before]);
    if (before === 0) empty_at ??= t;
    if (total() !== before) future.push([t, total()]);
    if (t === refresh) budget = refresh = Infinity;
    refill();
  }
  const next = resets[0];
  const unused_at_reset = state.length === 1 && next && next.gain < 100
    ? { t: next.t, left: 100 - next.gain } : null;
  return { left, each, future, resets, empty_at, unused_at_reset, hold };
}
