import { expect, test } from 'bun:test';
import { currentReadings } from '../../src/fable/current-readings';
import { predictClaude } from '../../src/forecast/claude-prediction';
import { enrich, parseHistory } from '../../src/usage/projection';
import { routingEnvelope } from '../../src/usage/recovery-transfer';
import { serialize } from '../../src/usage/snapshot';
import { labelHash } from '../../src/lib/hash';

const MIN = 60_000, HOUR = 60 * MIN;
const now = Math.floor(Date.now() / 1000) * 1000;
const reset = now + 100 * HOUR;
const routing = { mode: 'off', applied: 'OFF' };
type Row = { at: number; pct: number; reset: number | null };
/** Readings every five minutes, in minutes from now: `perHour` points an hour, ending at `end` percent. */
const line = (from: number, to: number, perHour: number, end: number, cycle = reset): Row[] => {
  const rows: Row[] = [];
  for (let m = from; m <= to; m += 5) rows.push({ at: now + m * MIN, pct: end - perHour * (to - m) / 60, reset: cycle });
  return rows;
};
const account = (id: string, rank: number, rows: Row[], extra: object = {}) => {
  const last = rows.at(-1);
  return { id, rank, enabled: true, cool: null, used: last?.pct ?? 0, reset: last?.reset ?? reset,
    observed: last?.at ?? NaN, measured: last !== undefined, rows, ...extra };
};
const demand = (...accounts: ReturnType<typeof account>[]) => predictClaude(accounts, routing, now).pool_demand_pct_per_hour;

test('one steady stream that changes account is counted once', () => {
  // 10 points an hour throughout: A until 30 minutes ago, then B, with A used up.
  const value = predictClaude([account('a', 0, line(-60, -30, 10, 100)), account('b', 1, line(-30, 0, 10, 80))], routing, now);
  expect(value.pool_demand_pct_per_hour).toBeCloseTo(10, 6);
  expect(Date.parse(value.pool_empty_at!) - now).toBeCloseTo(2 * HOUR, -1);
  expect(value.accounts.map(a => a.rate)).toEqual([10, 10]); // each row keeps its own pace
});

test('usage.json counts a handoff once and omits a Fable cap after the serving account refills', () => {
  const at = (t: number) => new Date(t).toJSON();
  const refill = now + HOUR;
  const rows = { a: line(-60, -30, 10, 100), b: line(-30, 0, 10, 80) };
  const files = (['a', 'b'] as const).map(id => ({ id, auth_index: id, provider: 'claude', account_type: 'oauth', status: 'active',
    model_quotas: id === 'b' ? { 'claude-fable-5-2': { observed_at: at(now), signals: {
      'anthropic-ratelimit-unified-7d_oi-utilization': '0.6',
      'anthropic-ratelimit-unified-7d_oi-status': 'allowed',
      'anthropic-ratelimit-unified-7d_oi-reset': String(refill / 1000) } } } : undefined,
    quota: { observed_at: at(rows[id].at(-1)!.at), signals: {
      'anthropic-ratelimit-unified-7d-utilization': String(rows[id].at(-1)!.pct / 100),
      'anthropic-ratelimit-unified-7d-status': id === 'a' ? 'rejected' : 'allowed',
      'anthropic-ratelimit-unified-7d-reset': String(reset / 1000) } } }));
  const history = (['a', 'b'] as const).flatMap(id => rows[id].map(r => ({
    label: labelHash(id), window: 'weekly' as const, observed_at: at(r.at)!, pct: r.pct, resets_at: at(reset) })));
  const prior = { label: labelHash('b'), window: 'fable' as const, observed_at: at(now - 30 * MIN)!, pct: 50, resets_at: at(refill) };
  const value = enrich({ files, routing: { ...routing, ranks: { [labelHash('a')]: 0, [labelHash('b')]: 1 } } }, [...history, prior], now);
  expect(value.accounts.find(a => a.label === labelHash('b'))).toMatchObject({
    burn_fable_pct_per_hour: 20, fable_resets_at: at(refill), projected_fable_cap_at: null,
  });
  expect(value.claude).toMatchObject({ pool_demand_pct_per_hour: 10, pool_empty_at: at(now + 2 * HOUR) });
});

