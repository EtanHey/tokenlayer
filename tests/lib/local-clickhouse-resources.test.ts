import { expect } from 'bun:test';
import { test } from '../support/clickhouse-gate';
import { startLocalClickHouse } from '../../src/lib/local-clickhouse';

for (const queryLog of [false, true]) {
  test(`throwaway ClickHouse limits resources and still merges/mutates (queryLog=${queryLog})`, async () => {
    const local = await startLocalClickHouse({ queryLog });
    try {
      const settings = await local.client.queryJSON<{ name: string; value: string }>(
        "SELECT name, value FROM system.server_settings WHERE name IN ('max_server_memory_usage', 'mark_cache_size', 'uncompressed_cache_size', 'index_mark_cache_size', 'background_pool_size', 'background_schedule_pool_size')",
      );
      expect(Object.fromEntries(settings.map(s => [s.name, Number(s.value)]))).toEqual({
        max_server_memory_usage: 2 * 1024 ** 3,
        mark_cache_size: 1048576,
        uncompressed_cache_size: 0,
        index_mark_cache_size: 0,
        background_pool_size: 2,
        background_schedule_pool_size: 2,
      });
      expect((await local.client.exec('SELECT getSetting(\'max_threads\')')).trim()).toBe('2');
      await local.client.exec('CREATE DATABASE tokenlayer');
      await local.client.exec('CREATE TABLE tokenlayer.resources (x UInt8) ENGINE=MergeTree ORDER BY x');
      await local.client.exec('INSERT INTO tokenlayer.resources VALUES (1), (2)');
      await local.client.exec('INSERT INTO tokenlayer.resources VALUES (3)');
      await local.client.exec('OPTIMIZE TABLE tokenlayer.resources FINAL');
      await local.client.exec('ALTER TABLE tokenlayer.resources DELETE WHERE x = 2 SETTINGS mutations_sync=1');
      expect(await local.client.exec('SELECT sum(x) FROM tokenlayer.resources')).toBe('4\n');
      if (queryLog) {
        await local.client.exec('SYSTEM FLUSH LOGS');
        expect(Number((await local.client.exec('SELECT count() FROM system.query_log')).trim())).toBeGreaterThan(0);
      }
    } finally { await local.stop(); }
  }, 60_000);
}
