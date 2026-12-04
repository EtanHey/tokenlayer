import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { createHandler } from '../../src/dashboard/server';
import { fakeHub } from '../fable/fixtures';
import { labelHash } from '../../src/lib/hash';

const ORIGIN = 'https://dash.test';
const email = (id: string) => `${id}@example.invalid`;
function fixture() {
  const hub = fakeHub();
  for (const c of hub.obs) c.email = email(c.id);
  const h = createHandler({logins:['owner'], origin:ORIGIN, secret:'fixture', hub:hub as never,
    path:'/nonexistent-identity/state.json', ch:{queryJSON:async () => []},
    m4:async()=>({state:'missing',usage:null,fetched_at:null}), vendors:async()=>({error:'Vendor snapshot unavailable'}),
    handReading:async()=>null,agyQuota:async()=>null});
  const reveal = (body: unknown, headers: Record<string,string> = {}) => h(new Request(ORIGIN+'/api/identity', {
    method:'POST', headers:{'Tailscale-User-Login':'owner',Origin:ORIGIN,'Content-Type':'application/json',
      'X-CSRF-Token':createHmac('sha256','fixture').update('owner').digest('hex'),...headers}, body:JSON.stringify(body)}));
  return {h,hub,reveal};
}
test('identity: only a deliberate authorized reveal returns the selected Claude address; responses are private', async () => {
  const {h,hub,reveal} = fixture();
  const get = await h(new Request(ORIGIN+'/api/overview',{headers:{'Tailscale-User-Login':'owner'}}));
  const overview = await get.text();
  for (const c of hub.obs) expect(overview.includes(c.email!)).toBe(false);
  for (const c of hub.obs) {
    const r = await reveal({provider:'claude', credential:labelHash(c.auth_index), observed_at:c.quota!.observed_at});
    expect(r.status).toBe(200);
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect(r.headers.has('ETag')).toBe(false);
    const b = await r.json();
    expect(b).toEqual({status:'available',email:c.email});
  }
});
test('identity: Claude reveal accepts the live hub timestamp for the reading shown on the card', async () => {
  const { h, hub, reveal } = fixture();
  const observed = Date.now() - 30_000;
  const localTime = new Date(observed + 2 * 3_600_000).toISOString().slice(0, -1);
  for (const c of hub.obs) c.quota!.observed_at = localTime + '597+02:00';
  const overview = await h(new Request(ORIGIN + '/api/overview', {headers: {'Tailscale-User-Login': 'owner'}}));
  const { accounts } = await overview.json();
  expect(accounts).toHaveLength(hub.obs.length);
  for (const card of accounts) {
    expect(card.read_at).toBe(new Date(observed).toISOString());
    const account = hub.obs.find(c => labelHash(c.auth_index) === card.credential)!;
    const selection = {provider: 'claude', credential: card.credential, observed_at: card.read_at};
    expect(await (await reveal(selection)).json()).toEqual({status: 'available', email: account.email});
    account.quota!.observed_at = new Date(observed + 1).toISOString();
    expect(await (await reveal(selection)).json()).toEqual({status: 'unavailable'});
  }
});
test('identity: refuses GET, wrong login, CSRF, Origin and invalid selection before reading identity', async () => {
  const {h,hub,reveal} = fixture();
  const b = {provider:'claude',credential:labelHash('a'),observed_at:hub.obs[0]!.quota!.observed_at};
  expect((await h(new Request(ORIGIN+'/api/identity',{headers:{'Tailscale-User-Login':'owner'}}))).status).toBe(405);
  for (const headers of ([{'Tailscale-User-Login':'stranger'},{'Tailscale-User-Login':''},{Origin:'https://wrong.test'}, {'X-CSRF-Token':''}] as Record<string,string>[]))
    expect((await reveal(b,headers)).status).toBe(403);
  expect((await reveal({...b,provider:'guess'})).status).toBe(400);
});
test('identity: missing, stale, changed or unproven account is unavailable without private detail', async () => {
  const {hub,reveal} = fixture();
  const c = hub.obs[0]!, b = {provider:'claude',credential:labelHash(c.auth_index),observed_at:c.quota!.observed_at};
  const unavailable = async (body = b) => expect(await (await reveal(body)).json()).toEqual({status:'unavailable'});
  await unavailable({...b,credential:labelHash('unknown')});
  await unavailable({...b,observed_at:new Date(0).toISOString()});
  c.email = undefined; await unavailable();
  c.email = email('new'); c.quota!.observed_at = new Date(Date.now()-700_000).toISOString(); await unavailable({...b,observed_at:c.quota!.observed_at});
  expect(await (await reveal({provider:'antigravity'})).json()).toEqual({status:'unavailable'});
  hub.observations = async () => {throw Error(email('private-error'));}; await unavailable();
});

