import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { meter } from '../../src/dashboard/overview';
import { claudeReading, claudeSummary, type ClaudeReading } from '../../src/usage/claude-meter';

const context = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(readFileSync('src/dashboard/overview.js', 'utf8'), context);
const TL = context.TL;
const H = 3600_000, WEEK = 168 * H;
const now = Math.floor(Date.now() / H) * H;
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

test('seeded dashboard / vendor / writer differential and reset properties (720 cases)', () => {
  let seed = 7411;
  const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / (2 ** 32); };
  for (let i = 0; i < 720; i++) {
    const used = [0, 1, Math.floor(random() * 101) / 100][i % 3]!;
    const observedAt = now - (i % 2 ? 60_000 : 9 * H);
    const reset = now + [0, -1, -WEEK, -23 * WEEK - H, H, WEEK][i % 6]!;
    const header: ClaudeReading = { utilization: used, reset, observedAt, status: used === 1 ? 'rejected' : 'allowed' };
    // Newer recovery wins; an older or tied reading never overrides the header.
    const recovery = i % 4 ? { utilization: 0.37, reset: now + WEEK, observedAt: observedAt + [0, 1000, -1000, 0][i % 4]!, source: 'usage' } : undefined;
    const selected = recovery && recovery.observedAt > observedAt ? recovery : header;
    const inferred = selected.reset! <= now;
    const expectedUsed = inferred ? 0 : selected.utilization! * 100;
    const d = meter({ utilization: used, reset, status: header.status, observed_at: iso(observedAt) }, now, undefined, recovery);
    const w = claudeReading(header, recovery, now);
    const stale = now - selected.observedAt! > 300_000;
    // Vendor input has already selected its upstream reading. It has no recovery channel of its own.
    const v = vendor(selected.utilization! * 100, selected.reset!, '7d', stale);
    expect(d.pct).toBeCloseTo(expectedUsed, 8);
    expect(w.utilization! * 100).toBeCloseTo(expectedUsed, 8);
    expect(d.basis).toBe(inferred ? 'inferred' : 'measured');
    expect(w.basis).toBe(d.basis ?? null);
    expect(d.reset_at).toBe(iso(w.reset!));
    if (inferred || !stale) {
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
