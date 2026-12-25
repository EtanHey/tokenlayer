import { expect, test } from 'bun:test';
import { join } from 'node:path';

// Synthetic processes, as in the other local-clickhouse tests here: no ClickHouse needed.
test('a dead spare that cannot be cleaned up costs the caller nothing, is reported, and is tried again by the pool', async () => {
  const module = join(import.meta.dir, '../../src/lib/local-clickhouse.ts');
  const child = Bun.spawn([process.execPath, '-e', `
    const fs = await import('node:fs');
    delete process.env.TOKENLAYER_SKIP_IT;
    Bun.which = () => 'synthetic-clickhouse';
    const servers = [];
    Bun.spawn = args => {
      const arg = name => args.find(a => a.startsWith(name)).slice(name.length);
      const server = { pid: 900001 + servers.length, exitCode: null, exited: new Promise(() => {}), stuck: false, answers: true,
        dir: arg('--path=').slice(0, -6), port: arg('--http_port='), kill() { if (!this.stuck) this.exitCode = 137; } };
      servers.push(server);
      fs.writeFileSync(server.dir + '/server.log', 'Application: Ready for connections.');
      return server;
    };
    process.kill = () => true; // the OS still knows every process: no evidence that one is gone
    globalThis.fetch = async url => {
      // The latest start on a port is the one that has it.
      if (!servers.findLast(s => s.port === new URL(url).port).answers) throw Error('ECONNREFUSED');
      return { ok: true };
    };
    const api = await import(${JSON.stringify(module)});
    const fail = why => { throw Error(why); };
    try {
      api.prewarmLocalClickHouse(1);
      await (await api.startLocalClickHouse()).stop();
      await (await api.startLocalClickHouse()).stop();
      const spare = servers[1]; // the second ask starts the spare before its cold caller
      await Bun.sleep(0);
      spare.answers = false;
      spare.stuck = true;
      const count = servers.length;
      const local = await api.startLocalClickHouse();
      // The refill of the pool, then the caller's own fresh server.
      if (servers.length !== count + 2) fail('starts: ' + (servers.length - count));
      if (!servers.slice(count).some(s => s.port === new URL(local.client.config.url).port)) fail('not a fresh server');
      if (!fs.existsSync(spare.dir)) fail('the evidence is gone');
      await local.stop();
      let failure;
      try { api.stopPrewarmedLocalClickHouse(); } catch (e) { failure = e; }
      if (!failure?.message.includes('pid=' + spare.pid)) fail('the pool forgot the dead spare');
      spare.stuck = false;
      if (api.stopPrewarmedLocalClickHouse() !== 1) fail('not tried again');
      if (fs.existsSync(spare.dir)) fail('directory left');
      if (api.stopPrewarmedLocalClickHouse() !== 0) fail('still on the list');
    } finally { for (const s of servers) fs.rmSync(s.dir, { recursive: true, force: true }); }
    process.exit(0);
  `], { stdout: 'pipe', stderr: 'pipe', env: process.env });
  const stderr = await new Response(child.stderr).text();
  expect(stderr).toMatch(/^local clickhouse spare not cleaned up yet: local clickhouse exit unconfirmed: pid=900002, phase=stop, .*\n$/);
  expect(await child.exited).toBe(0);
}, 20_000);
