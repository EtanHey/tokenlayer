import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

// Exercise actual pool ownership and OS termination in a separate runner, with lightweight
// stand-ins for ClickHouse processes. No ClickHouse binary, ports or live store required.
function expectOnlyZombieDiagnostics(stderr: string) {
  for (const line of stderr.trim().split('\n').filter(Boolean)) {
    expect(line).toMatch(/^local clickhouse zombie leader: pid=\d+, threads=(\d+|unknown), phase=(stop|prewarm drain|exit)$/);
  }
}

const module = join(import.meta.dir, '../../src/lib/local-clickhouse.ts');
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`pool kills ready and starting children on ${signal} and preserves termination`, async () => {
    const child = Bun.spawn([process.execPath, '-e', `
      delete process.env.TOKENLAYER_SKIP_IT;
      Bun.which = () => 'synthetic-clickhouse';
      let calls = 0;
      const fs = await import('node:fs');
      Bun.spawn = (args) => {
        const id = ++calls;
        if (id !== 3) fs.writeFileSync(args.find(a => a.startsWith('--logger.log=')).slice(13), 'Application: Ready for connections.');
        let finish;
        const proc = { exitCode: null, exited: new Promise(r => finish = r),
          kill() { console.log('killed:' + id); proc.exitCode = 137; finish(137); } };
        return proc;
      };
      globalThis.fetch = async () => ({ ok: true });
      const { prewarmLocalClickHouse, startLocalClickHouse } = await import(${JSON.stringify(module)});
      prewarmLocalClickHouse(2);
      await (await startLocalClickHouse()).stop();
      await (await startLocalClickHouse()).stop();
      console.log('armed');
      setInterval(() => {}, 1000);
    `], { env: process.env, stdout: 'pipe', stderr: 'pipe' });
    let output = '';
    const reader = child.stdout.getReader();
    try {
      while (!output.includes('armed')) {
        const result = await reader.read();
        if (result.done) throw Error(output + await new Response(child.stderr).text());
        output += new TextDecoder().decode(result.value);
      }
      child.kill(signal);
      const code = await child.exited;
      for (;;) { const r = await reader.read(); if (r.done) break; output += new TextDecoder().decode(r.value); }
      expect(output.match(/killed:/g)?.length).toBe(4);
      expect(code).toBe(signal === 'SIGINT' ? 130 : 143);
    } finally { child.kill('SIGKILL'); await child.exited; }
  }, 5000);
}

test('normal drain waits for every exit before deleting directories', async () => {
  const child = Bun.spawn([process.execPath, '-e', `
    delete process.env.TOKENLAYER_SKIP_IT;
    Bun.which = () => 'synthetic-clickhouse';
    const fs = await import('node:fs');
    const children = [];
    Bun.spawn = args => {
      const dir = args.find(a => a.startsWith('--path=')).slice(7, -6);
      fs.writeFileSync(dir + '/server.log', 'Application: Ready for connections.');
      let finish;
      const proc = { pid: process.pid, dir, exitCode: null, exited: new Promise(r => finish = r),
        kill() { if (children.indexOf(proc) === 0 || children.indexOf(proc) === 3) { proc.exitCode = 137; finish(137); } },
        finish() { proc.exitCode = 137; finish(137); } };
      children.push(proc);
      return proc;
    };
    globalThis.fetch = async () => ({ ok: true });
    const { prewarmLocalClickHouse, startLocalClickHouse, drainPrewarmedLocalClickHouse } = await import(${JSON.stringify(module)});
    prewarmLocalClickHouse(2);
    await (await startLocalClickHouse()).stop();
    await (await startLocalClickHouse()).stop();
    const done = drainPrewarmedLocalClickHouse();
    await Promise.resolve();
    if (![children[1], children[2]].every(p => fs.existsSync(p.dir))) throw Error('removed before exit');
    children[1].finish(); children[2].finish();
    if (await done !== 2) throw Error('wrong count');
    if ([children[1], children[2]].some(p => fs.existsSync(p.dir))) throw Error('not removed');
  `], { env: process.env, stdout: 'pipe', stderr: 'pipe' });
  expect(await new Response(child.stderr).text()).toBe('');
  expect(await child.exited).toBe(0);
});

