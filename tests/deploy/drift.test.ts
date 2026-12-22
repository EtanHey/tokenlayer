import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { clickhouseBinary, diffPlist, drift, jobs, renderJob } from '../../scripts/deploy/jobs';
import { repoint } from '../../scripts/deploy/pin';

// Fixtures are the live plists of 19 Nov (M1 and M4) with the home folder as __HOME__, secrets and
// private paths replaced, and the two intentional changes applied: jobs run app/current (#196), and
// the M4 usage job runs Homebrew bun instead of the vite-plus shim (R9).
const home = '/Users/synthetic';
const site = { TOKENLAYER_DASHBOARD_LOGINS: 'synthetic@github', TOKENLAYER_DASHBOARD_ORIGIN: 'https://synthetic.invalid:8448', TOKENLAYER_RATCHET_OUTBOX: `${home}/outbox.md` };
const fixtures = 'tests/deploy/fixtures/plists';
mkdirSync('.local', { recursive: true });
const parse = (xml: string) => {
  const result = spawnSync('python3', ['-c', 'import json,plistlib,sys;json.dump(plistlib.loads(sys.stdin.buffer.read()),sys.stdout)'], { input: xml, encoding: 'utf8' });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
};

for (const machine of ['m1', 'm4'] as const) {
  for (const file of readdirSync(`${fixtures}/${machine}`)) {
    const job = file.replace(/^com\.tokenlayer\.|\.plist$/g, '');
    test(`${machine} ${job}: the template renders the live plist`, () => {
      const rendered = renderJob(job, { home, machine, clickhouse: `${home}/.local/bin/clickhouse-pinned`, site: key => site[key as keyof typeof site] });
      expect(parse(rendered)).toEqual(parse(readFileSync(`${fixtures}/${machine}/${file}`, 'utf8').replaceAll('__HOME__', home)));
    });
  }
}

test('every job a Mac runs has a fixture, and every fixture a job', () => {
  for (const machine of ['m1', 'm4'] as const) {
    const expected = Object.entries(jobs).filter(([, j]) => j.machines.includes(machine) && !j.optional).map(([n]) => `com.tokenlayer.${n}.plist`).sort();
    expect(readdirSync(`${fixtures}/${machine}`).sort()).toEqual(expected);
  }
});

test('m1 modelcheck keeps the installed outbox when rendered again without a site value', () => {
  const root = mkdtempSync(`${process.cwd()}/.local/modelcheck-`);
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const options = { home: root, machine: 'm1' as const, parse };
  const outbox = `${home}/model alerts.md`;
  const key = 'TOKENLAYER_MODELCHECK_OUTBOX';
  const xml = renderJob('modelcheck', { ...options, site: name => name === key ? outbox : undefined });
  const plist = parse(xml);
  expect(plist.ProgramArguments.slice(-2)).toEqual(['--inbox', outbox]);
  expect(plist.EnvironmentVariables[key]).toBe(outbox);
  mkdirSync(`${root}/Library/LaunchAgents`, { recursive: true });
  writeFileSync(`${root}/Library/LaunchAgents/com.tokenlayer.modelcheck.plist`, xml);
  const previous = process.env[key];
  try {
    delete process.env[key];
    expect(renderJob('modelcheck', options)).toBe(xml);
  } finally {
    if (previous !== undefined) process.env[key] = previous;
  }
});

test('a site value missing from env and the installed plist is refused, never guessed', () => {
  expect(() => renderJob('dashboard', { home, machine: 'm1', site: () => undefined })).toThrow('TOKENLAYER_DASHBOARD_LOGINS');
});

