import { expect, jest, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { codexLimits } from '../../src/usage/codex-limits';

for (const controlled of [false, true]) for (const exit of [true,false]) {
  test(`helper holds stdout after Codex ${exit ? 'exits' : 'hangs'} (${controlled ? 'pipe state' : 'real deadline'})`, async () => {
    const home = await mkdtemp(join(tmpdir(),'usage-helper-'));
    const pidFile = join(home,'helper');
    const ready = join(home,'written');
    try {
      await mkdir(join(home,'.local/bin'), {recursive:true});
      // $$ in a POSIX subshell still names the original shell. After it exits, only the helper
      // can write this partial line. A closed reader makes printf fail before the marker.
      await writeFile(join(home,'.local/bin/codex'), `#!/bin/sh
(
  ${controlled && exit ? 'while kill -0 "$$" 2>/dev/null; do /bin/sleep 0.01; done' : ''}
  printf '{' || exit 1
  echo "$$" > "${ready}"
  exec /bin/sleep 6
) &
echo $! > "${pidFile}"
${exit ? 'exit 0' : 'wait'}
`, {mode:0o700});
      const start = Date.now();
      if (!controlled) {
        expect(await codexLimits(home,home,800)).toBeUndefined();
        expect(Date.now()-start).toBeGreaterThanOrEqual(700);
        expect(Date.now()-start).toBeLessThan(2500);
        return;
      }
      const sleep = globalThis.setTimeout;
      jest.useFakeTimers();
      let finished = false, advanced = 0;
      const pending = codexLimits(home,home,800).finally(() => { finished = true; });
      try {
        for (let i = 0; i < 400 && !finished && !Bun.file(ready).size; i++)
          await new Promise<void>(resolve => sleep(resolve, 5));
        expect(Bun.file(ready).size).toBeGreaterThan(0);
        const shell = Number(await readFile(ready, 'utf8'));
        expect(shell).toBeGreaterThan(1);
        if (exit) expect(() => process.kill(shell, 0)).toThrow(/ESRCH|No such process/i);
        else process.kill(shell, 0);
        advanced = 799;
        jest.advanceTimersByTime(advanced);
        await new Promise<void>(resolve => sleep(resolve, 5));
        expect(finished).toBe(false);
      } finally {
        jest.advanceTimersByTime(800 - advanced);
        jest.useRealTimers();
      }
      expect(await pending).toBeUndefined();
    } finally {
      const pid = Number(await readFile(pidFile,'utf8'));
      if (pid > 1) try { process.kill(pid,'SIGKILL'); } catch {}
      await rm(home,{recursive:true,force:true});
    }
  }, 8000);
}

// Run a new writer each time. Only SSH is offline. The CLI is a real child on pipes.
for (const mode of ['stale', 'fresh', 'reset', 'absent', 'over', 'flood', 'exit', 'error', 'junk']) {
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
  if (mode === 'flood') while(true) writeSync(1,'x'.repeat(8192));
  const primary = {usedPercent:0,windowDurationMins:300,resetsAt:Math.floor(Date.now()/1000)+3600};
  const secondary = {...primary,usedPercent:mode === 'over' ? 101 : 80,windowDurationMins:10080};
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
      if (mode === 'flood') expect(Date.now()-now).toBeLessThan(4000);
      expect(await run()).toEqual(first);
      const calls = await readFile(join(home,'calls'),'utf8').catch(()=>'');
      if (fresh) {
        expect(calls).toBe('');
        expect(first.stale).toBe(false);
        return;
      }
      expect(calls).toMatch(/^\d+\n$/);
      expect(() => process.kill(Number(calls), 0)).toThrow();
      if (mode === 'over') expect(first).toMatchObject({pct:100,window:'7d'});
      else if (['stale','reset','absent'].includes(mode)) {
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
        if (mode === 'error') {
          for (const age of [301000,601000]) {
            const checkedAt = new Date(Date.now()-age).toISOString();
            const usageLimits = {checkedAt,windows:[{id:'primary',usedPercent:42,windowDurationMins:300}]};
            await writeFile(path, JSON.stringify({asked:Date.now()-age,usageLimits}));
            const retry = await run();
            expect(retry).toMatchObject(age === 301000 ? {pct:42,observed_at:checkedAt,stale:false} : {pct:12,stale:true});
            expect(await run()).toEqual(retry);
          }
        }
      }
    } finally { await rm(home,{recursive:true,force:true}); }
  }, 12000);
}