test('explicit exit confirms starting children are inert before removing their directories', async () => {
  const child = Bun.spawn([process.execPath, '-e', `
    delete process.env.TOKENLAYER_SKIP_IT;
    Bun.which = () => 'synthetic-clickhouse';
    const fs = await import('node:fs');
    const children = [];
    Bun.spawn = args => {
      const id = children.length + 1;
      const dir = args.find(a => a.startsWith('--path=')).slice(7, -6);
      if (id !== 3) fs.writeFileSync(dir + '/server.log', 'Application: Ready for connections.');
      let finish;
      const proc = { pid: 900000 + id, dir, exitCode: null, exited: new Promise(r => finish = r),
        killed: false,
        kill() {
          proc.killed = true;
          if (id === 1 || id === 4) { proc.exitCode = 137; finish(137); }
          if (id === 2) throw Error('synthetic kill failure after delivery');
        } };
      children.push(proc);
      return proc;
    };
    const checked = new Set();
    Bun.spawnSync = () => { throw Error('cleanup must not shell out to ps'); };
    process.kill = (pid, signal) => {
      if (signal !== 0) throw Error('unexpected signal probe');
      const proc = children.find(p => p.pid === pid);
      if (![children[1], children[2]].every(p => p.killed)) throw Error('not all children signalled');
      if (!fs.existsSync(proc.dir)) throw Error('directory removed before child exit');
      if (!checked.has(proc)) { checked.add(proc); return true; }
      console.log('exited:' + pid);
      throw Object.assign(Error('gone'), { code: 'ESRCH' });
    };
    globalThis.fetch = async () => ({ ok: true });
    const { prewarmLocalClickHouse, startLocalClickHouse } = await import(${JSON.stringify(module)});
    prewarmLocalClickHouse(2);
    await (await startLocalClickHouse()).stop();
    await (await startLocalClickHouse()).stop();
    process.exit(0);
  `], { env: process.env, stdout: 'pipe', stderr: 'pipe' });
  expect(await child.exited).toBe(0);
  expect(await new Response(child.stderr).text()).toBe('');
  expect((await new Response(child.stdout).text()).match(/exited:/g)).toHaveLength(2);
});

for (const failure of ['deadline', 'permission'] as const) {
  test(`unconfirmed ${failure} preserves directories after signalling every spare`, async () => {
    const child = Bun.spawn([process.execPath, '-e', `
      delete process.env.TOKENLAYER_SKIP_IT;
      Bun.which = () => 'synthetic-clickhouse';
      const fs = await import('node:fs');
      const children = [];
      Bun.spawn = args => {
        const dir = args.find(a => a.startsWith('--path=')).slice(7, -6);
        fs.writeFileSync(dir + '/server.log', 'Application: Ready for connections.');
        let finish;
        const id = children.length + 1;
        const proc = { pid: 900000 + id, dir, killed: false, exitCode: null,
          exited: new Promise(r => finish = r),
          kill() {
            proc.killed = true;
            if (id === 1 || id === 4) { proc.exitCode = 137; finish(137); }
          } };
        children.push(proc);
        return proc;
      };
      globalThis.fetch = async () => ({ ok: true });
      const { prewarmLocalClickHouse, startLocalClickHouse, stopPrewarmedLocalClickHouse } = await import(${JSON.stringify(module)});
      prewarmLocalClickHouse(2);
      await (await startLocalClickHouse()).stop();
      await (await startLocalClickHouse()).stop();
      let now = Date.now();
      Date.now = () => now += 1000;
      process.kill = () => {
        if (${JSON.stringify(failure)} === 'permission') throw Object.assign(Error('denied'), { code: 'EPERM' });
        return true;
      };
      let rejected = false;
      try { stopPrewarmedLocalClickHouse(); }
      catch (error) {
        rejected = ${JSON.stringify(failure)} === 'permission' ? error.message === 'denied' : error.message.startsWith('pre-warm child exit could not be confirmed: pid=');
      }
      if (!rejected) throw Error('unconfirmed child accepted');
      if (![children[1], children[2]].every(p => p.killed && fs.existsSync(p.dir))) throw Error('cleanup guarantee lost');
      children[1].exitCode = children[2].exitCode = 137;
      stopPrewarmedLocalClickHouse();
      process.exit(0);
    `], { env: process.env, stdout: 'pipe', stderr: 'pipe' });
    expect(await new Response(child.stderr).text()).toBe('');
    expect(await child.exited).toBe(0);
  });
}

