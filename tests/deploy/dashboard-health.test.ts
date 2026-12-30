import { expect, test } from 'bun:test';
import { plan, prelude, quote } from '../../scripts/after-merge-install';

const options = { sha: 'a'.repeat(40), stamp: '20000101T000000Z', clickhouse: 'unused' };
const health = plan(options).find(s => s.id === 'm1-dashboard')!.health!.script;
const login = 'someone@example.com';

async function check(delay: number, rows = 1, status = 200) {
  const hostname = [127, 0, 0, 1].join('.');
  let requests = 0;
  function listen(port: number) {
    return Bun.serve({ hostname, port, fetch(req) {
      requests++;
      if (new URL(req.url).pathname !== '/api/burn' || req.headers.get('Tailscale-User-Login') !== login)
        return new Response(null, { status: 403 });
      return Response.json({ rows: Array(rows).fill({}) }, { status: requests === 1 ? status : 200 });
    } });
  }
  let server = listen(0);
  const port = server.port!;
  if (delay) await server.stop(true);
  const timer = delay > 0 ? setTimeout(() => { server = listen(port); }, delay) : undefined;
  try {
    const script = delay < 0 ? health.replace('within 60', 'within 2') : health;
    const start = performance.now();
    const child = Bun.spawn(['/bin/bash', '-c', `${prelude('m1', options)}
plutil() { case "$2" in *PORT) echo ${port};; *) echo "$FAKE_LOGIN";; esac; }
set -x
${script.replace('/opt/homebrew/bin/bun', quote(process.execPath))}`],
      { env: { HOME: '/nonexistent', FAKE_LOGIN: login }, stderr: 'pipe', timeout: 7500 });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(out + err).not.toContain(login);
    return { code, out, err, requests, elapsed: performance.now() - start };
  } finally {
    clearTimeout(timer);
    await server.stop(true);
  }
}

test('burn waits for a dashboard that starts listening three seconds late', async () => {
  const result = await check(3000);
  expect(result.code, result.err).toBe(0);
  expect(result.out).toBe('burn rows 1\n');
}, 9000);

test('burn stops at the shortened deadline when nobody listens', async () => {
  const result = await check(-1);
  expect(result.code).toBe(1);
  expect(result.elapsed).toBeLessThan(4000);
  expect(result.err.replace('+ set +x\n', '')).toMatch(/^burn failed after [23]s: connection refused\n$/);
}, 9000);

test('burn retries a startup 503', async () => {
  const result = await check(0, 1, 503);
  expect(result.code).toBe(0);
  expect(result.requests).toBe(2);
}, 9000);

test('burn accepts rows immediately and rejects empty data and forbidden requests immediately', async () => {
  for (const [rows, status, code] of [[1, 200, 0], [0, 200, 1], [1, 403, 1]]) {
    const result = await check(0, rows, status);
    expect(result.code).toBe(code);
    expect(result.requests).toBe(1);
    expect(result.elapsed).toBeLessThan(2000);
  }
}, 9000);