test('diffPlist names each differing path, never an env value, and prints only paths and flags elsewhere', () => {
  const live = { Label: 'x', ProgramArguments: ['/a/bun', '/a/main.ts'], EnvironmentVariables: { PATH: '/bin', TOKENLAYER_DASHBOARD_LOGINS: 'me@github', CLICKHOUSE_PASSWORD: 'p1' } };
  const repo = { Label: 'x', ProgramArguments: ['/b/bun', '/a/main.ts'], EnvironmentVariables: { TOKENLAYER_DASHBOARD_LOGINS: 'you@github', CLICKHOUSE_PASSWORD: 'p2', NEW: '1' }, KeepAlive: true };
  const lines = diffPlist(live, repo);
  expect(lines).toEqual([
    'EnvironmentVariables.CLICKHOUSE_PASSWORD: differs',
    'EnvironmentVariables.NEW: only-template',
    'EnvironmentVariables.PATH: only-live',
    'EnvironmentVariables.TOKENLAYER_DASHBOARD_LOGINS: differs',
    'KeepAlive: only-template (true)',
    'ProgramArguments[0]: differs (live "/a/bun", template "/b/bun")',
  ]);
  expect(lines.join('\n')).not.toMatch(/p1|p2|me@|you@/);
  expect(diffPlist(repo, structuredClone(repo))).toEqual([]);
});

// Security pre-review M2 (20 Nov): a block on one side only was printed whole, children and all. Values are synthetic.
const SECRET = /SYNTHETIC-SECRET/;
test('a block on one side only lists its key names, never its values, whatever the key is called', () => {
  const env = {
    CLIPROXY_MGMT_KEY: 'SYNTHETIC-SECRET-1', HUB_APIKEY: 'SYNTHETIC-SECRET-2', TOKENLAYER_AUTH: 'SYNTHETIC-SECRET-3', CLICKHOUSE_PASS: 'SYNTHETIC-SECRET-4',
    TOKENLAYER_MODE: 'SYNTHETIC-SECRET-5', NOTES: 'SYNTHETIC-SECRET-6', PATH: '/bin', TOKENLAYER_MACHINE: 'm1',
  };
  const names = Object.keys(env).sort();
  for (const [live, repo, side] of [[{ EnvironmentVariables: env }, {}, 'only-live'], [{}, { EnvironmentVariables: env }, 'only-template']] as const) {
    const lines = diffPlist(live, repo);
    expect(lines).toEqual(names.map(k => `EnvironmentVariables.${k}: ${side}`));
    expect(lines.join('\n')).not.toMatch(SECRET);
    expect(lines.join('\n')).not.toMatch(/\/bin|m1/); // innocent values are not printed either
  }
  const both = diffPlist({ EnvironmentVariables: env }, { EnvironmentVariables: Object.fromEntries(names.map(k => [k, 'other'])) });
  expect(both).toEqual(names.map(k => `EnvironmentVariables.${k}: differs`));
  expect(both.join('\n')).not.toMatch(SECRET);
  // A block that is a dict on one side and something else on the other names the shape, not the value.
  const shape = diffPlist({ EnvironmentVariables: { CLIPROXY_MGMT_KEY: 'SYNTHETIC-SECRET-1' } }, { EnvironmentVariables: 'SYNTHETIC-SECRET-7' });
  expect(shape).toEqual(['EnvironmentVariables: differs (live <dict>, template <string>)', 'EnvironmentVariables.CLIPROXY_MGMT_KEY: only-live']);
});

test('ProgramArguments prints paths and flags only; any other argument is redacted', () => {
  const live = { ProgramArguments: ['/opt/homebrew/bin/bun', '/app/current/src/ship/main.ts', '--password=SYNTHETIC-SECRET-8', 'SYNTHETIC-SECRET-9', '--machine', 'tail'] };
  const repo = { ProgramArguments: ['/opt/homebrew/bin/bun', '/app/current/src/ship/main.ts', '--password=SYNTHETIC-SECRET-10', 'SYNTHETIC-SECRET-11', '--verbose'] };
  const lines = diffPlist(live, repo);
  expect(lines).toEqual([
    'ProgramArguments[2]: differs',
    'ProgramArguments[3]: differs',
    'ProgramArguments[4]: differs (live "--machine", template "--verbose")',
    'ProgramArguments[5]: only-live',
  ]);
  expect(lines.join('\n')).not.toMatch(SECRET);
  const one = diffPlist(live, {});
  expect(one).toEqual([
    'ProgramArguments[0]: only-live ("/opt/homebrew/bin/bun")',
    'ProgramArguments[1]: only-live ("/app/current/src/ship/main.ts")',
    'ProgramArguments[2]: only-live',
    'ProgramArguments[3]: only-live',
    'ProgramArguments[4]: only-live ("--machine")',
    'ProgramArguments[5]: only-live',
  ]);
  expect(one.join('\n')).not.toMatch(SECRET);
});

