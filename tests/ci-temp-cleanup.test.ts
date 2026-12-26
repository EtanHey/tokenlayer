import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { auditParts, auditSuite } from '../scripts/test-temp-cleanup';
const run = (code: string) => auditSuite({ command: [process.execPath, '-e', code], quiet: true });
test('tmpfs stop exits immediately even when the stderr reader is gone', () => {
  const code = `
    import { checkScratch } from './scripts/test-temp-cleanup';
    setTimeout(() => process.exit(2), 10000);
    try { checkScratch(0, 0, new Map()); } catch { /* the job keeps running */ }
  `;
  const probe = Bun.spawnSync(['bash', '-c', 'set -o pipefail; "$1" -e "$2" 2>&1 | true', '_', process.execPath, code],
    { timeout: 3000 });
  expect(probe.exitCode).toBe(1);
}, 15000);
test('tmpfs monitor reports the running shard and its stderr', () => {
  mkdirSync('.local', { recursive: true });
  const parent = mkdtempSync(resolve('.local/monitor-'));
  try {
    const probe = Bun.spawnSync([process.execPath, '-e', `
      import { auditMonitoredParts, checkScratch } from './scripts/test-temp-cleanup';
      const part = { label: 'shard 3', report: 'unused', parent: ${JSON.stringify(parent)}, quiet: true,
        command: [process.execPath, '-e', 'console.error("active.test.ts"); await Bun.sleep(2000)'] };
      await auditMonitoredParts(['active.test.ts'], [part], 1, running => {
        if (running.get('shard 3')) checkScratch(0, 0, running);
      });
    `]);
    const error = probe.stderr.toString();
    expect(probe.exitCode, error).toBe(1);
    expect(error).toContain('4 GiB');
    expect(error).toContain('shard 3\nactive.test.ts');
  } finally { rmSync(parent, { recursive: true, force: true }); }
});
test('tmpfs stop prints only the latest lines of each running shard before exit', () => {
  mkdirSync('.local', { recursive: true });
  const parent = mkdtempSync(resolve('.local/stop-'));
  try {
    const probe = Bun.spawnSync([process.execPath, '-e', `
    import * as audit from './scripts/test-temp-cleanup';
    const running = new Map([['shard 2', 'other.test.ts']]);
    const code = 'for (let i = 0; i < 50; i++) console.error("case-" + i); console.error("1 pass")';
    await audit.auditSuite({ command: [process.execPath, '-e', code], quiet: true, minimum: 1, parent: ${JSON.stringify(parent)},
      onStderr(text) {
        if (!text.includes('1 pass')) return;
        running.set('shard 1', text);
        audit.checkScratch(4 * 1024 ** 3, 1024 ** 3, running);
      }
    });
    `]);
    const error = probe.stderr.toString();
    expect(probe.exitCode, error).toBe(1);
    expect(error).toContain('4 GiB');
    expect(error).toContain('shard 2\nother.test.ts');
    expect(error).toContain('shard 1\ncase-11\n');
    expect(error).toContain('case-49\n1 pass');
    expect(error).not.toContain('case-10\n');
  } finally { rmSync(parent, { recursive: true, force: true }); }
});
test('standalone audit accepts a substantial clean run', async () => {
  expect(await run('console.error("1000 pass")')).toEqual({ passed: 1000 });
});
test('standalone audit rejects residue, failed children and vacuous runs', async () => {
  await expect(run('require("fs").mkdirSync(process.env.TMPDIR + "/leftover"); console.error("1000 pass")')).rejects.toThrow('leftover=["leftover"]');
  await expect(run('console.error("1000 pass"); process.exit(1)')).rejects.toThrow('exit=1');
  await expect(run('console.error("0 pass")')).rejects.toThrow('passed=0');
});

async function suite(fault = '') {
  mkdirSync('.local', { recursive: true });
  const parent = mkdtempSync(resolve('.local/audit-'));
  try {
    const files = ['a', 'b', 'c', 'd'];
    const parts = files.map((file, index) => {
      const report = resolve(parent, file + '.xml');
      const name = fault === 'duplicate' && file === 'c' ? 'a' : file;
      const xml = `<testsuites><testsuite name="${name}" file="${name}"><testcase file="${name}" /></testsuite></testsuites>`;
      const code = `
        const fs = require('node:fs');
        if (${file === 'c' && fault === 'residue'}) fs.mkdirSync(process.env.TMPDIR + '/forgotten');
        if (${file !== 'c' || fault !== 'missing'}) fs.writeFileSync(${JSON.stringify(report)}, ${JSON.stringify(xml)});
        console.error('1 pass');
        if (${file === 'c' && fault === 'kill'}) process.kill(process.pid, 'SIGKILL');
      `;
      return { label: 'shard ' + (index + 1), report, command: [process.execPath, '-e', code], parent, quiet: true };
    });
    if (fault === 'gap') files.push('omitted.test.ts');
    return await auditParts(files, parts, fault === 'floor' ? 5 : 4);
  } finally { rmSync(parent, { recursive: true, force: true }); }
}

test('clean shards contribute their sum', async () => {
  expect(await suite()).toBe(4);
});
test('the audit identifies the shard leaving residue', async () => {
  await expect(suite('residue')).rejects.toThrow(/shard 3.*forgotten/);
});
test('even a shard killed after writing its report fails', async () => {
  await expect(suite('kill')).rejects.toThrow(/shard 3.*exit=/);
});
test('coverage rejects a gap, duplicate, missing report or insufficient passes', async () => {
  await expect(auditParts([], [], 1)).rejects.toThrow('empty test phase');
  await expect(suite('gap')).rejects.toThrow('omitted.test.ts');
  await expect(suite('duplicate')).rejects.toThrow('duplicate');
  await expect(suite('missing')).rejects.toThrow('shard 3');
  await expect(suite('floor')).rejects.toThrow('minimum');
});
