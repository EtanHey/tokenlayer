import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alert, appendLog, loadState, saveState } from '../../src/watchdog/runtime';
import { initialState } from '../../src/watchdog/m4-hub';

test('log rotation keeps bounded complete JSON lines and replaces the old backup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watchdog-'));
  try {
    const path = join(dir, 'log');
    for (let n = 0; n < 12; n++) await appendLog(path, { n }, 20);
    const active = await readFile(path, 'utf8'), backup = await readFile(path + '.1', 'utf8');
    expect(Buffer.byteLength(active)).toBeLessThanOrEqual(20); expect(Buffer.byteLength(backup)).toBeLessThanOrEqual(20);
    expect(active.trim().split('\n').map(line => JSON.parse(line))).toEqual([{ n: 10 }, { n: 11 }]);
    expect(backup.trim().split('\n').map(line => JSON.parse(line))).toEqual([{ n: 8 }, { n: 9 }]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('missing state initializes, atomic save roundtrips, corrupt state fails closed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watchdog-'));
  try {
    const path = join(dir, 'state'); expect(await loadState(path)).toEqual(initialState());
    const state = initialState(); state.lastRestart = 60_000; state.restarts = [60_000];
    await saveState(path, state); expect(await loadState(path)).toEqual(state);
    await writeFile(path, '{}'); await expect(loadState(path)).rejects.toThrow('invalid watchdog state');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('alert appends a dated BLOCKED line and invokes notification; absent outbox fails closed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watchdog-'));
  try {
    const calls: string[][] = [], run = async (argv: string[]) => { calls.push(argv); return { code: 0, stdout: '' }; };
    const outbox = join(dir, 'outbox.md');
    await expect(alert(outbox, 'BLOCKED needs login', run)).rejects.toThrow(); expect(calls).toHaveLength(0);
    await writeFile(outbox, 'existing\n');
    await alert(outbox, 'BLOCKED needs login', run);
    expect(await readFile(outbox, 'utf8')).toMatch(/existing\n\n- \d{4}-.*Z BLOCKED needs login\n/);
    expect(calls[0]?.[0]).toBe('/usr/bin/osascript');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
