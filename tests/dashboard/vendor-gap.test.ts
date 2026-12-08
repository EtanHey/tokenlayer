import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vendorCollector } from '../../src/dashboard/vendor-history';
import { readVendorSnapshot } from '../../src/dashboard/vendors';
import { envelope } from '../../src/usage/vendor-transfer';
import { readVendors } from '../../src/usage/vendors';
import recorded from '../fixtures/vendor-gap/recorded-codex.json';
import cache from '../fixtures/vendor-gap/m1-codex.json';

const minute = 60_000;
const ceilingMinutes = 12;
const iso = (ms: number) => new Date(ms).toISOString();

test('no Codex weekly reading gap over 12 minutes while the M1 cache is refreshing', async () => {
  // The stored readings retain their exact times relative to the first row. Only the
  // M1 refresh schedule is simulated; there are no historical M1 cache generations.
  const base = Date.now() - recorded.at(-1)!.offsetMs;
  const fixture = join(import.meta.dir, '../fixtures/vendor-gap/m1-codex.json');
  const dir = await mkdtemp(join(tmpdir(), 'vendor-gap-'));
  let now = base;
  let last = recorded[0]!;
  const stored: {vendor:string; observed_at:string; window:string; source?:string}[] = [];
  const ch = {
    queryJSON: async <T>() => stored as T[],
    insert: async (_table: string, rows: readonly unknown[]) => {stored.push(...rows as typeof stored);},
  };
  const transferred = () => readVendorSnapshot(async () => ({
    text: JSON.stringify(envelope({codex: {pct:last.pct, window:'7d',
      observed_at:iso(base + last.offsetMs), resets_at:iso(base + last.resetOffsetMs), stale:false}}, base + last.offsetMs)),
    mtimeMs:base + last.offsetMs,
  }), now);
  const collect = vendorCollector(ch, transferred, () => now, async () => null,
    {local:() => readVendors(dir, now)});
  try {
    await collect();
    for (const row of recorded.slice(1)) {
      for (now = base + last.offsetMs + minute; now < base + row.offsetMs; now += minute) {
        const local = await Bun.file(fixture).json() as typeof cache;
        await writeFile(join(dir, 'codex.json'), JSON.stringify({...local, usageLimits: {
          checkedAt:iso(now), windows:local.usageLimits.windows.map(w => ({...w, resetsAt:iso(base + last.resetOffsetMs)})),
        }}));
        await collect();
      }
      last = row;
      now = base + row.offsetMs;
      await collect();
    }
    const timestamps = stored.filter(r => r.vendor === 'codex' && r.window === '7d')
      .map(r => Date.parse(r.observed_at.replace(' ', 'T') + 'Z')).sort((a,b) => a-b);
    const maxMinutes = Math.max(...timestamps.slice(1).map((t,i) => (t-timestamps[i]!) / minute));
    console.log(`Codex weekly maximum gap: ${maxMinutes.toFixed(3)} min (ceiling ${ceilingMinutes} min)`);
    expect(maxMinutes).toBeLessThanOrEqual(ceilingMinutes);
    expect(stored.some(r => r.vendor === 'codex' && r.source === 'm1')).toBe(true);
    expect(stored.some(r => r.vendor === 'codex' && r.source === 'm4')).toBe(true);
  } finally {
    await rm(dir, {recursive:true, force:true});
  }
});

test('both handles require a confirmed account match even when weekly reset times agree', async () => {
  const now = Date.now(), reset = iso(now + 7 * 24 * 60 * minute);
  const remoteHandle = 'a'.repeat(32), localHandle = 'b'.repeat(32);
  const remote = () => readVendorSnapshot(async () => ({
    text:JSON.stringify(envelope({codex:{pct:12, window:'7d', observed_at:iso(now-minute),
      resets_at:reset, stale:false, account_handle:remoteHandle}}, now)), mtimeMs:now,
  }), now);
  const local = async () => ({codex:{pct:30, window:'7d', observed_at:iso(now), resets_at:reset, stale:false,
    account_handle:localHandle, source:'t3-cache:codex', windows:[]}});
  for (const same of [false, null, true]) {
    const stored: unknown[] = [];
    const ch = {queryJSON:async <T>() => [] as T[], insert:async (_:string, rows:readonly unknown[]) => {stored.push(...rows);}};
    let visible: number | null | undefined;
    await vendorCollector(ch, remote, () => now, async () => null, {
      local, match:async (vendor, m1, m4) => {
        expect([vendor,m1,m4]).toEqual(['codex',localHandle,remoteHandle]);
        return same;
      },
      publish:snapshot => {if (!('error' in snapshot)) visible = snapshot.vendors.codex.pct;},
    })();
    expect(stored).toMatchObject([
      {vendor:'codex', source:'m4', pct:12},
      {vendor:same ? 'codex' : 'codex-m1', source:'m1', pct:30},
    ]);
    expect(visible).toBe(same ? 30 : 12);
  }
});
