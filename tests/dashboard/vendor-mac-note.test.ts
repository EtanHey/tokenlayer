import { expect, test } from 'bun:test';
import { vendorCollector } from '../../src/dashboard/vendor-history';
import { readVendorSnapshot } from '../../src/dashboard/vendors';
import { envelope } from '../../src/usage/vendor-transfer';
import { matchedCodexRefresh } from './fixtures/vendor-mac-refresh';

const minute = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const now = Math.floor(Date.now() / 3_600_000) * 3_600_000; // relative: fixed dates need an audited exemption
const reset = iso(now + 3 * 24 * 60 * minute);
const remoteHandle = 'a'.repeat(32), localHandle = 'b'.repeat(32);

/** The card a person sees for Codex, given how old the M4's transfer is and whether the accounts matched. */
async function card(m4AgeMinutes: number | null, same: boolean | null) {
  const remote = () => m4AgeMinutes === null ? Promise.resolve({error:'Vendor snapshot unavailable'} as const)
    : readVendorSnapshot(async () => ({
      text:JSON.stringify(envelope({codex:{pct:12, window:'7d', observed_at:iso(now - m4AgeMinutes * minute),
        resets_at:reset, stale:false, account_handle:remoteHandle}}, now - m4AgeMinutes * minute)),
      mtimeMs:now - m4AgeMinutes * minute,
    }), now);
  const local = async () => ({codex:{pct:30, window:'7d', observed_at:iso(now), resets_at:reset, stale:false,
    account_handle:localHandle, source:'t3-cache:codex', windows:[]}});
  const ch = {queryJSON:async <T>() => [] as T[], insert:async () => {}};
  let shown: Record<string, unknown> | undefined;
  await vendorCollector(ch, remote, () => now, async () => null, {
    local, match:async () => same,
    publish:snapshot => {if (!('error' in snapshot)) shown = snapshot.vendors.codex as Record<string, unknown>;},
  })();
  return {pct:shown?.pct, read_on:shown?.read_on ?? null, mac_note:shown?.mac_note ?? null};
}

test('a fresh M4 reading is the usual source: no Mac label', async () => {
  expect(await card(1, false)).toEqual({pct:12, read_on:null, mac_note:null});
  expect(await card(1, null)).toEqual({pct:12, read_on:null, mac_note:null});
});

test('a stale M4 reading of the same account falls back to the M1 and says so', async () => {
  expect(await card(30, true)).toEqual({pct:30, read_on:'m1',
    mac_note:'Read on the M1 while the M4 is not reporting.'});
});

test('matched Codex refreshes only label the M1 while the M4 is stale', async () => {
  const { ticks, sample } = matchedCodexRefresh(now);
  const readings = [];
  for (const tick of ticks) {
    const { vendors: { codex } } = await sample(tick);
    readings.push({
      tick: tick.name, pct: codex.pct,
      source: 'read_on' in codex ? codex.read_on : null,
      note: 'mac_note' in codex ? codex.mac_note : null,
    });
  }
  expect(readings).toEqual([
    { tick: 'fresh M4 newer', pct: 20, source: null, note: null },
    { tick: 'fresh M1 newer', pct: 21, source: null, note: null },
    { tick: 'fresh M4 newer again', pct: 22, source: null, note: null },
    { tick: 'fresh M1 newer again', pct: 23, source: null, note: null },
    { tick: 'M4 stale', pct: 24, source: 'm1', note: 'Read on the M1 while the M4 is not reporting.' },
    { tick: 'M4 recovered', pct: 26, source: null, note: null },
  ]);
});

test('an unmatched or unconfirmed account never borrows the card name silently', async () => {
  const note = "Read on the M1. Its account is not matched to the M4's, so the chart shows the M1's own readings.";
  expect(await card(30, false)).toEqual({pct:30, read_on:'m1', mac_note:note});
  expect(await card(30, null)).toEqual({pct:30, read_on:'m1', mac_note:note});
  expect(await card(null, null)).toEqual({pct:30, read_on:'m1', mac_note:note});
});
