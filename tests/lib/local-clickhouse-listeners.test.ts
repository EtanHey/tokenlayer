import { expect } from 'bun:test';
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startLocalClickHouse } from '../../src/lib/local-clickhouse';
import { test } from '../support/clickhouse-gate';

/** Inspect only the owned server's sockets, including unexpected IPv6 listeners. */
function listeners(pid: number): string[] {
  if (process.platform === 'linux') {
    const fds = `/proc/${pid}/fd`;
    const sockets = new Set(readdirSync(fds).flatMap(fd => {
      try { return [readlinkSync(join(fds, fd))]; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    }));
    return ['tcp', 'tcp6'].flatMap(protocol =>
      readFileSync(`/proc/${pid}/net/${protocol}`, 'utf8').trim().split('\n').slice(1).flatMap(line => {
        const fields = line.trim().split(/\s+/);
        if (fields[3] !== '0A' || !sockets.has(`socket:[${fields[9]}]`)) return [];
        const [host, port] = fields[1]!.split(':');
        return [`${host === '0100007F' ? '127.0.0.1' : host}:${parseInt(port!, 16)}`];
      }));
  }
  const result = Bun.spawnSync(['lsof', '-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn']);
  expect(result.exitCode).toBe(0);
  return result.stdout.toString().split('\n').filter(line => line.startsWith('n')).map(line => line.slice(1));
}

for (const queryLog of [false, true]) {
  test(`throwaway ClickHouse listens only on HTTP/TCP and generates no RSA key (queryLog=${queryLog})`, async () => {
    let ports: { http: number; tcp: number };
    const local = await startLocalClickHouse({ queryLog }, () => {
      const http = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
      const tcp = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
      try { return ports = { http: http.port, tcp: tcp.port }; }
      finally { http.stop(true); tcp.stop(true); }
    });
    try {
      const disks = await local.client.queryJSON<{ path: string }>("SELECT path FROM system.disks WHERE name = 'default'");
      const dir = resolve(disks[0]!.path, '..');
      const pid = Number(/^PID: (\d+)$/m.exec(readFileSync(join(dir, 'data/status'), 'utf8'))?.[1]);
      expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
      const log = readFileSync(join(dir, 'server.log'), 'utf8');
      expect({ listeners: listeners(pid).sort(), rsaGenerated: log.includes('Generating new RSA key pair.') }).toEqual({
        listeners: [`127.0.0.1:${ports!.http}`, `127.0.0.1:${ports!.tcp}`].sort(), rsaGenerated: false,
      });
      expect(await local.client.exec('SELECT 1')).toBe('1\n');
    } finally { await local.stop(); }
  }, 40_000);
}
