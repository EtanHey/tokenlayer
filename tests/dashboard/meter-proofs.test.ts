import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { meter } from '../../src/dashboard/overview';
import { claudeReading, claudeSummary, type ClaudeReading } from '../../src/usage/claude-meter';

const context = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(readFileSync('src/dashboard/overview.js', 'utf8'), context);
const TL = context.TL;
const H = 3600_000, WEEK = 168 * H;
const now = Date.parse('2026-12-08T00:00:00Z');
const iso = (t: number) => new Date(t).toISOString();
const vendor = (pct: number, reset: number, window = '7d', stale = false, id = 'codex') =>
  TL.vendorLimits({ id, stale }, { windows: [{ id: 'primary', pct, window, resets_at: iso(reset) }] }, now)[0].m;

test('vendor reset boundary renders full inferred capacity in tiles and the allowance text', () => {
  for (const id of ['codex', 'cursor']) {
    const w = { id: 'autoPercentUsed', window: '5h', pct: 100, resets_at: iso(now) };
    const lab = { id, stale: true };
    const m = TL.vendorLimits(lab, { windows: [w] }, now)[0].m;
    expect(m).toMatchObject({ pct: 0, basis: 'inferred', state: 'inferred-full', reset_at: iso(now + 5 * H) });
    if (id === 'cursor') {
      const html = TL.allowancesHtml(lab, { windows: [w] }, now);
      expect(html).toContain('100% left');
      expect(html).toContain('inferred');
      expect(html).not.toContain('No reading since');
      expect(TL.allowanceRows(lab, { windows: [w] }, now)[1].reset_at).toBe(iso(now + 5 * H));
    }
  }
});

test('vendor rolls its exact window, keeps unknown reset length explicit, and clamps measured percentages', () => {
  for (const [window, length] of [['5h', 5 * H], ['7d', WEEK], ['14d', 336 * H], ['43199m', 43199 * 60000]] as const) {
    for (const elapsed of [0, 1, length - 1, length, 19 * length + 1]) {
      const reset = now - elapsed;
      const m = vendor(73, reset, window, true);
      const next = Date.parse(m.reset_at);
      expect(m.pct).toBe(0);
      expect(m.basis).toBe('inferred');
      expect(m.state).toBe('inferred-full');
      expect(next).toBeGreaterThan(now);
      expect(next).toBeLessThanOrEqual(now + length);
      expect((next - reset) % length).toBe(0);
    }
  }
  for (const window of ['monthly', 'session', '', '0h']) {
    expect(vendor(80, now, window)).toMatchObject({ pct: 0, reset_at: null, state: 'inferred-full', basis: 'inferred' });
    expect(vendor(80, now, window).words).toContain('next reset unknown');
  }
  for (const used of [-12, 0, 25, 100, 130]) {
    expect(100 - vendor(used, now + H).pct).toBe(Math.max(0, Math.min(100, 100 - used)));
  }
  expect(vendor(30, now + H, '7d', true)).toMatchObject({ pct: null, state: 'not-current' });
});

