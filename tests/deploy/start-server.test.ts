import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../../scripts/deploy/deploy';

test('startServer enables jemalloc mapping reuse and an arena for large blocks for ClickHouse', async () => {
  const root = mkdtempSync(join(tmpdir(), 'deploy-server-'));
  try {
    const config = join(root, '.config/tokenlayer');
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, 'clickhouse.env'), 'CLICKHOUSE_PASSWORD=fixture\n', { mode: 0o600 });
    const binary = join(root, 'clickhouse');
    writeFileSync(binary, '#!/bin/sh\nprintf %s "$MALLOC_CONF" > "$0.conf"\n', { mode: 0o700 });

    expect(await startServer(binary, root).exited).toBe(0);
    expect(readFileSync(binary + '.conf', 'utf8')).toBe('retain:true,oversize_threshold:8388608');
  } finally {
    rmSync(root, { recursive: true });
  }
});
