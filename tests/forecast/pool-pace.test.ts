import { expect, test } from 'bun:test';
import { predictClaude } from '../../src/forecast/claude-prediction';
import { enrich } from '../../src/usage/projection';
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

test('usage.json publishes the single stream too', () => {
  const at = (t: number) => new Date(t).toJSON();
  const rows = { a: line(-60, -30, 10, 100), b: line(-30, 0, 10, 80) };
  const files = (['a', 'b'] as const).map(id => ({ id, auth_index: id, provider: 'claude', account_type: 'oauth', status: 'active',
    quota: { observed_at: at(rows[id].at(-1)!.at), signals: {
      'anthropic-ratelimit-unified-7d-utilization': String(rows[id].at(-1)!.pct / 100),
      'anthropic-ratelimit-unified-7d-status': id === 'a' ? 'rejected' : 'allowed',
      'anthropic-ratelimit-unified-7d-reset': String(reset / 1000) } } }));
  const history = (['a', 'b'] as const).flatMap(id => rows[id].map(r => ({
    label: labelHash(id), window: 'weekly' as const, observed_at: at(r.at)!, pct: r.pct, resets_at: at(reset) })));
  const value = enrich({ files, routing: { ...routing, ranks: { [labelHash('a')]: 0, [labelHash('b')]: 1 } } }, history, now) as any;
  expect(value.claude.pool_demand_pct_per_hour).toBeCloseTo(10, 6);
  expect(Date.parse(value.claude.pool_empty_at) - now).toBeCloseTo(2 * HOUR, -1);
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
