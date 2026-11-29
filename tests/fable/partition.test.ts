import { expect, test } from 'bun:test';
import { migrate } from '../../src/fable/baseline';
import { fakeHub, state } from './fixtures';

test('restart preserves persisted partition intent', async () => {
  const s = state();
  Object.assign(s, {mode: 'partition'});
  Object.assign(s.requested, {mode: 'partition'});
  const next = await migrate(s, fakeHub());
  expect(next.mode).toBe('partition');
  expect(next.requested.mode).toBe('partition');
});