for (const [ids, measured, pace] of [
  [['a', 'b'], 20, 40], [['a'], 20, 20], [['a', 'b'], 100, 200],
] as const) test(`weekly refusal with ${ids.length} account(s) counts only the measured rise to ${measured}%`, () => {
  const at = (t: number) => new Date(t).toISOString();
  const files = ids.map(id => currentReadings(undefined, {
    id, auth_index: id, provider: 'claude', account_type: 'oauth', status: 'active',
    quota: { observed_at: at(now), signals: {
      'anthropic-ratelimit-unified-7d-utilization': String((id === 'a' ? measured : 20) / 100),
      'anthropic-ratelimit-unified-7d-status': id === 'a' ? 'rejected' : 'allowed',
      'anthropic-ratelimit-unified-7d-reset': String(reset / 1000),
    } },
  }, now).shown);
  const input = { files, routing: routingEnvelope(routing, files) };
  const before = ids.map(id => ({ label: labelHash(id), window: 'weekly' as const,
    observed_at: at(now - 30 * MIN), pct: 10, resets_at: at(reset) }));
  const { history, ...published } = enrich(input, before, now);
  expect(published.accounts[0]).toMatchObject({ active: false, left_pct: 0, weekly_status: 'rejected', next_reset: at(reset) });
  expect(history).toContainEqual({ ...before[0]!, observed_at: at(now), pct: measured });
  expect(published.claude).toMatchObject({ pool_demand_pct_per_hour: pace,
    pool_empty_at: at(ids.length === 1 ? now : now + 80 / pace * HOUR) });
  expect(published.accounts[0]!.burn_weekly_pct_per_hour).toBe((measured - 10) * 2);
  // The writer can see the same reading again after the transfer and history both round-trip.
  const saved = parseHistory(history.map(row => JSON.stringify(row)).join('\n'));
  expect(enrich(JSON.parse(JSON.stringify(input)), saved, now)).toEqual({ ...JSON.parse(serialize(published)), history });
});

test('an account quiet for two hours no longer adds its pace from the day', () => {
  expect(demand(account('a', 0, line(-600, -120, 10, 100)), account('b', 1, line(-120, 0, 10, 50)))).toBeCloseTo(10, 6);
});

test('two accounts used at the same time add up', () => {
  expect(demand(account('a', 0, line(-60, 0, 10, 60)), account('b', 1, line(-60, 0, 10, 40)))).toBeCloseTo(20, 6);
  // Only half of the hour overlaps: 10 + 5 points in one hour.
  expect(demand(account('a', 0, line(-60, 0, 10, 60)), account('b', 1, line(-30, 0, 10, 40)))).toBeCloseTo(15, 6);
});

test('a pool with one account, or one used account, gives that account its own pace', () => {
  const rows = [...line(-60, -30, 4, 50), ...line(-25, 0, 12, 5, reset + 168 * HOUR)]; // restarts at its reset
  const alone = predictClaude([account('a', 0, rows)], routing, now);
  expect(alone.accounts[0]!.rate).toBeCloseTo(12, 6);
  expect(alone.pool_demand_pct_per_hour).toBe(alone.accounts[0]!.rate!);
  // A sibling whose readings did not move adds nothing and does not thin the pace.
  expect(demand(account('a', 0, line(-20, 0, 9, 40)), account('b', 1, line(-60, 0, 0, 0)))).toBeCloseTo(9, 6);
});

test('a quiet hour before the change, and time nobody read, never slow the pool down', () => {
  expect(demand(account('a', 0, line(-150, -90, 10, 100)), account('b', 1, line(-30, 0, 10, 20)))).toBeCloseTo(10, 6);
  // Nothing was read from -40 to -20: 6.67 points in 40 read minutes, not in 60.
  expect(demand(account('a', 0, line(-60, -40, 10, 100)), account('b', 1, line(-20, 0, 10, 20)))).toBeCloseTo(10, 6);
});

