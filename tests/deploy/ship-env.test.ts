import { expect, test } from 'bun:test';
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configureClient } from '../../scripts/deploy/deploy';
import { temporaryHome } from '../support/temporary-home';

const url = 'http://127.0.0.1:8123';
const defaults = `TOKENLAYER_MACHINE=m1\nCLICKHOUSE_URL=${url}\nCLICKHOUSE_USER=tokenlayer\nCLICKHOUSE_DB=tokenlayer\n`;

test('config creates private defaults and replaces only its own ship settings', () => {
  using home = temporaryHome();
  const path = join(home.path, '.config/tokenlayer/ship.env');
  configureClient('m1', url, home.path);
  expect(readFileSync(path, 'utf8') === defaults).toBe(true);
  expect(statSync(path).mode & 0o777).toBe(0o600);

  const comment = '# custom sources\r\n';
  const custom = 'TOKENLAYER_CLAUDE_DIR="/example/my sources"\n\nCLICKHOUSE_DB_EXTRA=keep';
  writeFileSync(path, comment + 'TOKENLAYER_MACHINE=m4\n  export CLICKHOUSE_URL=old\nCLICKHOUSE_USER=old\nCLICKHOUSE_DB=old\nCLICKHOUSE_DB=again\n' + custom);
  chmodSync(path, 0o644);
  const before = statSync(path);
  configureClient('m1', url, home.path);
  expect(readFileSync(path, 'utf8') === defaults + comment + custom).toBe(true);
  expect(statSync(path).ino).not.toBe(before.ino);
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test('config stops before replacing an unreadable ship file', () => {
  using home = temporaryHome();
  configureClient('m1', url, home.path);
  const path = join(home.path, '.config/tokenlayer/ship.env');
  const before = statSync(path);
  chmodSync(path, 0o000);
  expect(() => configureClient('m1', url, home.path)).toThrow();
  expect(statSync(path).ino).toBe(before.ino);
});
