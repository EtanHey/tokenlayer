import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vendorCollector } from '../../src/dashboard/vendor-history';
import { queueVendorTransfer, readVendorInbox } from '../../src/usage/vendor-queue';
import { envelope, sendVendorBatch } from '../../src/usage/vendor-transfer';

function reading(at: number, sent = at) {
  return JSON.stringify(envelope({codex:{pct:12,window:'7d',observed_at:new Date(at).toISOString(),stale:false}}, sent));
}

test('unreadable batches stay and are counted once per pass without blocking two readable batches', async () => {
  const root = await mkdtemp(join(tmpdir(),'vendor-inbox-'));
  try {
    const dir = join(root,'vendor-inbox'), now = Date.now();
    await mkdir(dir);
    for (const name of ['batch-000001','batch-000002']) await mkdir(join(dir,name));
    for (const i of [3,4,5]) await Bun.write(join(dir,`batch-00000${i}`),reading(now-i*60000));
    const logs:string[] = [], rows:unknown[] = [];
    const collect = vendorCollector({queryJSON:async () => [], insert:async (_,batch) => { rows.push(...batch); }},
      async () => ({error:'unavailable'}), () => now, async () => null,
      {inbox:() => readVendorInbox(root, message => logs.push(message))});
    await collect();
    expect(rows).toHaveLength(2);
    await collect();
    expect(rows).toHaveLength(3);
    expect(logs).toEqual(Array(2).fill('Unreadable vendor inbox files: 2'));
    expect((await readdir(dir)).sort()).toEqual(['batch-000001','batch-000002']);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test('transfers minutes ahead wait while a two-hour outlier lets older readings through', async () => {
  const root = await mkdtemp(join(tmpdir(),'vendor-skew-'));
  try {
    const dir = join(root,'vendor-inbox'), start = Date.now(), rows:{observed_at:string}[] = [];
    await mkdir(dir);
    await Bun.write(join(dir,'batch-000001'),reading(start-60000,start+90000));
    await Bun.write(join(dir,'batch-000002'),reading(start-120000,start+30000));
    const old = start - 30*86400000 + 60000;
    await Bun.write(join(dir,'batch-000003'),[reading(start-180000,start+2*3_600_000),reading(old)].join('\n'));
    let now = start;
    const collect = vendorCollector({queryJSON:async () => [], insert:async (_,batch) => { rows.push(...batch as typeof rows); }},
      async () => ({error:'unavailable'}), () => now, async () => null,
      {inbox:() => readVendorInbox(root, undefined, now)});
    await collect();
    expect((await readdir(dir)).sort()).toEqual(['batch-000001','batch-000002']);
    expect(rows).toHaveLength(1);
    now += 60000;
    await collect();
    expect(await readdir(dir)).toEqual(['batch-000001']);
    now += 60000;
    await collect();
    expect(await readdir(dir)).toEqual([]);
    expect(rows.map(row => Date.parse(row.observed_at.replace(' ','T')+'Z')))
      .toEqual([old,start-120000,start-60000]);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test('replays the M4 queue into durable M1 storage after downtime and waits for a confirmed insert', async () => {
  const temp = await mkdtemp(join(tmpdir(),'vendor-queue-'));
  const m1 = join(temp,'m1'), m4 = join(temp,'m4');
  const now = Date.now(), reset = new Date(now+3_600_000).toISOString();
  const vendor = (at: number) => ({codex:{pct:12,window:'7d',observed_at:new Date(at).toISOString(),
    resets_at:reset,stale:false}});
  const offline = async () => {throw Error('offline');};
  try {
    await mkdir(m1);
    for (const at of [now-120_000, now-60_000]) {
      await expect(queueVendorTransfer(m4,envelope(vendor(at),at),at,offline)).rejects.toThrow('offline');
    }
    await queueVendorTransfer(m4,envelope(vendor(now),now),now,bytes => sendVendorBatch(bytes, async (argv, input) => {
      // Exercise the production receiver in a fixture directory with no SSH or installed files.
      const script = argv.at(-1)!.replace('"$HOME/.config/tokenlayer"', JSON.stringify(m1));
      const p = Bun.spawn(['/bin/sh','-c',script], {stdin:new Blob([input]), stderr:'pipe', timeout:20_000});
      const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
      expect(code).toBe(0);
      expect(err).toBe('');
    }));
    expect(await readdir(join(m4,'vendor-outbox'))).toEqual([]);
    expect((await Bun.file(join(m1,'vendors-m4.json')).json()).observed_at).toBe(new Date(now).toISOString());

    const rows: {vendor: string; observed_at: string; source: string}[] = [];
    let fail = true;
    const ch = {
      queryJSON:async <T>() => rows as T[],
      insert:async (_table: string, batch: readonly unknown[]) => {
        if (fail) throw Error('insert unavailable');
        rows.push(...batch as typeof rows);
      },
    };
    const collect = vendorCollector(ch,async () => ({error:'unavailable'}),() => now,
      async () => null,{inbox:() => readVendorInbox(m1)});
    await expect(collect()).rejects.toThrow('insert unavailable');
    expect((await readVendorInbox(m1)).snapshots).toHaveLength(3);
    fail = false;
    await collect();
    expect(await readdir(join(m1,'vendor-inbox'))).toEqual([]);
    expect(rows.map(r => [r.vendor,r.source])).toEqual(Array.from({length:3},() => ['codex','m4']));
    const times = rows.map(r => Date.parse(r.observed_at.replace(' ','T') + 'Z')).sort();
    expect(times).toEqual([now-120_000,now-60_000,now]);
  } finally {
    await rm(temp,{recursive:true,force:true});
  }
}, 30_000);

test('an empty latest report drains saved observations without being queued itself', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vendor-queue-empty-'));
  const now = Date.now();
  const offline = async () => { throw Error('offline'); };
  try {
    await expect(queueVendorTransfer(dir, envelope({}, now), now, offline)).rejects.toThrow('offline');
    expect(await readdir(dir)).toEqual([]);
    const reading = {codex:{pct:0, window:'7d', observed_at:new Date(now).toISOString(), stale:false}};
    await expect(queueVendorTransfer(dir, envelope(reading, now), now, offline)).rejects.toThrow('offline');
    await expect(queueVendorTransfer(dir, envelope({}, now + 60_000), now + 60_000, offline)).rejects.toThrow('offline');
    expect(await readdir(join(dir, 'vendor-outbox'))).toHaveLength(1);

    await queueVendorTransfer(dir, envelope({}, now + 120_000), now + 120_000, async bytes => {
      const rows = bytes.trimEnd().split('\n').map(line => JSON.parse(line));
      expect(rows.map(row => row.vendors.codex.pct)).toEqual([null, 0]);
    });
    expect(await readdir(join(dir, 'vendor-outbox'))).toEqual([]);
  } finally {
    await rm(dir, {recursive:true, force:true});
  }
});
