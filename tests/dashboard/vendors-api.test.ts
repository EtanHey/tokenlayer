import { expect, test } from 'bun:test';
import { createHandler } from '../../src/dashboard/server';
import { readVendorSnapshot } from '../../src/dashboard/vendors';
import { envelope } from '../../src/usage/vendor-transfer';
import { fakeHub } from '../fable/fixtures';

test('vendors route uses the login, stays read-only and returns sanitized file errors', async () => {
  let reads = 0;
  const now = Date.now();
  const h = createHandler({logins:['owner'], origin:'https://dash.test', secret:'fixture', hub:fakeHub() as never,
    path:'/nonexistent-vendor-test/state.json', ch:{queryJSON:async () => {throw Error('must not query');}},
    vendors:async () => {reads++; return readVendorSnapshot(async () => ({
      text:JSON.stringify(envelope({codex:{pct:25,window:'7d',observed_at:new Date(now).toISOString(),stale:false}},now)), mtimeMs:now}),now);}});
  const get = (login?:string, method='GET') => h(new Request('https://dash.test/api/vendors',
    {method, headers:login ? {'Tailscale-User-Login':login} : {}}));
  expect((await get()).status).toBe(403);
  expect((await get('stranger')).status).toBe(403);
  expect(reads).toBe(0);
  const response = await get('owner');
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect((await response.json()).vendors.codex).toMatchObject({pct:25,stale:false});
  expect((await get('owner','POST')).status).toBe(403);
  // Even a valid CSRF token cannot turn this endpoint into a write operation.
  const {createHmac} = await import('node:crypto');
  const post = await h(new Request('https://dash.test/api/vendors',{method:'POST',headers:{
    'Tailscale-User-Login':'owner', Origin:'https://dash.test', 'X-CSRF-Token':createHmac('sha256','fixture').update('owner').digest('hex')}}));
  expect(post.status).toBe(404);
  expect(reads).toBe(1);
});

// Dashboard v3 A: the M1's agy reading reaches the page with the vendors, even when the M4 snapshot is missing.
test('vendors route carries the validated agy reading beside the snapshot and without it', async () => {
  const now = Date.now(), at = new Date(now - 120_000).toISOString();
  const agy_quota = {read_at:at, attempted_at:at, last_error:null, pools:[{id:'gemini' as const, label:'Gemini models', models:['Gemini 4 Neon'],
    weekly:{left_pct:72.62, refreshes_at:new Date(now + 3600_000).toISOString()}, five_hour:{left_pct:96.1, refreshes_at:null}}]};
  const handler = (vendors: () => Promise<any>) => createHandler({logins:['owner'], origin:'https://dash.test', secret:'fixture', hub:fakeHub() as never,
    path:'/nonexistent-vendor-test/state.json', ch:{queryJSON:async () => {throw Error('must not query');}},
    vendors, handReading:async () => null, agyQuota:async () => agy_quota});
  const get = async (h: ReturnType<typeof createHandler>) => (await h(new Request('https://dash.test/api/vendors',
    {headers:{'Tailscale-User-Login':'owner'}}))).json();
  const ok = await get(handler(async () => readVendorSnapshot(async () => ({
    text:JSON.stringify(envelope({codex:{pct:25,window:'7d',observed_at:new Date(now).toISOString(),stale:false}},now)), mtimeMs:now}),now)));
  expect(ok.agy_quota).toEqual(agy_quota);
  expect(ok.vendors.codex).toMatchObject({pct:25});
  expect(await get(handler(async () => ({error:'Vendor snapshot unavailable'})))).toEqual({error:'Vendor snapshot unavailable', agy_quota});
});