for (const shutdown of ['exit', 'stop'] as const) {
test(`${shutdown} removes real child processes and their owned directories`, async () => {
  const child = Bun.spawn([process.execPath, '-e', `
    delete process.env.TOKENLAYER_SKIP_IT;
    Bun.which = () => 'synthetic-clickhouse';
    const fs = await import('node:fs');
    const spawn = Bun.spawn;
    let spawned = 0;
    const spares = [];
    Bun.spawn = args => {
      const id = ++spawned;
      const dir = args.find(a => a.startsWith('--path=')).slice(7, -6);
      if (id !== 3) fs.writeFileSync(dir + '/server.log', 'Application: Ready for connections.');
      const proc = spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], { stdout: 'ignore', stderr: 'ignore' });
      if (id === 2 || id === 3) { spares.push(proc); console.log(JSON.stringify({ pid: proc.pid, dir })); }
      return proc;
    };
    globalThis.fetch = async () => ({ ok: true });
    const { prewarmLocalClickHouse, startLocalClickHouse, stopPrewarmedLocalClickHouse } = await import(${JSON.stringify(module)});
    prewarmLocalClickHouse(2);
    await (await startLocalClickHouse()).stop();
    await (await startLocalClickHouse()).stop();
    if (${JSON.stringify(shutdown)} === 'stop') {
      if (stopPrewarmedLocalClickHouse() !== 2) throw Error('wrong spare count');
      // WNOWAIT must leave Bun able to reap and settle both promises normally.
      await Promise.all(spares.map(proc => proc.exited));
    }
    process.exit(0);
  `], { env: process.env, stdout: 'pipe', stderr: 'pipe' });
  const owned: { pid: number; dir: string }[] = (await new Response(child.stdout).text()).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  expect(await child.exited).toBe(0);
  expectOnlyZombieDiagnostics(await new Response(child.stderr).text());
  expect(owned).toHaveLength(2);
  for (const { pid, dir } of owned) {
    // Linux can retain an orphan zombie until its subreaper runs. It cannot execute
    // or recreate files; distinguish that from a live child rather than requiring ESRCH.
    let inert = false;
    const deadline = Date.now() + 2000;
    do {
      try {
        process.kill(pid, 0);
        if (process.platform === 'linux') {
          const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
          inert = stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z');
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH' ||
            (error as NodeJS.ErrnoException).code === 'ENOENT') inert = true;
        else throw error;
      }
      if (!inert) await Bun.sleep(1);
    } while (!inert && Date.now() < deadline);
    expect(inert).toBe(true);
    expect(existsSync(dir)).toBe(false);
  }
});

}

