import { expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import { processGone } from '../support/process-gone';

const helper = join(import.meta.dir, '../support/process-gone.ts');
// Replay the hosted status: kill(pid, 0) succeeds, leader is Z, final threads remain.
// Linux shows X while a reaped process is being removed; kill(pid, 0) can still succeed then.
// Isolate OS/probe injection in a child so it cannot affect other test files.
for (const platform of ['linux', 'darwin'] as const) {
  for (const state of ['Z', ...(platform === 'linux' ? ['X'] : []), 'S', 'D', 'unavailable']) {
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
        if (processGone(900001) !== ${state === 'Z' || state === 'X'}) throw Error('wrong process state classification');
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

test('processGone accepts a real orphan that disappears between its two looks', () => {
  const orphan = Number(Bun.spawnSync(['/bin/sh', '-c', 'sleep 60 </dev/null >/dev/null 2>&1 & echo $!']).stdout.toString());
  expect(orphan).toBeGreaterThan(0);
  const kill = process.kill.bind(process);
  let looks = 0;
  const probe = spyOn(process, 'kill').mockImplementation((pid, signal) => {
    kill(pid, signal); // the first look finds it; then it ends and init reaps it, before its state is read
    if (looks++ === 0) {
      kill(orphan, 'SIGKILL');
      const deadline = Date.now() + 4000;
      try { while (Date.now() < deadline) { kill(orphan, 0); Bun.sleepSync(1); } }
      catch { return true; }
      throw Error('init did not reap the orphan');
    }
    return true;
  });
  try { expect(processGone(orphan)).toBe(true); }
  finally { probe.mockRestore(); try { kill(orphan, 'SIGKILL'); } catch {} }
});

test('processGone rejects a real live child and accepts its reaped exit', async () => {
  const child = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], { stdout: 'ignore', stderr: 'ignore' });
  try { expect(processGone(child.pid)).toBe(false); }
  finally { child.kill('SIGKILL'); await child.exited; }
  expect(processGone(child.pid)).toBe(true);
});
