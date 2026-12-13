import { expect, test } from 'bun:test';
import { snapshot } from '../../src/usage/snapshot';

function active(...excluded_models: string[]) {
  const account = { provider: 'claude', account_type: 'oauth' };
  return snapshot({ files: [
    { ...account, id: 'top', priority: 100, excluded_models },
    { ...account, id: 'next', priority: 50 },
  ] }).accounts.map(c => c.active);
}

test('Fable-only wildcards keep the highest priority account active', () => {
  for (const pattern of ['*fable*', ' *-Fable-* ', 'claude-fable*', 'claude-fable-5-2']) {
    expect(active(pattern)).toEqual([true, false]);
  }
});

test('wildcards covering ordinary models move activity to the next account', () => {
  expect(active('claude-*-5')).toEqual([false, true]);
  expect(active('*fable*', '*sonnet*')).toEqual([false, true]);
  expect(active('*20241022')).toEqual([false, true]);
  // A pattern that only might be Fable, or names a model no list knows yet, excludes ordinary models.
  expect(active('*able-5-2')).toEqual([false, true]);
  expect(active('claude-opus-6')).toEqual([false, true]);
});
