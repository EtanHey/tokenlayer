import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { processGone } from '../support/process-gone';

const helper = join(import.meta.dir, '../support/process-gone.ts');
// Replay the hosted status: kill(pid, 0) succeeds, leader is Z, final threads remain.
// Isolate OS/probe injection in a child so it cannot affect other test files.
for (const platform of ['linux', 'darwin'] as const) {
  for (const state of ['Z', 'S', 'D', 'unavailable'] as const) {
    test(`processGone: ${platform} ${state} leader`, async () => {
      const child = Bun.spawn([process.execPath, '-e', String.raw`
        const { mock } = await import('bun:test');
        const fs = await import('node:fs');
        const read = fs.readFileSync;
        Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });
        mock.module('node:fs', () => ({ ...fs, readFileSync(path, ...args) {
          if (String(path) === '/proc/900001/status') {
            if (${JSON.stringify(state)} === 'unavailable') throw Object.assign(Error('unavailable'), { code: 'EACCES' });
            return 'State:\t' + ${JSON.stringify(state)} + ' (fixture)\nThreads:\t2\nShdPnd:\t0000000000000100\n';
          }
          return read(path, ...args);
        } }));
        Bun.spawnSync = (args, options) => {
          if (JSON.stringify(args) !== JSON.stringify(['ps', '-o', 'stat=', '-p', '900001']) || options.timeout !== 200) throw Error('unexpected ps probe');
          return { exitCode: ${state === 'unavailable' ? 1 : 0}, stdout: Buffer.from(${JSON.stringify(state + '+\n')}) };
        };
        process.kill = (pid, signal) => {
          if (pid !== 900001 || signal !== 0) throw Error('unexpected signal');
          return true;
        };
        const { processGone } = await import(${JSON.stringify(helper)});
        if (processGone(900001) !== ${state === 'Z'}) throw Error('wrong process state classification');
      `], { stdout: 'pipe', stderr: 'pipe' });
      expect({ code: await child.exited, stderr: await new Response(child.stderr).text() }).toEqual({ code: 0, stderr: '' });
    });
  }
}

for (const code of ['ESRCH', 'EPERM'] as const) {
  test(`processGone: ${code} probe`, async () => {
    const child = Bun.spawn([process.execPath, '-e', `
      process.kill = () => { throw Object.assign(Error('probe'), { code: ${JSON.stringify(code)} }); };
      const { processGone } = await import(${JSON.stringify(helper)});
      ${code === 'ESRCH' ? "if (!processGone(900001)) throw Error('missing process accepted as alive');" : "let refused = false; try { processGone(900001); } catch (e) { refused = e.code === 'EPERM'; } if (!refused) throw Error('permission failure accepted');"}
    `], { stdout: 'pipe', stderr: 'pipe' });
    expect({ code: await child.exited, stderr: await new Response(child.stderr).text() }).toEqual({ code: 0, stderr: '' });
  });
}

test('processGone rejects a real live child and accepts its reaped exit', async () => {
  const child = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], { stdout: 'ignore', stderr: 'ignore' });
  try { expect(processGone(child.pid)).toBe(false); }
  finally { child.kill('SIGKILL'); await child.exited; }
  expect(processGone(child.pid)).toBe(true);
});
