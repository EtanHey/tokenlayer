import { expect, test } from 'bun:test';
import { meter } from '../../src/dashboard/overview';
import { claudeReading, claudeSummary, type ClaudeReading } from '../../src/usage/claude-meter';

const H = 3600_000, WEEK = 168 * H;
const now = Date.parse('2026-12-08T00:00:00Z');
const iso = (t: number) => new Date(t).toISOString();

test('Claude meter rejects a future observation even when its reset has passed', () => {
  const d = meter({ utilization: 0.5, reset: now - H, status: 'allowed', observed_at: iso(now + H) }, now);
  expect(d).toMatchObject({ pct: null, state: 'none' });
});

test('seeded Claude adapter and summary contract (720 distinct cases)', () => {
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
    expect(typeof d.pct).toBe('number');
    expect(d.pct).toBeCloseTo(expectedUsed, 8);
    expect(w.utilization! * 100).toBeCloseTo(expectedUsed, 8);
    expect(d.basis).toBe(inferred ? 'inferred' : 'measured');
    expect(w.basis).toBe(d.basis ?? null);
    expect(d.reset_at).toBe(iso(w.reset!));
    if (!inferred && stale) {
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
  console.log(`Claude adapter: ${distinct.size} distinct inputs, ${semantic.size} semantic tuples (ignoring age jitter); seed=7411; now=${iso(now)}`);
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
    expect(d.reset_at).toBe(iso(state === 'inferred-full' ? now - 1000 + WEEK : now + WEEK));
  }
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
