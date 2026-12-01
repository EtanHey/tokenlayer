import { expect, test } from 'bun:test';
import { join } from 'node:path';

const module = join(import.meta.dir, '../../src/lib/local-clickhouse.ts');
for (const timing of ['off', 'broken', 'valid']) {
  test(`failed timing writes preserve start/reload/stop/drain/exit (timing=${timing})`, async () => {
    const child = Bun.spawn([process.execPath, '-e', `
      const fs = await import('node:fs');
      const root = fs.mkdtempSync('/tmp/ch-timing-failure-');
      if (${timing !== 'off'}) process.env.TOKENLAYER_CH_TIMING_FILE = root + ${JSON.stringify(timing === 'broken' ? '/missing/phases.jsonl' : '/phases.jsonl')};
      else delete process.env.TOKENLAYER_CH_TIMING_FILE;
      process.env.TOKENLAYER_CH_TIMING_LABEL = 'candidate';
      delete process.env.TOKENLAYER_SKIP_IT;
      Bun.which = () => process.execPath;
      const dirs = [], procs = [];
      const events = ['starting up', 'Available RAM', 'Writing pid', 'Set max number of threads', 'Generating new RSA key pair.', 'Requested any available port', "Configuration parameter 'interserver_http_host'", 'Updating DNS cache', 'Updated DNS cache', 'Loading metadata', 'Loaded metadata.', 'Listening for replica communication (interserver)', 'Listening for http://', 'Listening for native protocol (tcp)', 'Ready for connections.'];
      Bun.spawn = args => {
        const dir = args.find(a => a.startsWith('--path=')).slice(7, -6);
        dirs.push(dir);
        fs.writeFileSync(dir + '/server.log', events.map((event, i) => '2026.11.30 12:00:00.' + String(i * 10).padStart(3, '0') + '000 [ 1 ] {} <Information> Application: ' + event + ' PRIVATE_MARKER').join('\\n'));
        const proc = { pid: 900001 + procs.length, exitCode: null, exited: new Promise(() => {}), kill() { this.exitCode = 137; } };
        procs.push(proc);
        return proc;
      };
      globalThis.fetch = async () => ({ ok: true });
      const { ClickHouse } = await import(${JSON.stringify(join(import.meta.dir, '../../src/lib/clickhouse.ts'))});
      ClickHouse.prototype.exec = async sql => { if (sql.includes('fail')) throw Error('reload sentinel'); return 'reload result'; };
      const api = await import(${JSON.stringify(module)});
      try {
        const local = await api.startLocalClickHouse();
        if (await local.client.exec('SYSTEM RELOAD CONFIG') !== 'reload result') throw Error('reload result lost');
        ClickHouse.prototype.exec = async () => { throw Error('reload sentinel'); };
        try { await local.client.exec('SYSTEM RELOAD CONFIG'); throw Error('reload failure lost'); }
        catch (e) { if (e.message !== 'reload sentinel') throw e; }
        await local.stop();
        api.prewarmLocalClickHouse(1);
        await (await api.startLocalClickHouse()).stop();
        await (await api.startLocalClickHouse()).stop();
        await api.drainPrewarmedLocalClickHouse();
        await (await api.startLocalClickHouse()).stop();
        await (await api.startLocalClickHouse()).stop();
        api.stopPrewarmedLocalClickHouse();
        if (${timing === 'valid'}) {
          const rows = fs.readFileSync(root + '/phases.jsonl', 'utf8').trim().split('\\n').map(JSON.parse);
          if (rows.some(r => r.suite !== 'candidate')) throw Error('suite label lost');
          for (const phase of ['spawn', 'ready', 'reload', 'stop', 'prewarm drain', 'exit', 'wait for exit', 'directory removal']) {
            if (!rows.some(r => r.phase === phase && Number.isFinite(r.ms))) throw Error('missing phase ' + phase);
          }
          const phases = rows.map(r => r.phase);
          const milestones = rows.find(r => r.phase === 'ready').milestones;
          if (JSON.stringify(milestones.map(m => m.event)) !== JSON.stringify(events)) throw Error('boot event names lost');
          if (milestones.some((m, i) => m.ms !== i * 10)) throw Error('boot event timestamps lost');
          if (JSON.stringify(rows).includes('PRIVATE_MARKER')) throw Error('boot log values leaked');
          for (let i = 0; i < phases.length; i++) {
            if (['stop', 'prewarm drain', 'exit'].includes(phases[i]) &&
                (phases[i - 2] !== 'wait for exit' || phases[i - 1] !== 'directory removal')) throw Error('teardown phases out of order');
          }
        }
        if (procs.some(p => p.exitCode === null)) throw Error('server leaked');
        if (dirs.some(d => fs.existsSync(d))) throw Error('directory leaked');
      } finally {
        for (const p of procs) p.kill();
        for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
        fs.rmSync(root, { recursive: true, force: true });
      }
    `], { stdout: 'pipe', stderr: 'pipe' });
    const stderr = await new Response(child.stderr).text();
    expect({ code: await child.exited, stderr }).toEqual({ code: 0, stderr: timing === 'broken' ? 'local clickhouse timing unavailable\n' : '' });
  });
}
