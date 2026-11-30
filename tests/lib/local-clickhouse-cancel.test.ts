import { expect, test } from 'bun:test';
import { join } from 'node:path';

test('a cancelled spare stops polling even while Bun has no cached exit', async () => {
  const module = join(import.meta.dir, '../../src/lib/local-clickhouse.ts');
  const child = Bun.spawn([process.execPath, '-e', `
    const fs = await import('node:fs');
    delete process.env.TOKENLAYER_SKIP_IT;
    Bun.which = () => 'synthetic-clickhouse';
    const sleep = Bun.sleep;
    let stopped = false, postStopPolls = 0, calls = 0;
    Bun.sleep = async () => { if (stopped) postStopPolls++; await sleep(1); };
    Bun.spawn = args => {
      const id = ++calls;
      const dir = args.find(a => a.startsWith('--path=')).slice(7, -6);
      if (id !== 2) fs.writeFileSync(dir + '/server.log', 'Application: Ready for connections.');
      return { pid: 900001 + id, exitCode: null, exited: new Promise(() => {}),
        kill() { if (id !== 2) this.exitCode = 137; } };
    };
    // Owned child is gone; Bun's spare exit fields/promise are still stale.
    process.kill = () => { throw Object.assign(Error('gone'), { code: 'ESRCH' }); };
    globalThis.fetch = async () => ({ ok: true });
    const api = await import(${JSON.stringify(module)});
    api.prewarmLocalClickHouse(1);
    await (await api.startLocalClickHouse()).stop();
    await (await api.startLocalClickHouse()).stop();
    if (api.stopPrewarmedLocalClickHouse() !== 1) throw Error('wrong spare count');
    stopped = true;
    await sleep(20);
    if (postStopPolls) throw Error('cancelled startup kept polling: ' + postStopPolls);
  `], { stdout: 'pipe', stderr: 'pipe', env: process.env });
  const stderr = await new Response(child.stderr).text();
  expect({ code: await child.exited, stderr }).toEqual({ code: 0, stderr: '' });
});
