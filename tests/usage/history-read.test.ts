import { expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { labelHash } from '../../src/lib/hash';

test('failed read preserves a damaged snapshot through an outage and heals on success', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-outage-'));
  try {
    const dir = join(home, '.config/tokenlayer'), preload = join(home, 'hub.ts');
    await mkdir(dir, {recursive:true});
    const path = join(dir, 'usage.json');
    const run = async (exit:number) => {
      await writeFile(preload, `Bun.spawn = () => ({stdout:Response.json({files:[]}).body, exited:Promise.resolve(${exit})});`);
      const child = Bun.spawn([process.execPath, '--preload', preload, resolve('src/usage/main.ts')],
        {env:{HOME:home}, stdout:'pipe', stderr:'pipe'});
      expect(await child.exited).toBe(0);
      return new Response(child.stderr).text();
    };
    await writeFile(path, '{"private":true}');
    expect(await run(1)).toBe('Vendor transfer unavailable\n');
    expect(JSON.parse(await readFile(path,'utf8'))).toMatchObject({stale:true, accounts:[]});
    for (const seed of ['{"saved":true}', '{']) {
      await writeFile(path, seed);
      if (seed !== '{') await chmod(path,0);
      const log = await run(1);
      await chmod(path,0o600);
      expect(await readFile(path,'utf8')).toBe(seed);
      expect(log.match(/usage.json/g)).toHaveLength(1);
      expect(log).toContain('Vendor transfer unavailable');
    }
    await run(0);
    expect(JSON.parse(await readFile(path,'utf8')).stale).toBe(false);
  } finally { await rm(home,{recursive:true,force:true}); }
});

for (const failure of ['EIO', 'ENOENT']) {
  test(`usage writer publishes fresh numbers on ${failure} and only initializes missing history`, async () => {
    const home = await mkdtemp(join(tmpdir(), 'usage-read-'));
    try {
      const dir = join(home, '.config/tokenlayer');
      await mkdir(dir, { recursive: true });
      const path = join(dir, 'usage-history.jsonl');
      const now = Date.now();
      const sample = (minutes: number, pct: number) => ({
        label: labelHash('fixture'), window: 'weekly', observed_at: new Date(now - minutes * 60000).toISOString(),
        pct, resets_at: null,
      });
      const seed = [sample(60, 20), sample(30, 30)].map(s => JSON.stringify(s)).join('\n') + '\n';
      if (failure === 'EIO') await writeFile(path, seed);
      const hub = { files: [{ id: 'fixture', provider: 'claude', account_type: 'oauth',
        quota: { observed_at: new Date(now).toISOString(), signals: {
          'Anthropic-Ratelimit-Unified-7d-Utilization': '0.4',
          'Anthropic-Ratelimit-Unified-7d-Status': 'allowed',
        } },
      }] };
      const preload = join(home, 'hub.ts');
      await writeFile(preload, `
        Bun.spawn = () => ({ stdout: Response.json(${JSON.stringify(hub)}).body, exited: Promise.resolve(0) });
        const file = Bun.file;
        Bun.file = (...args) => ${failure === 'EIO'} && args[0] === ${JSON.stringify(path)}
          ? { text: async () => { throw Object.assign(new Error('read failed'), { code: 'EIO' }); } }
          : file(...args);
      `);
      const proc = Bun.spawn([process.execPath, '--preload', preload, resolve('src/usage/main.ts')], {
        env: { HOME: home }, stdout: 'pipe', stderr: 'pipe',
      });
      expect(await proc.exited).toBe(0);
      const snapshot = JSON.parse(await readFile(join(dir, 'usage.json'), 'utf8'));
      expect(snapshot.stale).toBe(false);
      expect(snapshot.accounts[0]).toMatchObject({
        weekly_pct: 40, burn_weekly_pct_per_hour: null, projected_weekly_empty_at: null,
      });
      const history = await readFile(path, 'utf8');
      if (failure === 'EIO') expect(history).toBe(seed);
      else expect(JSON.parse(history)).toEqual(sample(0, 40));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
}