test('seeded independent vendor differential plus shared Claude adapter contract (720 distinct cases)', () => {
  let seed = 7411;
  const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / (2 ** 32); };
  const pick = <T>(xs: T[]) => xs[Math.floor(random() * xs.length)]!;
  const distinct = new Set<string>(), semantic = new Set<string>();
  for (let i = 0; i < 720; i++) {
    // Every dimension draws separately. Random age offsets make even 0/100 edge inputs distinct.
    const used = pick([0, 1, Math.floor(random() * 101) / 100]);
    const observedAt = now - pick([60_000, 9 * H]) - Math.floor(random() * 60_000);
    const reset = now + pick([0, -1, -WEEK, -23 * WEEK - H, H, WEEK]);
    const header: ClaudeReading = { utilization: used, reset, observedAt, status: used === 1 ? 'rejected' : 'allowed' };
    const recoveryAt = observedAt + pick([0, 1000, -1000]);
    const recoveryReset = pick([now + WEEK, now - 1000]);
    const recovery = pick([false, true]) ? { utilization: 0.37, reset: recoveryReset, observedAt: recoveryAt, source: 'usage' } : undefined;
    // Independent oracle for the documented recovery admission and timestamp precedence.
    const selected = recovery && recovery.observedAt <= now && recovery.reset > recovery.observedAt && recovery.observedAt > observedAt ? recovery : header;
    distinct.add(JSON.stringify({ header, recovery }));
    semantic.add(JSON.stringify({ used, staleHeader: now - observedAt > 300_000, reset,
      recovery: recovery && { utilization: recovery.utilization, reset: recovery.reset, order: Math.sign(recovery.observedAt - observedAt) } }));
    const inferred = selected.reset! <= now;
    const expectedUsed = inferred ? 0 : selected.utilization! * 100;
    // meter() delegates to claudeReading(): this pair is adapter-contract coverage, NOT an independent differential.
    const d = meter({ utilization: used, reset, status: header.status, observed_at: iso(observedAt) }, now, undefined, recovery);
    const w = claudeReading(header, recovery, now);
    const stale = now - selected.observedAt! > 300_000;
    // The independently implemented vendor is the differential comparison.
    // Vendor input has already selected its upstream reading. It has no recovery channel of its own.
    const v = TL.vendorLimits({ id: 'codex', stale }, { observed_at: iso(selected.observedAt!), windows: [
      { id: 'primary', pct: selected.utilization! * 100, window: '7d', resets_at: iso(selected.reset!) }] }, now)[0].m;
    expect(typeof d.pct).toBe('number');
    expect(d.pct).toBeCloseTo(expectedUsed, 8);
    expect(w.utilization! * 100).toBeCloseTo(expectedUsed, 8);
    expect(d.basis).toBe(inferred ? 'inferred' : 'measured');
    expect(w.basis).toBe(d.basis ?? null);
    expect(d.reset_at).toBe(iso(w.reset!));
    if (inferred || !stale) {
      // Bun's numeric matcher throws TypeError on null; assert the contract before using it.
      expect(typeof v.pct).toBe('number');
      expect(v.pct).toBeCloseTo(expectedUsed, 8);
      expect(v.basis).toBe(d.basis);
      expect(v.reset_at).toBe(d.reset_at);
    } else {
      // Deliberate display policy: vendor hides stale measurements; Claude keeps and labels them.
      expect(v).toMatchObject({ pct: null, state: 'not-current' });
      expect(d.state).toBe('stale');
    }
    if (inferred) {
      expect(w.reset!).toBeGreaterThan(now);
      expect(w.reset!).toBeLessThanOrEqual(now + WEEK);
      expect((w.reset! - selected.reset!) % WEEK).toBe(0);
      expect(d.state).toBe('inferred-full');
    }
    const rows = [false, true, false].map((disabled, j) => ({ disabled,
      left_pct: j === 2 && i % 2 ? null : Math.round((100 - expectedUsed) * 10) / 10,
      next_reset: d.reset_at, basis: d.basis, weekly_observed_at: iso(selected.observedAt!) }));
    const summary = claudeSummary(rows, now);
    const total = rows.filter(a => !a.disabled && a.left_pct !== null).reduce((n, a) => n + a.left_pct!, 0);
    expect(summary.left_pct_total).toBe(Math.round(total * 10) / 10);
    expect(summary.disabled_accounts).toBe(1);
    expect(summary.stale_accounts).toBe(inferred || !stale ? 0 : rows.filter(a => !a.disabled && a.left_pct !== null).length);
  }
  expect(distinct.size).toBe(720);
  expect(semantic.size).toBeGreaterThan(250);
  console.log(`meter differential: ${distinct.size} distinct inputs, ${semantic.size} semantic tuples (ignoring age jitter); seed=7411; now=${iso(now)}`);
});

