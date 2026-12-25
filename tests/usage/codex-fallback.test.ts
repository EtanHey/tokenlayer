import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Run a new writer each time. Only SSH is offline. The CLI is a real child on pipes.
for (const mode of ['stale', 'fresh', 'reset', 'absent', 'hang', 'flood', 'exit', 'error', 'junk']) {
  test(`Codex fallback: ${mode}`, async () => {
    const home = await mkdtemp(join(tmpdir(), 'usage-cli-'));
    const cache = join(home, '.t3/caches'), bin = join(home, '.local/bin'), dir = join(home, '.config/tokenlayer');
    try {
      await mkdir(cache, {recursive:true});
      await mkdir(bin, {recursive:true});
      const now = Date.now(), fresh = mode === 'fresh', reset = mode === 'reset';
      if (mode !== 'absent') await writeFile(join(cache, 'codex.json'), JSON.stringify({
        driver:'codex', instanceId:'codex', enabled:true, status:'ready', auth:{status:'authenticated', email:'someone@example.com'},
        usageLimits:{checkedAt:new Date(now - (fresh || reset ? 0 : 700000)),
          windows:[{id:'primary', usedPercent:12, resetsAt:new Date(now + (reset ? -60000 : 60000))}]}
      }));
      await writeFile(join(home, 'offline.ts'), `const spawn = Bun.spawn;
        Bun.spawn = (args, opts) => args[1] === 'app-server' ? spawn(args, opts)
          : {stdout:new Blob([]).stream(), exited:Promise.resolve(1), kill(){}};`);
      await writeFile(join(bin, 'codex'), `#!${process.execPath}
import {appendFileSync, writeSync} from 'node:fs';
appendFileSync(process.env.HOME + '/calls', process.pid + '\\n');
if (process.argv[2] !== 'app-server') process.exit(1);
const mode = '${mode}';
const methods = ['initialize','initialized','account/rateLimits/read'];
for await (const line of console) {
  const {id,method} = JSON.parse(line);
  if (method !== methods.shift()) process.exit(2);
  if (id === 1) console.log(JSON.stringify({id,result:{}}));
  if (id !== 2) continue;
  if (mode === 'exit') process.exit(3);
  if (mode === 'hang') await new Promise(r=>setTimeout(r,30000));
  if (mode === 'flood') while(true) writeSync(1,'x'.repeat(8192));
  const primary = {usedPercent:0,windowDurationMins:300,resetsAt:Math.floor(Date.now()/1000)+3600};
  const secondary = {...primary,usedPercent:80,windowDurationMins:10080};
  const rateLimits = mode === 'junk' ? {primary:{usedPercent:'bad'}} : {primary,secondary,extra:'discard-me'};
  console.log(JSON.stringify(mode === 'error' ? {id,error:{}} : {id,result:{rateLimits}}));
}`, {mode:0o700});
      const run = async () => {
        const child = Bun.spawn([process.execPath,'--preload',join(home,'offline.ts'),resolve('src/usage/main.ts')],
          {env:{HOME:home}, stdout:'pipe',stderr:'pipe',timeout:9000});
        expect(await child.exited).toBe(0);
        expect(await new Response(child.stdout).text()).toBe('');
        expect(await new Response(child.stderr).text()).toBe('Vendor transfer unavailable\n');
        return JSON.parse(await readFile(join(dir,'usage.json'),'utf8')).vendors.codex;
      };
      const first = await run();
      expect(await run()).toEqual(first);
      const calls = await readFile(join(home,'calls'),'utf8').catch(()=>'');
      if (fresh) {
        expect(calls).toBe('');
        expect(first.stale).toBe(false);
        return;
      }
      expect(calls).toMatch(/^\d+\n$/);
      expect(() => process.kill(Number(calls), 0)).toThrow();
      if (['stale','reset','absent'].includes(mode)) {
        expect(first).toMatchObject({source:'codex-cli',pct:80,window:'7d',stale:false});
        expect(first.windows.map((w:any)=>w.pct)).toEqual([0,80]);
        expect(first.account_handle).toBeUndefined();
        expect(first.account_proof).toBeUndefined();
        expect(await readFile(join(dir,'codex-limits.json'),'utf8')).not.toContain('discard-me');
      } else expect(first).toMatchObject({source:'t3-cache:codex',pct:12,stale:true});
      if (mode === 'stale' || mode === 'error') {
        const path = join(dir,'codex-limits.json');
        const state = JSON.parse(await readFile(path,'utf8'));
        await writeFile(path, JSON.stringify({...state, asked:Date.now()-300000}));
        await run();
        expect((await readFile(join(home,'calls'),'utf8')).trim().split('\n')).toHaveLength(2);
      }
    } finally { await rm(home,{recursive:true,force:true}); }
  }, 12000);
}
