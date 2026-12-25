import { expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

for (const [name, stale, crlf] of [
  ['stale installer refuses before any dry-run probe', true, false],
  ['identical installer proceeds across different commits', false, false],
  ['installer proceeds after Git converts LF to CRLF', false, true],
] as const) {
  test(name, () => {
    mkdirSync('.local', { recursive: true });
    const cwd = mkdtempSync(join(process.cwd(), '.local/installer-'));
    try {
      const script = 'scripts/after-merge-install.ts';
      const file = join(cwd, script);
      mkdirSync(join(cwd, 'scripts/deploy'), { recursive: true });
      copyFileSync(join(import.meta.dir, '../..', script), file);
      writeFileSync(join(cwd, 'scripts/deploy/setup.sh'), 'CH="$HOME/test"\n');
      const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgSign=false', ...args], { cwd, encoding: 'utf8' }).trim();
      git('init', '-q');
      git('add', 'scripts');
      git('commit', '-qm', 'base');
      if (stale) appendFileSync(file, '// new installer\n');
      git('commit', '-qam', 'target', '--allow-empty');
      const sha = git('rev-parse', 'HEAD');
      git('checkout', '-q', 'HEAD^');

      if (crlf) {
        git('config', 'core.autocrlf', 'true');
        rmSync(file);
        git('checkout', '--', script);
        expect(readFileSync(file, 'utf8')).toContain('\r\n');
        expect(git('show', `${sha}:${script}`)).not.toContain('\r\n');
      }

      // Both local and remote probes stop at these stand-ins.
      for (const tool of ['bash', 'ssh']) writeFileSync(join(cwd, tool), '#!/bin/sh\ntouch "$HOME/probed"\n', { mode: 0o755 });
      const result = spawnSync(process.execPath, [script, '--commit', sha.slice(0, 10)], {
        cwd, encoding: 'utf8', env: { HOME: cwd, PATH: `${cwd}:/usr/bin:/bin` },
      });
      expect(result.status).toBe(stale ? 2 : 0);
      expect(existsSync(join(cwd, 'probed'))).toBe(!stale);
      if (stale) {
        expect(result.stderr.trim().split('\n')).toHaveLength(1);
        expect(result.stderr).toContain(`git -C ~/Gits/tokenlayer merge --ff-only ${sha}`);
        expect(result.stderr).toMatch(new RegExp(`stop com\\.tokenlayer\\.usage-daily first .*scripts/deploy/setup\\.sh use ${sha}`));
      } else expect(result.stdout).toContain(`DRY RUN (read-only: nothing below is changed) for ${sha}`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}
