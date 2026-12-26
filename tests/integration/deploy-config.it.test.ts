import { deployServer } from '../support/deploy-server';
import { expect } from 'bun:test';
import { test } from '../support/clickhouse-gate';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { configureClient } from '../../scripts/deploy/deploy';
import { parseEnv } from '../../src/lib/env';
import { ClickHouse } from '../../src/lib/clickhouse';
import { checkSpace } from '../../scripts/deploy/backfill';
import { applySchema } from '../../src/lib/schema';
import { holdInsert } from '../support/held-insert';

test('deploy config serves authenticated queries, refuses default, hides auth in preprocessed config', async () => {
  mkdirSync('.local', { recursive: true });
  const root = mkdtempSync(join(process.cwd(), '.local/config-'));
  const config = join(root, '.config/tokenlayer');
  const data = join(root, 'Library/Application Support/tokenlayer/clickhouse');
  mkdirSync(data, { recursive: true }); mkdirSync(join(root, 'Library/Logs/tokenlayer'), { recursive: true });
  configureClient('m1', 'http://127.0.0.1:8123', root);
  const template = readFileSync('config/clickhouse.xml.template', 'utf8');
  const { proc, reader, http, tcp } = await deployServer(root);
  try {
    const { password } = reader.config;
    const ch = new ClickHouse({ ...reader.config, database: 'tokenlayer' });
    await applySchema(ch);
    // schema/016 on the live logins: the shippers' own login inserts through a view that the reader's login created, and the
    // first fill (reader) sees the shippers' running inserts, which it must wait for.
    const writerEnv = parseEnv(readFileSync(join(config, 'clickhouse-writer.env'), 'utf8'));
    const writer = new ClickHouse({ ...ch.config, user: 'tokenlayer_writer', password: writerEnv.CLICKHOUSE_PASSWORD! });
    const shipped = (byte_offset: number) => ({ machine: 'm1', path: '/s', generation: 'g', byte_offset, content_hash: `h${byte_offset}`,
      ts: new Date().toISOString().replace('T', ' ').replace('Z', ''), session_id: 'shipped', project: 'repo', cwd: '', raw: '{}' });
    const slow = await holdInsert(writer, [shipped(1), shipped(2)], ch);
    expect(await ch.queryJSON(`SELECT query_id FROM system.processes WHERE query_kind = 'Insert' AND user = 'tokenlayer_writer'`)).toEqual([{ query_id: slow.queryId }]);
    await slow.release();
    expect(await ch.queryJSON("SELECT DISTINCT folder FROM tokenlayer.session_folder_days WHERE session_id = 'shipped'")).toEqual([{ folder: 'repo' }]);
    expect(await ch.queryJSON('SELECT 42 AS n')).toEqual([{ n: 42 }]);
    await expect(checkSpace(ch, Number.MAX_SAFE_INTEGER)).rejects.toThrow('35 GiB');
    await expect(new ClickHouse({ ...ch.config, user: 'default', password: '' }).exec('SELECT 1')).rejects.toThrow();
    await expect(new ClickHouse({ ...ch.config, password: 'wrong-synthetic' }).exec('SELECT 1')).rejects.toThrow();
    const processed = readFileSync(join(data, 'preprocessed_configs/clickhouse.xml'), 'utf8');
    expect(processed.includes(password)).toBe(false);
    expect(processed).not.toContain('<password_sha256_hex');
    expect(template).toContain('<listen_host>127.0.0.1</listen_host>');
    const listeners = spawnSync('lsof', ['-nP', '-a', '-p', String(proc.pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' });
    expect(listeners.status).toBe(0);
    expect(listeners.stdout.split('\n').filter(line => line.startsWith('n')).sort()).toEqual([`n127.0.0.1:${http}`, `n127.0.0.1:${tcp}`].sort());
    expect(await ch.queryJSON('SELECT keep_free_space FROM system.disks WHERE name=\'default\'')).toEqual([{ keep_free_space: 15 * 1024 ** 3 }]);
  } finally { proc.kill('SIGKILL'); await proc.exited; }
}, 40000);