for (const shutdown of ['stop', 'drain'] as const) {
  test(`${shutdown} accepts confirmed OS exit even when Bun's exit promise stalls`, async () => {
    const child = Bun.spawn([process.execPath, '-e', `
      delete process.env.TOKENLAYER_SKIP_IT;
      Bun.which = () => 'synthetic-clickhouse';
      const fs = await import('node:fs');
      const dirs = [];
      const spawn = Bun.spawn;
      const children = [];
      process.on('exit', () => { for (const proc of children) proc.kill('SIGKILL'); });
      Bun.spawn = args => {
        const dir = args.find(a => a.startsWith('--path=')).slice(7, -6);
        dirs.push(dir);
        fs.writeFileSync(dir + '/server.log', 'Application: Ready for connections.');
        const proc = spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], { stdout: 'ignore', stderr: 'ignore' });
        children.push(proc);
        // Force the independent OS probe, rather than Bun's cached exit fields.
        return { pid: proc.pid, exitCode: null, signalCode: null,
          exited: new Promise(() => {}), kill(signal) { proc.kill(signal); } };
      };
      globalThis.fetch = async () => ({ ok: true });
      const { prewarmLocalClickHouse, startLocalClickHouse, drainPrewarmedLocalClickHouse } = await import(${JSON.stringify(module)});
      prewarmLocalClickHouse(1);
      const first = await startLocalClickHouse();
      const deadline = setTimeout(() => { console.error('stalled exit promise'); process.exit(86); }, 500);
      if (${JSON.stringify(shutdown)} === 'stop') await first.stop();
      else {
        // The second ask starts one spare; keep cold callers independently owned.
        const second = await startLocalClickHouse();
        if (await drainPrewarmedLocalClickHouse() !== 1) throw Error('wrong spare count');
        await first.stop();
        await second.stop();
      }
      clearTimeout(deadline);
      if (dirs.some(dir => fs.existsSync(dir))) throw Error('owned directory leaked');
    `], { env: process.env, stdout: 'pipe', stderr: 'pipe' });
    try {
      const stderr = await new Response(child.stderr).text();
      expectOnlyZombieDiagnostics(stderr);
      expect(await child.exited).toBe(0);
    } finally { child.kill('SIGKILL'); await child.exited; }
  });
}

for (const shutdown of ['stop', 'drain'] as const) {
  test(`${shutdown} refuses unconfirmed exit and preserves the owned directory`, async () => {
    const child = Bun.spawn([process.execPath, '-e', `
      delete process.env.TOKENLAYER_SKIP_IT;
      Bun.which = () => 'synthetic-clickhouse';
      const fs = await import('node:fs');
      const children = [];
      Bun.spawn = args => {
        const dir = args.find(a => a.startsWith('--path=')).slice(7, -6);
        fs.writeFileSync(dir + '/server.log', 'Application: Ready for connections.');
        const proc = { pid: process.pid, dir, exitCode: null, exited: new Promise(() => {}), kill() {} };
        children.push(proc);
        return proc;
      };
      globalThis.fetch = async () => ({ ok: true });
      const { prewarmLocalClickHouse, startLocalClickHouse, drainPrewarmedLocalClickHouse } = await import(${JSON.stringify(module)});
      if (${JSON.stringify(shutdown)} === 'drain') prewarmLocalClickHouse(1);
      const first = await startLocalClickHouse();
      const second = ${JSON.stringify(shutdown)} === 'drain' ? await startLocalClickHouse() : null;
      let now = Date.now();
      Date.now = () => now += 1000; // deterministic deadline; no two-second sleep
      let error;
      try { if (second) await drainPrewarmedLocalClickHouse(); else await first.stop(); }
      catch (e) { error = e; }
      const cause = error instanceof AggregateError ? error.errors[0] : error;
      if (!cause?.message.includes('exit unconfirmed: pid=')) throw Error('missing exit diagnosis');
      if (!cause.message.includes('cachedExit=null, cachedSignal=undefined, killed=undefined')) throw Error('missing cached child status');
      if (process.platform === 'linux' && (!cause.message.includes('State:') || !cause.message.includes('wchan=') || !cause.message.includes('stat='))) throw Error('missing kernel child status');
      if (children.some(p => !fs.existsSync(p.dir))) throw Error('unconfirmed directory removed');
      for (const p of children) p.exitCode = 137;
      if (second) await drainPrewarmedLocalClickHouse();
      await first.stop();
      if (second) await second.stop();
      if (children.some(p => fs.existsSync(p.dir))) throw Error('confirmed directory leaked');
    `], { env: process.env, stdout: 'pipe', stderr: 'pipe' });
    try {
      expect(await new Response(child.stderr).text()).toBe('');
      expect(await child.exited).toBe(0);
    } finally { child.kill('SIGKILL'); await child.exited; }
  });
}

