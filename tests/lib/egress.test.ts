import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const secret = 'sk-syntheticEgressSentinel123456789';
const root = join(import.meta.dir, '../..');
async function run(main: string, env: Record<string, string> = {}, preload?: string, args: string[] = []) {
  const home = mkdtempSync(join(tmpdir(), 'egress-home-'));
  try {
    const proc = Bun.spawn([process.execPath, ...(preload ? ['--preload', preload] : []), `src/${main}/main.ts`, ...args], {
      cwd: root, env: { PATH: process.env.PATH, HOME: home, TOKENLAYER_ENV: '/dev/null', TOKENLAYER_ENV_FILES: '/dev/null', ...env }, stdout: 'pipe', stderr: 'pipe',
    });
    return { out: await new Response(proc.stdout).text(), err: await new Response(proc.stderr).text(), code: await proc.exited };
  } finally { rmSync(home, { recursive: true, force: true }); }
}
function safe(result: { err: string }) {
  expect(result.err).toContain('[redacted]');
  expect(result.err).not.toContain(secret);
}

test('source output uses the egress choke point', () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]);
  for (const file of files(join(root, 'src'))) {
    if (file === join(root, 'src/lib/egress.ts')) continue;
    expect(readFileSync(file, 'utf8')).not.toMatch(/\bconsole\s*\.|\bprocess\s*\.\s*(?:stdout|stderr)\s*\.\s*write\s*\(/);
  }
});

test('steer API error redacts on stderr', async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response(secret, { status: 500 }) });
  try { safe(await run('steer', { CLIPROXY_MGMT_KEY: 'synthetic', TOKENLAYER_HUB_URL: server.url.href }, undefined, ['--once'])); }
  finally { server.stop(true); }
});

const fixtureWord = 'paperorchid';
const fixtureTail = 'F8dX4wZ2rB7cP1nU9hM3qJ6s';
const fixtureDigits = '01234567890123456789012345678901';
const fixturePrefix = 'fixture '.repeat(9);
const masked = '[redacted]';
const diagnosticCases = [
  ['JSON-escaped CLI tab', JSON.stringify(`tool\t--password\t${fixtureWord} --count 123`), fixtureWord,
    JSON.stringify(`tool\t--password\t${masked} --count 123`)],
  ['nested sensitive object', JSON.stringify({ auth: { note: `${fixtureWord} ] }`, extra: [{ count: 4 }] }, rows: 12 }), fixtureWord,
    JSON.stringify({ auth: masked, rows: 12 })],
  ['nested sensitive array', JSON.stringify({ auth: [{ note: fixtureWord }, [4]], rows: 12 }), fixtureWord,
    JSON.stringify({ auth: masked, rows: 12 })],
  ['separate product-name fragments', `${fixturePrefix}bad token ${fixtureTail} layer`, fixtureTail,
    `${fixturePrefix}bad token ${masked} layer`],
  ['underscored token name', `TOKEN_LAYER=${fixtureWord}`, fixtureWord, `TOKEN_LAYER=${masked}`],
  ['tab tail after a counter-like value', JSON.stringify(`credentials=3\t${fixtureWord}`), fixtureWord,
    JSON.stringify(`credentials=${masked}`)],
  ['newline value in escaped JSON', JSON.stringify(`apikey:\n${fixtureWord}\nrows=12`), fixtureWord,
    JSON.stringify(`apikey:\n${masked}\nrows=12`)],
  ['long digit-only credential', `credentials=${fixtureDigits}`, fixtureDigits, `credentials=${masked}`],
  ['passphrase field', `passphrase=${fixtureWord}`, fixtureWord, `passphrase=${masked}`],
  ['pwd field', `pwd=${fixtureWord}`, fixtureWord, `pwd=${masked}`],
] as const;

async function steerDiagnostic(detail: string) {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ error: detail }, { status: 500 }) });
  try {
    return await run('steer', { CLIPROXY_MGMT_KEY: 'inert', TOKENLAYER_HUB_URL: server.url.href }, undefined, ['--once']);
  } finally { server.stop(true); }
}