test('drift: clean jobs pass; changed, missing and unmanaged jobs fail; ignored labels are listed', () => {
  const root = mkdtempSync(`${process.cwd()}/.local/drift-`);
  mkdirSync(`${root}/Library/LaunchAgents`, { recursive: true });
  mkdirSync(`${root}/.config/tokenlayer`, { recursive: true });
  const options = { home: root, machine: 'm4' as const, parse, site: () => undefined };
  const agents = `${root}/Library/LaunchAgents`;
  for (const job of ['jev', 'ship', 'usage']) writeFileSync(`${agents}/com.tokenlayer.${job}.plist`, renderJob(job, { home: root, machine: 'm4' }));
  expect(drift(options)).toEqual({ drifted: false, lines: ['ok    jev', 'ok    ship', 'ok    usage'] });

  const ship = `${agents}/com.tokenlayer.ship.plist`;
  const pinned = readFileSync(ship, 'utf8').replaceAll('/app/current', '/app/' + 'b'.repeat(40));
  writeFileSync(ship, pinned);
  expect(drift(options).lines).toContain('DRIFT ship:');
  writeFileSync(ship, repoint(pinned, `${root}/Gits/tokenlayer`, `${root}/.config/tokenlayer/app/current`));
  expect(drift(options).drifted).toBe(false);

  writeFileSync(`${agents}/com.tokenlayer.usage.plist`, renderJob('usage', { home: root, machine: 'm4' }).replace('/opt/homebrew/bin/bun', `${root}/.local/share/vite-plus/bin/bun`));
  writeFileSync(`${agents}/com.tokenlayer.spendtable.plist`, '<plist version="1.0"><dict><key>Label</key><string>com.tokenlayer.spendtable</string></dict></plist>');
  writeFileSync(`${agents}/com.tokenlayer.fable.plist`, renderJob('fable', { home: root, machine: 'm1' }));
  writeFileSync(`${agents}/com.example.other.plist`, '<plist version="1.0"><dict/></plist>');
  const result = drift(options);
  expect(result.drifted).toBe(true);
  expect(result.lines).toEqual([
    'DRIFT fable: installed, but the repo runs it on m1 only',
    'ok    jev',
    'ok    ship',
    'DRIFT spendtable: no template in this repo (add one, or list the label in ~/.config/tokenlayer/drift-ignore)',
    'DRIFT usage:',
    `        ProgramArguments[0]: differs (live "${root}/.local/share/vite-plus/bin/bun", template "/opt/homebrew/bin/bun")`,
  ]);

  writeFileSync(`${root}/.config/tokenlayer/drift-ignore`, '# outside this repo\ncom.tokenlayer.spendtable\ncom.tokenlayer.fable\n');
  rmSync(`${agents}/com.tokenlayer.ship.plist`);
  writeFileSync(`${agents}/com.tokenlayer.usage.plist`, renderJob('usage', { home: root, machine: 'm4' }));
  expect(drift(options)).toEqual({ drifted: true, lines: ['--    fable: ignored (drift-ignore)', 'ok    jev', 'DRIFT ship: not installed', '--    spendtable: ignored (drift-ignore)', 'ok    usage'] });
});

test('setup.sh <job> refuses before a pin, and hub/ship jobs point at their own action, without touching launchd', () => {
  const root = mkdtempSync(`${process.cwd()}/.local/job-`);
  const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/deploy/jobs.ts', 'install', ...args], { env: { ...process.env, HOME: root, PATH: '' }, encoding: 'utf8' });
  const fable = run('fable', 'm1');
  expect(fable.status).not.toBe(0);
  expect(fable.stderr).toContain('no pinned release');
  expect(run('ship', 'm4').stderr).toContain('installed by setup.sh ship');
  expect(run('m4-hub-watchdog', 'm4').stderr).toContain('m4-hub-watchdog is installed by the lead (see src/watchdog/README.md)');
  expect(run('usage', 'm1').stderr).toContain('usage runs on m4 only');
  for (const dir of ['Library/LaunchAgents', 'Library/Logs', '.config']) expect(existsSync(`${root}/${dir}`)).toBe(false); // bun's own cache aside, nothing written
});

