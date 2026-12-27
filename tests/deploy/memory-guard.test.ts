import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { temporaryHome } from '../support/temporary-home';
import { join } from 'node:path';
import { clickhouseConfig, configureClient, render } from '../../scripts/deploy/deploy';
import { buildRollupSQL, readLimits } from '../../src/usage-daily/rollup';
import { checksumsSQL, sharesSQL } from '../../src/usage-daily/shares';
import { recentDay } from '../support/recent-day';
import { parseEnv } from '../../src/lib/env';

const GiB = 1024 ** 3;
function renderedConfig() {
  using home = temporaryHome();
  configureClient('m1', 'http://127.0.0.1:8123', home.path);
  const writerPassword = parseEnv(readFileSync(join(home.path, '.config/tokenlayer/clickhouse-writer.env'), 'utf8')).CLICKHOUSE_PASSWORD!;
  return { writerPassword, xml: clickhouseConfig(home.path) };
}
const { writerPassword, xml } = renderedConfig();
const block = (tag: string, within = xml) => within.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1] ?? '';
const profiles = block('profiles');
const users = block('users');

test('server caps apply outside the profiles', () => {
  const server = xml.split('<profiles>')[0]!;
  expect(block('max_server_memory_usage', server)).toBe(String(8 * GiB));
  expect(block('max_server_memory_usage_to_ram_ratio', server)).toBe('0.25');
  expect(block('max_concurrent_queries', server)).toBe('12');
  expect(block('mark_cache_size', server)).toBe(String(GiB / 4));
  expect(block('uncompressed_cache_size', server)).toBe(String(GiB / 16));
});

test('writer rollup and dry run both bound the expensive SELECT', () => {
  for (const readonly of [true, false]) {
    const sql = buildRollupSQL({ readonly });
    expect(sql).toContain(`max_threads=2, max_memory_usage=${2 * GiB}`);
    expect(sql).toContain('max_bytes_before_external_group_by=536870912, max_bytes_before_external_sort=536870912');
    expect(sql).toContain('max_temporary_data_on_disk_size_for_query=8589934592');
    expect(sql).toContain('max_bytes_ratio_before_external_sort=0');
    expect(sql.includes('readonly=1')).toBe(readonly);
  }
  // The scheduled run's own reads of session_events carry the same limits.
  for (const sql of [checksumsSQL(['p']), sharesSQL([{ machine: 'm1', path: '/a' }], ['p'], recentDay(7))]) expect(sql).toContain(`\n${readLimits()}`);
});

test('the rollup carries the repo rule itself, so an install or a rollback cannot pair it with another version', () => {
  const sql = buildRollupSQL();
  expect(sql).not.toMatch(/tokenlayer_(repo|project_slug)/);
  expect(sql).toContain('(?:[Gg]its');
});

test('reader shares 5 GiB, 2 GiB per query, spills at 512 MiB, windows read in order', () => {
  expect(block('profile', block('tokenlayer', users))).toBe('reader');
  const reader = block('reader', profiles);
  expect(reader).toContain('<profile>default</profile>');
  expect(reader).toContain(`<max_memory_usage>${2 * GiB}</max_memory_usage>`);
  expect(reader).toContain(`<max_bytes_before_external_group_by>${GiB / 2}</max_bytes_before_external_group_by>`);
  expect(reader).toContain(`<max_bytes_before_external_sort>${GiB / 2}</max_bytes_before_external_sort>`);
  expect(reader).toContain(`<max_temporary_data_on_disk_size_for_query>${8 * GiB}</max_temporary_data_on_disk_size_for_query>`);
  // Windows that follow the table order (v_session_events_context's stream windows) read in order instead of
  // sorting the whole table: the 1-day token sum drops from 4.7 to 1.7 GiB (R5).
  expect(reader).toContain('<optimize_read_in_window_order>1</optimize_read_in_window_order>');
  // A caller may lower the cap, never raise it or set 0 (unlimited).
  expect(block('max_memory_usage', block('constraints', reader))).toBe(`<min>1</min><max>${2 * GiB}</max>`);
  // Same for temp disk: 0 would be unlimited spill onto the M1's disk (security pre-review S1).
  expect(block('max_temporary_data_on_disk_size_for_query', block('constraints', reader))).toBe(`<min>1</min><max>${8 * GiB}</max>`);
});

test('the writer user stays on the uncapped default profile, with its own password hash hidden from the preprocessed copy', () => {
  const writer = block('tokenlayer_writer', users);
  expect(block('profile', writer)).toBe('default');
  expect(block('default', profiles)).not.toContain('max_memory_usage');
  // The reader's password no longer opens the uncapped login: the writer hash comes from clickhouse-writer.env.
  expect(writer).not.toContain('from_env');
  expect(writer).toContain(`<password_sha256_hex hide_in_preprocessed="true">${createHash('sha256').update(writerPassword).digest('hex')}</password_sha256_hex>`);
  expect(block('tokenlayer', users)).toContain('<password_sha256_hex from_env="CLICKHOUSE_PASSWORD_SHA256" hide_in_preprocessed="true"/>');
  expect(writer).toContain('<networks><ip>127.0.0.1</ip></networks>');
});
test('the config cannot render without a writer hash', () => {
  expect(() => render(readFileSync('config/clickhouse.xml.template', 'utf8'), { HOME: '/Users/synthetic' })).toThrow('WRITERHASH');
});

for (const agent of ['ship', 'drain']) test(`${agent} writes as tokenlayer_writer, with the writer env loaded last`, () => {
  const plist = readFileSync(`launchd/com.tokenlayer.${agent}.plist.template`, 'utf8');
  expect(plist).toMatch(/<key>CLICKHOUSE_USER<\/key>\s*<string>tokenlayer_writer<\/string>/);
  expect(plist).toMatch(/__HOME__\/\.config\/tokenlayer\/clickhouse\.env:__HOME__\/\.config\/tokenlayer\/clickhouse-writer\.env<\/string>/);
});
