import { expect, test } from 'bun:test';
import { currentReadings } from '../../src/fable/current-readings';
import { enrich } from '../../src/usage/projection';

const hour = 3_600_000, now = Math.floor(Date.now() / 1000) * 1000;
const iso = (at: number) => new Date(at).toISOString();
function reading(at: number, utilization: number, status: string) {
  const quota = { observed_at: iso(at), signals: {
    'anthropic-ratelimit-unified-7d_oi-utilization': String(utilization),
    'anthropic-ratelimit-unified-7d_oi-status': status,
    'anthropic-ratelimit-unified-7d_oi-reset': String((now + 24 * hour) / 1000),
  } };
  const { shown } = currentReadings(undefined, { id: 'fixture', auth_index: 'fixture', quota }, at);
  return { files: [{ ...shown, provider: 'claude', account_type: 'oauth' }] };
}
function forecast(start: number, end: number, status: string) {
  const before = now - hour / 2;
  const first = enrich(reading(before, start, 'allowed'), [], before);
  return enrich(reading(now, end, status), first.history, now);
}

test('a Fable refusal closes the window but only measured use sets its pace', () => {
  const result = forecast(0.1, 0.2, 'rejected');
  expect(result.history.map(r => r.pct)).toEqual([10, 20]);
  expect(result.accounts[0]).toMatchObject({
    fable_left_pct: 0, fable_pct: 100, burn_fable_pct_per_hour: 20, projected_fable_cap_at: iso(now),
  });
});

test('a flat Fable meter at refusal has zero burn and no linear projection', () => {
  expect(forecast(0.2, 0.2, 'rejected').accounts[0]).toMatchObject({
    fable_left_pct: 0, burn_fable_pct_per_hour: 0, projected_fable_cap_at: null,
  });
});

test('ordinary Fable use and a genuine 100% reading keep their measured projections', () => {
  expect(forecast(0.1, 0.2, 'allowed').accounts[0]).toMatchObject({
    fable_left_pct: 80, burn_fable_pct_per_hour: 20, projected_fable_cap_at: iso(now + 4 * hour),
  });
  expect(forecast(0.1, 1, 'rejected').accounts[0]).toMatchObject({
    fable_left_pct: 0, burn_fable_pct_per_hour: 180, projected_fable_cap_at: iso(now),
  });
});