test('stale partial header, newer recovery over stale header, and recovery with passed reset', () => {
  const header: ClaudeReading = { utilization: 0.42, reset: now + WEEK, observedAt: now - 9 * H, status: 'allowed' };
  for (const [recovery, used, basis, state] of [
    [undefined, 42, 'measured', 'stale'],
    [{ utilization: 0.37, reset: now + WEEK, observedAt: now - 60_000, source: 'usage' }, 37, 'measured', 'fresh'],
    [{ utilization: 0.37, reset: now - 1000, observedAt: now - 60_000, source: 'usage' }, 0, 'inferred', 'inferred-full'],
  ] as const) {
    const d = meter({ ...header, observed_at: iso(header.observedAt!) }, now, undefined, recovery);
    const w = claudeReading(header, recovery, now);
    expect(d).toMatchObject({ pct: used, basis, state });
    expect(w.utilization! * 100).toBe(used);
    const selected = recovery ?? header;
    const v = vendor(selected.utilization! * 100, selected.reset!, '7d', state === 'stale');
    expect(v).toMatchObject(state === 'stale' ? { pct: null, state: 'not-current' } : { pct: used, basis, state });
    expect(v.reset_at ?? d.reset_at).toBe(d.reset_at);
  }
});

test('inferred tile cannot steal measured zero binding, legend or forecast', () => {
  const lab = { id: 'cursor', stale: false, used: 0, window: '7d' };
  const r = { observed_at: iso(now - 60_000), windows: [
    { id: 'totalPercentUsed', window: '7d', pct: 0, resets_at: iso(now + H) },
    { id: 'autoPercentUsed', window: '7d', pct: 85, resets_at: iso(now - H) },
    { id: 'apiPercentUsed', window: '7d', pct: 0, resets_at: iso(now + H / 2) },
  ] };
  const limits = TL.vendorLimits(lab, r, now), bound = TL.boundLimit(lab, limits);
  expect(bound.ids).toEqual(['totalPercentUsed']);
  expect(TL.chartLegend(lab, limits, bound)).toBe('Tightest limit, all models');
  const forecast = { current_reset: iso(now + H), points: [{t:now,v:0},{t:now+H,v:20}], stop: {at:now+H,why:'reset'} };
  expect(TL.forecastFor(forecast, bound)).toBe(forecast);
  expect(TL.boundLimit(lab, [limits[1]])).toBeNull();
});

test('future vendor observation cannot infer full from a passed reset', () => {
  const m = TL.vendorLimits({ id: 'codex', stale: false }, { observed_at: iso(now + H), windows: [
    { id: 'primary', pct: 50, window: '7d', resets_at: iso(now - H) }] }, now)[0].m;
  expect(m).toMatchObject({ pct: null, state: 'not-current' });
  const d = meter({ utilization: 0.5, reset: now - H, status: 'allowed', observed_at: iso(now + H) }, now);
  expect(d).toMatchObject({ pct: null, state: 'none' });
});

test('a reading a few seconds ahead of the browser clock still shows its tiles', () => {
  // The writer's clock may run slightly ahead; vendorMeter tolerates up to a minute, so tiles must too.
  const limits = TL.vendorLimits({ id: 'codex', stale: false }, { observed_at: iso(now + 5e3), windows: [
    { id: 'primary', pct: 40, window: '7d', resets_at: iso(now + 24 * H) }] }, now);
  expect(limits[0].m.state).not.toBe('not-current');
  expect(limits[0].m.pct).toBe(40);
});

test('mutation gaps: future recovery is refused and summary fullness counts usable accounts', () => {
  const header = { utilization: 0.62, reset: now + WEEK, observedAt: now - 60_000, status: 'allowed' };
  const future = { utilization: 0.1, reset: now + WEEK, observedAt: now + 1, source: 'usage' };
  expect(claudeReading(header, future, now)).toMatchObject({ utilization: 0.62, source: 'header', basis: 'measured' });
  const rows = [
    { left_pct: 100, next_reset: iso(now + WEEK), basis: 'inferred', weekly_observed_at: iso(now - 9 * H) },
    { left_pct: 40, next_reset: iso(now + H), basis: 'measured', weekly_observed_at: iso(now) },
    { left_pct: 100, next_reset: iso(now + H), basis: 'measured', weekly_observed_at: iso(now), disabled: true },
  ];
  expect(claudeSummary(rows, now)).toMatchObject({ accounts_full: 1, stale_accounts: 0, left_pct_total: 140, disabled_accounts: 1, soonest_reset: iso(now + H) });
  expect(claudeSummary(rows.filter(a => a.disabled), now).left_pct_total).toBeNull();
});