// Faithful replay of the hosted receipt: leader Z, two threads, SIGKILL pending,
// while waitid and Bun's cached fields/promise still report no completed group exit.
for (const platform of ['linux', 'darwin'] as const) {
  for (const shutdown of ['stop', 'drain', 'exit'] as const) {
    for (const state of platform === 'linux' && shutdown === 'stop' ? ['Z', 'S', 'D', 'unavailable'] : ['Z']) {
      test(`${shutdown} handles ${platform} leader state ${state} before the last thread exits`, async () => {
        const child = Bun.spawn([process.execPath, '-e', String.raw`
          const { mock, spyOn } = await import('bun:test');
          const fs = await import('node:fs');
          const read = fs.readFileSync;
          const children = [];
          Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });
          mock.module('node:fs', () => ({ ...fs, readFileSync(path, ...args) {
            if (String(path).startsWith('/proc/9') && String(path).endsWith('/status')) {
              if (${JSON.stringify(state)} === 'unavailable') throw Object.assign(Error('unavailable'), { code: 'EACCES' });
              return 'Name:\tclickhouse\nState:\t' + ${JSON.stringify(state)} + ' (fixture)\nPPid:\t' + process.pid + '\nThreads:\t2\nShdPnd:\t0000000000000100\n';
            }
            return read(path, ...args);
          } }));
          spyOn(await import('bun:ffi'), 'dlopen').mockImplementation(() => ({ symbols: { waitid: () => 0 } }));
          delete process.env.TOKENLAYER_SKIP_IT;
          Bun.which = () => 'synthetic-clickhouse';
          Bun.spawnSync = args => {
            if (JSON.stringify(args) !== JSON.stringify(['ps', '-o', 'stat=', '-p', String(children.find(p => p.pid === Number(args[4]))?.pid)])) throw Error('unexpected ps arguments');
            return { exitCode: 0, stdout: Buffer.from('Z+\n') };
          };
          process.kill = (pid, signal) => {
            if (signal !== 0 || !children.some(p => p.pid === pid)) throw Error('unexpected probe');
            return true;
          };
          Bun.spawn = args => {
            const dir = args.find(a => a.startsWith('--path=')).slice(7, -6);
            fs.writeFileSync(dir + '/server.log', 'Application: Ready for connections.');
            const proc = { pid: 900001 + children.length, dir, exitCode: null, signalCode: null,
              killed: false, exited: new Promise(() => {}), kill() {} };
            children.push(proc);
            return proc;
          };
          globalThis.fetch = async () => ({ ok: true });
          const api = await import(${JSON.stringify(module)});
          if (${JSON.stringify(shutdown)} !== 'stop') api.prewarmLocalClickHouse(1);
          const first = await api.startLocalClickHouse();
          const second = ${JSON.stringify(shutdown)} !== 'stop' ? await api.startLocalClickHouse() : null;
          let now = Date.now();
          Date.now = () => now += 1000;
          if (${JSON.stringify(shutdown)} === 'drain') await api.drainPrewarmedLocalClickHouse();
          if (${JSON.stringify(shutdown)} === 'exit') api.stopPrewarmedLocalClickHouse();
          if (${JSON.stringify(state)} === 'Z') {
            await first.stop();
            if (second) await second.stop();
          } else {
            let rejected = false;
            try { await first.stop(); } catch (e) { rejected = e.message.includes('exit unconfirmed: pid='); }
            if (!rejected || !fs.existsSync(children[0].dir)) throw Error('unconfirmed leader accepted');
            children[0].exitCode = 137;
            await first.stop();
          }
          if (children.some(p => fs.existsSync(p.dir))) throw Error('zombie directory retained');
        `], { env: process.env, stdout: 'pipe', stderr: 'pipe' });
        const stderr = await new Response(child.stderr).text();
        expect({ code: await child.exited, stderr }).toEqual({ code: 0, stderr: expect.any(String) });
        const diagnostics = stderr.trim().split('\n').filter(Boolean);
        expect(diagnostics).toHaveLength(state !== 'Z' ? 0 : shutdown === 'stop' ? 1 : 3);
        for (const line of diagnostics) {
          expect(line).toMatch(/local clickhouse zombie leader: pid=90000[1-3], threads=(2|unknown), phase=(stop|prewarm drain|exit)$/);
        }
      });
    }
  }
}
