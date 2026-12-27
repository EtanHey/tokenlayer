import { expect, spyOn } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clickhouseConfig, startServer } from '../../scripts/deploy/deploy';
import { ClickHouse } from '../../src/lib/clickhouse';
import { parseEnv } from '../../src/lib/env';

// XML errors can precede logger setup. Capture the real deploy child's inherited stderr.
function launch(root: string) {
  const spawn = Bun.spawn;
  let stderr = Promise.resolve('');
  const capture = spyOn(Bun, 'spawn').mockImplementation(((args: string[], options: Parameters<typeof spawn>[1]) => {
    const proc = spawn(args, { ...options, stderr: 'pipe' });
    if (proc.stderr instanceof ReadableStream) stderr = new Response(proc.stderr).text();
    return proc;
  }) as typeof spawn);
  try { return { proc: startServer(Bun.which('clickhouse') ?? 'clickhouse', root), stderr }; }
  finally { capture.mockRestore(); }
}

export async function deployServer(root: string, initial = (xml: string) => xml) {
  const config = join(root, '.config/tokenlayer');
  const data = join(root, 'Library/Application Support/tokenlayer/clickhouse');
  const log = join(root, 'Library/Logs/tokenlayer/clickhouse.err.log');
  const password = parseEnv(readFileSync(join(config, 'clickhouse.env'), 'utf8')).CLICKHOUSE_PASSWORD!;
  const listen = () => Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  let polls = 150;
  const deadline = Date.now() + 15_000;
  for (let attempt = 1; ; attempt++) {
    const offset = existsSync(log) ? readFileSync(log).length : 0;
    const sockets = [listen()];
    let http: number, tcp: number, final: string, xml: string;
    try {
      sockets.push(listen());
      [http, tcp] = sockets.map(s => s.port);
      final = clickhouseConfig(root).replace('<http_port>8123', `<http_port>${http}`).replace('<tcp_port>19000', `<tcp_port>${tcp}`);
      xml = initial(final);
      writeFileSync(join(config, 'clickhouse.xml'), xml, { mode: 0o600 });
    } finally { sockets.forEach(s => s.stop(true)); }
    const { proc, stderr } = launch(root);
    let handedOff = false;
    try {
      const reader = new ClickHouse({ url: `http://127.0.0.1:${http}`, user: 'tokenlayer', password, database: 'default' });
      const ended = () => proc.exitCode !== null || proc.signalCode !== null;
      let ready = false;
      while (polls-- > 0 && !ended() && Date.now() < deadline) {
        try {
          const signal = AbortSignal.timeout(Math.max(1, Math.min(1000, deadline - Date.now())));
          const ping = await fetch(`${reader.config.url}/ping`, { signal });
          ready = ping.ok && (await reader.exec("SELECT path FROM system.disks WHERE name='default'", signal)).trim() === data + '/';
        } catch { /* The listener may belong to the process that won the bind. */ }
        if (ready) break;
        await Bun.sleep(100);
      }
      if (ended()) {
        const code = await proc.exited;
        const errors = existsSync(log) ? readFileSync(log).subarray(offset).toString() : '';
        const lines = (await stderr).trim().split('\n');
        const reason = errors.split('\n').filter(line => /<(Error|Fatal)>/.test(line)).pop()
          ?? lines.filter(line => !/^\s*\d+\./.test(line) && /Exception|Error|Code:/.test(line)).pop() ?? lines.pop();
        if (attempt === 1 && !proc.signalCode && /Listen .*failed: .*Address already in use\b/.test(reason ?? '')) continue;
        throw Error(`ClickHouse attempt ${attempt} exited ${proc.signalCode ?? code}: ${reason || 'no error logged'}`);
      }
      // Close the pipe before awaiting stderr from a child that never became ready.
      if (!ready) proc.kill('SIGKILL');
      const tail = ready ? '' : (await stderr).trim().split('\n').slice(-5).join('\n');
      expect(ready, ready ? undefined : `ClickHouse attempt ${attempt} timed out: ${tail || 'no stderr'}`).toBe(true);
      handedOff = true;
      return { proc, reader, http, tcp, final, xml };
    } finally {
      if (!handedOff) { proc.kill('SIGKILL'); await proc.exited; }
    }
  }
}
