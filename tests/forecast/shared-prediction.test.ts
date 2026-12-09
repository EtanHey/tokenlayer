import { expect, test } from 'bun:test';
import { replay } from './recorded-claude';

test('pool prediction present when any account has a pace and its idle sibling has known quota', async () => {
  const { dashboard, writer } = await replay();
  expect(writer.claude.pool_empty_at).not.toBeNull();
  expect(dashboard.prediction?.points?.length ?? 0).toBeGreaterThan(1);
});

test('dashboard and usage.json publish the same pool and individual exhaustion from the same readings', async () => {
  const { dashboard, writer } = await replay();
  expect(dashboard.prediction?.pool_empty_at).toBe(writer.claude.pool_empty_at);
  expect(dashboard.prediction.accounts.map((a: { empty_at: string | null }) => a.empty_at))
    .toEqual(writer.accounts.map(a => a.projected_weekly_empty_at));
});

test('no measured pace leaves both estimates blank and gives the dashboard a reason', async () => {
  const { dashboard, writer } = await replay({ shortSpan: true });
  expect(dashboard.prediction.points).toBeNull();
  expect(dashboard.prediction.reason).toContain('Pool demand is unknown');
  expect(writer.claude.pool_empty_at).toBeNull();
  expect(writer.claude.pool_demand_pct_per_hour).toBeNull();
});

test('an idle account with unknown reset still supplies capacity but gives no routed exhaustion date', async () => {
  const { dashboard, writer } = await replay({ unknownIdleReset: true });
  expect(dashboard.prediction.points.length).toBeGreaterThan(1);
  expect(dashboard.prediction.reason).toContain('Some reset times are unknown');
  expect(dashboard.prediction.pool_empty_at).toBeNull();
  expect(writer.claude.pool_empty_at).toBeNull();
});

test('an own-pace pool line explains why it has no pooled date', async () => {
  const { dashboard } = await replay({ unconfirmedRouting: true });
  expect(dashboard.prediction.basis).toBe('own-pace');
  expect(dashboard.prediction.points.length).toBeGreaterThan(1);
  expect(dashboard.prediction.pool_empty_at).toBeNull();
  expect(dashboard.prediction.reason).toContain('A pooled date needs confirmed fill-first routing.');
});
