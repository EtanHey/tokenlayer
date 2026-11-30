import { expect, test } from 'bun:test';
import { isOwnedServerDirectory } from '../support/local-clickhouse-path';

test('cleanup detects this runner\'s new servers but excludes a nested ratchet baseline', () => {
  const root = '/fixture/.local';
  const before = new Set(['ch-it-existing']);
  expect(isOwnedServerDirectory(root, root + '/ch-it-new', before)).toBe(true);
  expect(isOwnedServerDirectory(root, root + '/ch-it-existing', before)).toBe(false);
  expect(isOwnedServerDirectory(root, root + '/tokenlayer-ratchet-base/.local/ch-it-other', before)).toBe(false);
  expect(isOwnedServerDirectory(root, root + '/ch-it-nested/data/ch-it-other', before)).toBe(false);
});