test('the default ClickHouse binary is the one setup.sh hub downloads and verifies', () => {
  const ch = /CH="\$HOME\/([^"]+)"/.exec(readFileSync('scripts/deploy/setup.sh', 'utf8'))![1];
  expect(clickhouseBinary(home)).toBe(`${home}/${ch}`);
  expect(renderJob('clickhouse', { home, machine: 'm1' })).toContain(`<string>${home}/${ch}</string>`);
});

function driftFixture() {
  const root = mkdtempSync(`${process.cwd()}/.local/adoption-`);
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const agents = `${root}/Library/LaunchAgents`;
  mkdirSync(agents, { recursive: true });
  const options = { home: root, machine: 'm4' as const, parse };
  const jev = renderJob('jev', options);
  const app = `${root}/Library/Application Support/Golems/Jobs.noindex/Jev (TokenLayer).app/Contents`;
  mkdirSync(`${app}/MacOS`, { recursive: true });
  const launcher = `${app}/MacOS/JobLauncher`;
  const id = 'com.tokenlayer.jev.app';
  const bun = '/opt/homebrew/bin/bun';
  const adopted = jev.replace(bun, launcher).replace('<key>Label', `<key>AssociatedBundleIdentifiers</key><array><string>${id}</string></array><key>Label`);
  const info = (target = bun, bundle = id) => writeFileSync(`${app}/Info.plist`, `<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>${bundle}</string><key>JobLauncherProgram</key><string>${target}</string></dict></plist>`);
  const check = (xml: string) => {
    writeFileSync(`${agents}/com.tokenlayer.jev.plist`, xml);
    return drift(options).lines.filter(line => !line.endsWith(': not installed'));
  };
  return { root, agents, jev, adopted, info, check, bun, id };
}

test('drift accepts a Golems job app with matching association and original program', () => {
  const f = driftFixture();
  f.info();
  expect(f.check(f.adopted)).toEqual(['ok    jev']);
});

test('drift still compares trailing arguments and scheduling after adoption', () => {
  const f = driftFixture();
  f.info();
  const lines = f.check(f.adopted.replaceAll('/bin/jev.js', '/bin/other.js').replace('>60<', '>30<'));
  expect(lines.map(line => line.trim().split(':')[0])).toEqual(['DRIFT jev', 'ProgramArguments[1]', 'StartInterval']);
});

test('drift rejects mismatched or missing app metadata, extra associations and a changed direct program', () => {
  const f = driftFixture();
  expect(f.check(f.adopted)).toContain('DRIFT jev:');
  f.info('/other/bun');
  expect(f.check(f.adopted)).toContain('DRIFT jev:');
  f.info(f.bun, 'wrong.app');
  expect(f.check(f.adopted)).toContain('DRIFT jev:');
  f.info();
  expect(f.check(f.adopted.replace(f.id, 'wrong.app'))).toContain('DRIFT jev:');
  expect(f.check(f.adopted.replace(f.id, `${f.id}</string><string>extra.app`))).toContain('DRIFT jev:');
  expect(f.check(f.jev.replace(f.bun, '/other/bun'))).toContain('DRIFT jev:');
});

test('drift compares an installed M4 watchdog with its template and site settings', () => {
  const f = driftFixture();
  const xml = readFileSync('launchd/com.tokenlayer.m4-hub-watchdog.plist.template', 'utf8')
    .replaceAll('__HOME__', f.root).replace('__BUN__', f.bun).replace('__HUB_URL__', 'https://example.invalid')
    .replace('__TAILSCALE_PEER__', 'example').replace('__ORC_OUTBOX__', '/tmp/example.md');
  const file = `${f.agents}/com.tokenlayer.m4-hub-watchdog.plist`;
  writeFileSync(file, xml);
  expect(f.check(f.jev)).toContain('ok    m4-hub-watchdog');
  writeFileSync(file, xml.replace('>60<', '>45<'));
  expect(f.check(f.jev)).toContain('DRIFT m4-hub-watchdog:');
});