test.each(diagnosticCases)('steer stderr redacts %s', async (_name, detail, hidden, expected) => {
  const result = await steerDiagnostic(detail);
  expect(result.code).not.toBe(0);
  expect(result.err).toContain('GET /credentials -> 500:');
  expect(result.err).not.toContain(hidden);
  expect(result.err).toContain(`GET /credentials -> 500: ${expected}\n`);
});

test('steer stderr keeps JSON framing with an escaped, multiline sensitive object', async () => {
  const detail = JSON.stringify(`{"auth":\n {"note":"${fixtureWord}"}, "rows":12}`);
  const expected = JSON.stringify('{"auth":\n "[redacted]", "rows":12}');
  const result = await steerDiagnostic(detail);
  expect(result.err).not.toContain(fixtureWord);
  expect(result.err).toContain(`GET /credentials -> 500: ${expected}\n`);
});

test('steer stderr retains legitimate counters and long public numbers', async () => {
  const counters = `tokenlayer-steer: credentials=900000000 changes=0 errors=0 public_count=${fixtureDigits}`;
  const result = await steerDiagnostic(counters);
  expect(result.code).not.toBe(0);
  expect(result.err).toContain(counters);
});

test('drain startup path failure is redacted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-'));
  try {
    const path = join(dir, secret);
    writeFileSync(path, 'file');
    const result = await run('drain', { CLIPROXY_MGMT_KEY: 'synthetic', TOKENLAYER_STATE_DIR: path });
    safe(result);
    expect(result.code).not.toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const main of ['ship', 'usage']) test(`${main} uncaught throw is redacted on stderr`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-'));
  try {
    const preload = join(dir, 'inject.ts');
    // Run after imports but before entry-point initialization, without touching real services.
    writeFileSync(preload, `process.env.TOKENLAYER_ENV_FILES = '/dev/null'; process.env.TOKENLAYER_MACHINE = 'synthetic';\nObject.defineProperty(process, 'argv', { get() { throw new Error('${secret}'); } });\n`);
    const home = join(dir, secret);
    if (main === 'usage') writeFileSync(home, 'file');
    const result = await run(main, main === 'usage' ? { HOME: home } : {}, main === 'usage' ? undefined : preload);
    safe(result);
    expect(result.code).not.toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('steer snapshot redacts stdout without changing the input', async () => {
  const body = JSON.parse(readFileSync(join(root, 'tests/fixtures/steer/credentials-live-redacted.json'), 'utf8'));
  body.files[0].quota = { signals: { note: secret } };
  const server = Bun.serve({ port: 0, fetch: () => Response.json(body) });
  try {
    const result = await run('steer', { CLIPROXY_MGMT_KEY: 'synthetic', TOKENLAYER_HUB_URL: server.url.href }, undefined, ['--once', '--dry-run', '--snapshots']);
    expect(result.out).toContain('[redacted]');
    expect(result.out).not.toContain(secret);
    expect(body.files[0].quota.signals.note).toBe(secret);
  } finally { server.stop(true); }
});

for (const trigger of [`setTimeout(() => { throw new Error('${secret}'); }, 0)`, `Promise.reject(new Error('${secret}'))`]) test('fatal handlers redact and exit nonzero', async () => {
  const proc = Bun.spawn([process.execPath, '-e', `import { installErrorHandlers } from './src/lib/egress'; installErrorHandlers(); ${trigger}`], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  safe({ err: await new Response(proc.stderr).text() });
  expect(await proc.exited).toBe(1);
});

for (const main of ['drain', 'steer', 'ship', 'usage']) test(`${main} strips opaque configured values without nearby sensitive words`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-exact-'));
  const values = ['quiet orchard /+?=', 'amber meadow /+?=', 'silver hillside /+?=', 'violet river /+?=', 'copper valley /+?=', 'gentle forest /+?=', 'bright harbor /+?=', 'winter garden /+?='];
  const names = ['CLIPROXY_MGMT_KEY', 'CLIPROXY_ACCESS_KEY', 'CLICKHOUSE_PASSWORD', 'CUSTOM_SECRET', 'CUSTOM_TOKEN', 'CUSTOM_KEY', 'CUSTOM_AUTH', 'CUSTOM_PASSWORD'];
  const variants = values.flatMap(v => [v, encodeURIComponent(v), Buffer.from(v).toString('base64')]);
  try {
    const config = join(dir, 'synthetic.env');
    writeFileSync(config, names.map((n, i) => `${n}="${values[i]}"`).join('\n'));
    const preload = join(dir, 'inject.ts');
    // Wait for the fatal handler; synchronous entry-point env loading finishes before setImmediate. Block all network access.
    writeFileSync(preload, `globalThis.fetch = () => new Promise(() => {}); ${main === 'usage' ? 'Bun.spawn = () => ({ stdout: new Response(\"\").body, exited: new Promise(() => {}), kill() {} });' : ''}\nprocess.on('newListener', function ready(event) { if (event !== 'uncaughtException') return; process.off('newListener', ready); setImmediate(() => { throw new Error(${JSON.stringify('ordinary failure ' + 'distance '.repeat(30) + variants.join(' | '))}); }); });`);
    const result = await run(main, { TOKENLAYER_ENV: config, TOKENLAYER_ENV_FILES: config, TOKENLAYER_MACHINE: 'synthetic', TOKENLAYER_STATE_DIR: join(dir, 'state'), TOKENLAYER_SHIP_STATE: join(dir, 'ship.json'), ...(main === 'usage' ? Object.fromEntries(names.map((n, i) => [n, values[i]])) : {}) }, preload, main === 'steer' ? ['--once'] : []);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('[redacted]');
    for (const v of variants) expect(result.err).not.toContain(v);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('exact stripping precedes patterns, handles overlap and preserves case', async () => {
  const proc = Bun.spawn([process.execPath, '-e', `
    import { registerSecrets, sanitizeOutput, writeOut } from './src/lib/egress';
    registerSecrets({ A_KEY: 'quiet meadow', B_AUTH: 'quiet meadow extended', EMPTY_SECRET: '' });
    const input = 'quiet meadow extended | QUIET MEADOW | public count 123';
    if (sanitizeOutput(input) !== '[redacted] | QUIET MEADOW | public count 123') process.exit(3);
    writeOut(input);
  `], { cwd: root, env: { PATH: process.env.PATH }, stdout: 'pipe', stderr: 'pipe' });
  expect(await new Response(proc.stdout).text()).toBe('[redacted] | QUIET MEADOW | public count 123\n');
  expect(await proc.exited).toBe(0);
});

test('a registered secret that contains the named address is redacted whole, and the address itself survives', async () => {
  const input = 'for someone@example.com: opaque/someone@example.com/value, not hidden@example.com';
  const proc = Bun.spawn([process.execPath, '-e', `import { registerSecrets, sanitizeNaming } from './src/lib/egress'; registerSecrets({ TRIAL_PASSWORD: 'opaque/someone@example.com/value' }); process.stdout.write(sanitizeNaming(${JSON.stringify(input)}, ['someone@example.com']));`], { cwd: root, env: { PATH: process.env.PATH }, stdout: 'pipe' });
  expect(await new Response(proc.stdout).text()).toBe('for someone@example.com: [redacted], not [redacted]');
  expect(await proc.exited).toBe(0);
});

test('stack review: every program prefix and non-secret TOKENLAYER setting survives', async () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]);
  const names = [...new Set(files(join(root, 'src')).flatMap(f => [...readFileSync(f, 'utf8').matchAll(/TOKENLAYER_[A-Z_]+/g)].map(m => m[0])))];
  const settings = Object.fromEntries(names.map((name, i) => [name, ['m1', '5', 'e', '/synthetic/path', 'http://localhost:8317'][i % 5]]));
  const lines = ['ship', 'drain', 'steer', 'usage', 'schema'].map(p => `tokenlayer-${p}: files=5 machine=m1 errors=0`);
  const input = [...lines, ...Object.entries(settings).map(([k, v]) => `${k}=${v}`)].join('\n');
  const proc = Bun.spawn([process.execPath, '-e', `import { registerSecrets, sanitizeOutput } from './src/lib/egress'; registerSecrets(${JSON.stringify(settings)}); process.stdout.write(sanitizeOutput(${JSON.stringify(input)}));`], { cwd: root, env: { PATH: process.env.PATH }, stdout: 'pipe' });
  expect(await new Response(proc.stdout).text()).toBe(input);
  expect(await proc.exited).toBe(0);
});
