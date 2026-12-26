import { expect, test } from 'bun:test';
import { join } from 'node:path';

// Synthetic processes, as in the other local-clickhouse tests here: no ClickHouse needed.
for (const reuse of [false, true]) test(`a dead spare that cannot be cleaned up costs the caller nothing, is reported, and is tried again by the pool (port reuse: ${reuse})`, async () => {
  const module = join(import.meta.dir, '../../src/lib/local-clickhouse.ts');
  const child = Bun.spawn([process.execPath, '-e', `
    const fs = await import('node:fs');
    delete process.env.TOKENLAYER_SKIP_IT;
    Bun.which = () => 'synthetic-clickhouse';
    const servers = [], owners = new Map();
    const reuse = ${reuse};
    let socket = 0;
    Bun.listen = () => {
      const i = socket++;
      // HTTP 20101, 20102, 20103, then the refill either gets 20104 or loses 20102 to the spare.
      return { port: i % 2 ? 30101 + (i >> 1) : reuse && i === 6 ? 20102 : 20101 + (i >> 1), stop() {} };
    };
    Bun.spawn = args => {
      const arg = name => args.find(a => a.startsWith(name)).slice(name.length);
      const server = { pid: 900001 + servers.length, exitCode: null, exited: new Promise(() => {}), stuck: false, answers: true,
        dir: arg('--path=').slice(0, -6), port: arg('--http_port='), kill() {
          if (this.stuck || this.exitCode !== null) return;
          this.exitCode = 137;
          owners.delete(this.port);
        } };
      servers.push(server);
      if (owners.has(server.port)) {
        server.exitCode = 1;
        server.exited = Promise.resolve(1);
        return server;
      }
      owners.set(server.port, server);
      fs.writeFileSync(server.dir + '/server.log', 'Application: Ready for connections.');
      return server;
    };
    process.kill = () => true; // the OS still knows every process: no evidence that one is gone
    globalThis.fetch = async url => {
      if (!owners.get(new URL(url).port)?.answers) throw Error('ECONNREFUSED');
      return { ok: true };
    };
    const api = await import(${JSON.stringify(module)});
    const fail = why => { throw Error(why); };
    try {
      api.prewarmLocalClickHouse(1);
      const ready = Promise.withResolvers();
      const prepare = async client => {
        if (owners.get(new URL(client.config.url).port) === servers[1]) ready.resolve();
      };
      await (await api.startLocalClickHouse({ prepare })).stop();
      await (await api.startLocalClickHouse({ prepare })).stop();
      const spare = servers[1]; // the second ask starts the spare before its cold caller
      await ready.promise;
      spare.answers = false;
      spare.stuck = true;
      const count = servers.length;
      const local = await api.startLocalClickHouse({ prepare });
      // The refill (including the forced losing bind), then the caller's own fresh server.
      if (servers.length !== count + (reuse ? 3 : 2)) fail('starts: ' + (servers.length - count));
      if (reuse && (servers[count].port !== spare.port || servers[count].exitCode !== 1 ||
          owners.get(spare.port) !== spare)) fail('did not lose the bind to the spare');
      const [refill, replacement] = servers.slice(count).filter(s => s.exitCode === null);
      if (!replacement || owners.get(new URL(local.client.config.url).port) !== replacement) fail('not a fresh server');
      if (!fs.existsSync(spare.dir)) fail('the evidence is gone');
      await local.stop();
      if (replacement.exitCode !== 137 || refill.exitCode !== null) fail('stopped the wrong handle');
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