test('a reset inside the span is neither negative use nor lost use', () => {
  const a = [...line(-60, -30, 10, 90), ...line(-30, 0, 10, 5, reset + 168 * HOUR).slice(1)];
  const both = demand(account('a', 0, a), account('b', 1, line(-60, 0, 10, 60)))!;
  // Only the five minutes in which A was reset are unread for A.
  expect(both).toBeGreaterThan(19);
  expect(both).toBeLessThanOrEqual(20);
});

test('a one-point dip between overlapping requests is not counted as new use again', () => {
  const dips = [13, 14, 13, 14, 13, 14, 14].map((pct, i) => ({ at: now - (60 - i * 10) * MIN, pct, reset }));
  expect(demand(account('a', 0, dips), account('b', 1, line(-60, 0, 2, 40)))).toBeCloseTo(3, 6);
});

test('the account that moved the stream away still counts once it is disabled', () => {
  expect(demand(account('a', 0, line(-60, -30, 10, 90), { enabled: false }),
    account('b', 1, line(-60, -30, 0, 0).concat(line(-30, 0, 10, 5).slice(1))))).toBeCloseTo(10, 6);
});

test('unread use is unknown, never zero', () => {
  // The serving account has no reading in the last hour: its day counts, not only the sibling's slow hour.
  const slow = account('b', 1, line(-60, 0, 1, 20));
  expect(demand(account('a', 0, line(-600, -90, 10, 90)), slow)).toBeGreaterThan(8);
  // No reading of the serving account at all, and a sibling that stood still: no number and no date.
  const value = predictClaude([account('a', 0, [], { used: 50 }), account('b', 1, line(-60, 0, 0, 20))], routing, now);
  expect(value.pool_demand_pct_per_hour).toBeNull();
  expect(value.pool_empty_at).toBeNull();
  // Just handed over: B has one reading, so the stream measured on A goes on.
  expect(demand(account('a', 0, line(-65, -5, 10, 100)), account('b', 1, line(0, 0, 10, 1)))).toBeCloseTo(10, 6);
});

test('confirmed zero stays zero', () => {
  expect(demand(account('a', 0, line(-60, 0, 0, 30)), account('b', 1, line(-60, 0, 0, 0)))).toBe(0);
});

test('every half hour of the day around a change of account shows the true time of running out', () => {
  // 4 points an hour, day and night. A is used up exactly at the change; B starts from nothing.
  const end = now + 90 * HOUR;
  const steady = (from: number, to: number, start: number): Row[] => {
    const rows: Row[] = [];
    for (let t = from; t <= to; t += 5 * MIN) rows.push({ at: t, pct: start + 4 * (t - from) / HOUR, reset: end });
    return rows;
  };
  for (let half = -24; half <= 24; half++) {
    const at = now + half * HOUR / 2;
    const a = steady(now - 25 * HOUR, Math.min(at, now), 0);
    const b = half < 0 ? [{ at: now - 40 * HOUR, pct: 0, reset: end }] : steady(now, at, 0);
    const value = predictClaude([account('a', 0, a), account('b', 1, b)], routing, at);
    const left = 200 - a.at(-1)!.pct - b.at(-1)!.pct;
    expect(Math.abs(Date.parse(value.pool_empty_at!) - at - left / 4 * HOUR)).toBeLessThan(MIN);
  }
});

const at = (...points: [minute: number, pct: number][]): Row[] =>
  points.map(([m, pct]) => ({ at: now + m * MIN, pct, reset: now + 20 * HOUR }));

test('a flat late reading of the account that was left never slows the pool down', () => {
  const a = at([-60, 96], [-50, 98], [-40, 100]), b = at([-20, 72], [-10, 74], [0, 76]);
  const pool = (...late: Row[]) => predictClaude([account('a', 0, [...a, ...late]), account('b', 1, b)], routing, now);
  expect(pool().pool_demand_pct_per_hour).toBeCloseTo(12, 6);
  expect(Date.parse(pool().pool_empty_at!) - now).toBeCloseTo(2 * HOUR, -1);
  for (const minute of [0, -10]) expect(pool(...at([minute, 100])).pool_demand_pct_per_hour).toBeCloseTo(12, 6);
  // A short flat step may be use that has not reached the next point yet: at most one point's time, here five minutes.
  expect(pool(...at([-39, 100])).pool_demand_pct_per_hour).toBeCloseTo(8 * 60 / 41, 6);
  for (const late of [at([-35, 100]), at([-35, 100], [-25, 100], [-12, 100], [0, 100])])
    expect(pool(...late).pool_demand_pct_per_hour).toBeCloseTo(8 * 60 / 45, 6);
});

