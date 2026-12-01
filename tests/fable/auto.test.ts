import { test, expect } from 'bun:test';
import { allowed, plan } from '../../src/fable/core';
import type { State } from '../../src/fable/core';
import { models, state, observed } from './fixtures';

for (const spillover of [false, true, 'auto'] as const) {
  test(`healthy A retains Fable with spill ${spillover}`, () => {
    const s = { ...state(), spillover, resets: { a: { left: 0, confirmedByEtan: true } } };
    expect(allowed(models, plan(s, [observed('a', .2, .1), observed('b')]).desired.b))
      .not.toContain(models[0]);
  });
}
test('legacy auto cap boundaries for known and unknown grant balances', () => {
  const s: State = { ...state(), spillover: 'auto' };
  const obs = [observed('a', .2, 1), observed('b')];
  const check = (spill: boolean) => {
    const p = plan(s, obs);
    expect(allowed(models, p.desired.b).includes(models[0])).toBe(spill);
    if (!spill) expect(p.exceptions[models[0]]).toBe('WAIT_AT_CAP');
  };
  check(false);
  s.resets = { a: { left: 2, confirmedByEtan: true } };
  check(false);
  s.resets.a = { left: null, confirmedByEtan: false };
  check(false);
  s.resets.a = { left: 0, confirmedByEtan: true };
  check(true);
  s.resets.a = { left: null, confirmedByEtan: false, confirmedZero: true };
  check(true);
});
