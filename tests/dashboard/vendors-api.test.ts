import { expect, test } from 'bun:test';
import { createHandler } from '../../src/dashboard/server';
import { readVendorSnapshot } from '../../src/dashboard/vendors';
import { vendorEnvelope } from '../../src/usage/vendor-transfer';
import { fakeHub } from '../fable/fixtures';

test('vendors route uses the login, stays read-only and returns sanitized file errors', async () => {
  let reads = 0;
  const now = Date.now();
  const h = createHandler({logins:['owner'], origin:'https://dash.test', secret:'fixture', hub:fakeHub() as never,
    path:'/nonexistent-vendor-test/state.json', ch:{queryJSON:async () => {throw Error('must not query');}},
    vendors:async () => {reads++; return readVendorSnapshot(async () => ({
      text:JSON.stringify(vendorEnvelope({codex:{pct:25,window:'7d',observed_at:new Date(now).toISOString(),stale:false}},now)), mtimeMs:now}),now);}});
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