test('one fresh reading does not hide the pace of the serving account', () => {
  const value = predictClaude([account('a', 0, at([-120, 70], [-90, 75], [0, 90])),
    account('b', 1, at([-60, 99], [0, 100]))], routing, now);
  expect(value.accounts[0]!.rate).toBeCloseTo(10, 6);
  // The day: 21 points in two hours, instead of the hour's one point.
  expect(value.pool_demand_pct_per_hour).toBeCloseTo(10.5, 6);
  expect(Date.parse(value.pool_empty_at!) - now).toBeLessThan(HOUR);
});

test('the first quarter of an hour after a change may show the pace of the day, when that was faster', () => {
  // 20 points an hour until an hour ago, 4 since; B took over `m` minutes ago.
  const pace = (m: number) => demand(
    account('a', 0, [...line(-300, -60, 20, 90), ...line(-60, -m, 4, 90 + 4 * (60 - m) / 60).slice(1)], { enabled: false }),
    account('b', 1, line(-m, 0, 4, 4 * m / 60)))!;
  expect(pace(10)).toBeGreaterThan(15);
  expect(pace(20)).toBeCloseTo(4, 6);
});

test('searched histories: the pool is never slower than the truth by more than two points of use', () => {
  let seed = 449;
  const random = () => { // mulberry32
    seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 2 ** 32;
  };
  const between = (from: number, to: number) => from + random() * (to - from);
  const gaps = (from: number, to: number, longest: number) => {
    const minutes: number[] = [];
    for (let m = from; m <= to; m += between(1, longest)) minutes.push(m);
    return minutes;
  };
  const slow = { flat: 0, thin: 0 }, fast = { flat: 0, thin: 0 };
  for (let i = 0; i < 3000; i++) {
    // One stream. A is used up at the change and read a few more times; B is first read some time after it.
    const pace = between(2, 30), change = between(-55, -1), longest = between(2, 25);
    const a = gaps(change - 90, change, longest).concat(change).map(m => [m, 100 - pace * (change - m) / 60] as [number, number]);
    const late = [random(), random(), random()].slice(0, Math.floor(random() * 4)).map(x => change * x).sort((x, y) => x - y);
    const b = gaps(Math.min(0, change + between(0, 25)), 0, longest).map(m => [m, pace * (m - change) / 60] as [number, number]);
    const value = demand(account('a', 0, at(...a, ...late.map(m => [m, 100] as [number, number]))), account('b', 1, at(...b)));
    const points = [a, b].reduce((sum, r) => {
      const hour = r.filter(([m]) => m >= -60);
      return sum + (hour.length ? hour.at(-1)![1] - hour[0]![1] : 0);
    }, 0);
    if (value !== null && value! < pace * points / (points + 2) - 1e-6) slow.flat++;
    if (value !== null && value! > pace + 1e-6) fast.flat++;
  }
  for (let i = 0; i < 1000; i++) {
    // The stream stays on A, read once in the last hour; B is used a little beside it.
    const pace = between(4, 12), little = between(0.2, 2);
    const a = [...gaps(-180, -61, 30), between(-59, 0)].map(m => [m, 60 + pace * m / 60] as [number, number]);
    const b = gaps(-60, 0, 10).concat(0).map(m => [m, 90 + little * m / 60] as [number, number]);
    const value = demand(account('a', 0, at(...a)), account('b', 1, at(...b)))!;
    if (value < pace - 1e-6) slow.thin++;
    if (value > pace + little + 1e-6) fast.thin++;
  }
  expect({ slow, fast }).toEqual({ slow: { flat: 0, thin: 0 }, fast: { flat: 0, thin: 0 } });
});