test('identity: vendor reveal is bound to the same fresh quota, rechecks after a suspended runtime read', async () => {
  const now = Date.now(), at = new Date(now).toISOString();
  const windows = [{id:'primary',kind:'session',pct:20,window:'5h',resets_at:new Date(now+3600_000).toISOString()}];
  const generation={mtime_ms:now,ctime_ms:now,ino:1};
  let row:any = {source_generation:generation,quota_source:"m4-t3-default",pct:20,observed_at:at,stale:false,windows};
  let release!: (email:string) => void, calls=0;
  const h = createHandler({logins:['owner'],origin:ORIGIN,secret:'fixture',hub:fakeHub() as never,
    path:'/nonexistent-identity/state.json',ch:{queryJSON:async()=>[]},
    vendors:async()=>({vendors:{codex:structuredClone(row)}}) as any,
    vendorIdentity:async(provider,expected)=> {calls++; expect(provider).toBe('codex'); expect(expected).toEqual({observed_at:at,windows,source_generation:generation});
      return new Promise<string>(resolve=>{release=resolve;});}});
  const reveal = (body:unknown, headers: Record<string,string>={})=>h(new Request(ORIGIN+'/api/identity',{method:'POST',
    headers:{'Tailscale-User-Login':'owner',Origin:ORIGIN,'X-CSRF-Token':createHmac('sha256','fixture').update('owner').digest('hex'),...headers},body:JSON.stringify(body)}));
  expect((await reveal({provider:'codex',observed_at:at},{'X-CSRF-Token':''})).status).toBe(403);
  expect(calls).toBe(0);
  expect(await (await reveal({provider:'codex',observed_at:new Date(0).toISOString()})).json()).toEqual({status:'unavailable'});
  expect(calls).toBe(0);
  const pending=reveal({provider:'codex',observed_at:at});
  while (!release) await Promise.resolve();
  // Deterministic latch: the quota source changes while identity is in flight.
  row={...row,observed_at:new Date(now+1000).toISOString()};
  release(email('generated-codex'));
  expect(await (await pending).json()).toEqual({status:'unavailable'});
});

test('identity: default Usage reads, fallback tools, shared snapshot and history contain no sign-in address', async () => {
  const {h,hub} = fixture();
  const {envelope} = await import('../../src/usage/vendor-transfer');
  const {vendorRows} = await import('../../src/dashboard/vendor-history');
  const raw = {codex:{pct:20,window:'5h',observed_at:new Date().toISOString(),stale:false,email:email('vendor'),auth:{email:email('vendor')}}};
  const transfer=envelope(raw);
  expect(JSON.stringify(transfer)).not.toContain('@');
  // History uses the allowlisted transfer, not a response from the reveal route.
  expect(JSON.stringify(vendorRows(transfer as any,Date.now()))).not.toContain('@');
  for (const route of ['/','/api/overview','/api/vendors','/api/tools','/api/usage']) {
    const r=await h(new Request(ORIGIN+route,{headers:{'Tailscale-User-Login':'owner'}}));
    const text=await r.text();
    for(const c of hub.obs) expect(text.includes(c.email!)).toBe(false);
  }
});
