import { expect, test } from 'bun:test';
import { join } from 'node:path';

const module = join(import.meta.dir, '../../src/lib/local-clickhouse.ts');
for (const persistent of [false, true]) {
  test(`exit cleanup verifies removal after zombie-thread directory race (persistent=${persistent})`, async () => {
    const child = Bun.spawn([process.execPath, '-e', `
      const { mock } = await import('bun:test');
      const fs = await import('node:fs');
      const remove = fs.rmSync;
      const attempts = new Map();
      let target;
      mock.module('node:fs', () => ({ ...fs, rmSync(path, options) {
        if (String(path) === target) {
          const n = (attempts.get(path) ?? 0) + 1;
          attempts.set(path, n);
          // A final kernel thread can leave/recreate a file after rm reports success.
          if (${persistent} || n === 1) return;
        }
        return remove(path, options);
      } }));
      delete process.env.TOKENLAYER_SKIP_IT;
      Bun.which = () => 'synthetic-clickhouse';
      const dirs = [];
      Bun.spawn = args => {
        const dir = args.find(a => a.startsWith('--path=')).slice(7, -6);
        dirs.push(dir);
        fs.writeFileSync(dir + '/server.log', 'Application: Ready for connections.');
        return { pid: 900001, exitCode: null, exited: new Promise(() => {}), kill() { this.exitCode = 137; } };
      };
      globalThis.fetch = async () => ({ ok: true });
      const api = await import(${JSON.stringify(module)});
      api.prewarmLocalClickHouse(1);
      await (await api.startLocalClickHouse()).stop();
      await (await api.startLocalClickHouse()).stop();
      target = dirs[1]; // second ask starts the spare before its cold caller
      let failure;
      try { api.stopPrewarmedLocalClickHouse(); } catch (e) { failure = e; }
      try {
        if (${persistent}) {
          if (!failure?.message.includes('directory removal unconfirmed')) throw Error('persistent leftover accepted');
          if (!fs.existsSync(target)) throw Error('failure lost directory evidence');
        } else {
          if (failure) throw failure;
          if (fs.existsSync(target)) throw Error('directory left after successful stop');
          if (attempts.get(target) < 2) throw Error('removal was not retried');
        }
      } finally { for (const dir of dirs) remove(dir, { recursive: true, force: true }); }
    `], { stdout: 'pipe', stderr: 'pipe', env: process.env });
    const stderr = await new Response(child.stderr).text();
    expect({ code: await child.exited, stderr }).toEqual({ code: 0, stderr: '' });
  });
}

test('exit cleanup attempts later spares after one directory removal fails', async () => {
  const child = Bun.spawn([process.execPath, '-e', `
    const { mock } = await import('bun:test');
    const fs = await import('node:fs');
    const remove = fs.rmSync;
    let target;
    mock.module('node:fs', () => ({ ...fs, rmSync(path, options) {
      if (path === target) throw Object.assign(Error('owned removal failed'), { code: 'EACCES' });
      return remove(path, options);
    } }));
    delete process.env.TOKENLAYER_SKIP_IT;
    Bun.which = () => 'synthetic-clickhouse';
    const dirs = [], procs = [];
    Bun.spawn = args => {
      const dir = args.find(a => a.startsWith('--path=')).slice(7, -6);
      dirs.push(dir);
      fs.writeFileSync(dir + '/server.log', 'Application: Ready for connections.');
      const proc = { pid: 900001, exitCode: null, exited: new Promise(() => {}), kill() { this.exitCode = 137; } };
      procs.push(proc);
      return proc;
    };
    globalThis.fetch = async () => ({ ok: true });
    const api = await import(${JSON.stringify(module)});
    api.prewarmLocalClickHouse(2);
    await (await api.startLocalClickHouse()).stop();
    await (await api.startLocalClickHouse()).stop();
    target = dirs[1];
    try {
      let failure;
      try { api.stopPrewarmedLocalClickHouse(); } catch (e) { failure = e; }
      if (fs.existsSync(dirs[2])) throw Error('later spare directory leaked');
      if (!(failure instanceof AggregateError) || failure.errors.length !== 1) throw Error('shutdown errors not collected');
      if (!fs.existsSync(target)) throw Error('failed spare lost custody');
      if (procs.some(p => p.exitCode === null)) throw Error('spare was not killed');
      target = undefined;
      if (api.stopPrewarmedLocalClickHouse() !== 1) throw Error('failed spare was not retained for retry');
    } finally { target = undefined; for (const dir of dirs) remove(dir, { recursive: true, force: true }); }
  `], { stdout: 'pipe', stderr: 'pipe' });
  const stderr = await new Response(child.stderr).text();
  expect({ code: await child.exited, stderr }).toEqual({ code: 0, stderr: '' });
});
