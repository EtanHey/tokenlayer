import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { createHandler } from '../../src/dashboard/server';
import { fakeHub } from '../fable/fixtures';
import { labelHash } from '../../src/lib/hash';

const ORIGIN = 'https://dash.test';
const email = (id: string) => `${id}@example.invalid`;
function fixture(identityKey?: string | null) {
  const hub = fakeHub();
  for (const c of hub.obs) c.email = email(c.id);
  const h = createHandler({logins:['owner'], origin:ORIGIN, secret:'fixture', identityKey, hub:hub as never,
    path:'/nonexistent-identity/state.json', ch:{queryJSON:async () => []},
    m4:async()=>({state:'missing',usage:null,fetched_at:null}), vendors:async()=>({error:'Vendor snapshot unavailable'}),
    handReading:async()=>null,agyQuota:async()=>null});
  const reveal = (body: unknown, headers: Record<string,string> = {}) => h(new Request(ORIGIN+'/api/identity', {
    method:'POST', headers:{'Tailscale-User-Login':'owner',Origin:ORIGIN,'Content-Type':'application/json',
      'X-CSRF-Token':createHmac('sha256','fixture').update('owner').digest('hex'),...headers}, body:JSON.stringify(body)}));
  const overview = async () => {
    const response = await h(new Request(ORIGIN+'/api/overview', {headers:{'Tailscale-User-Login':'owner'}}));
    return response.json();
  };
  return {h,hub,reveal,overview};
}
test('identity: invalid selection, missing auth and forged requests fail closed', async () => {
  const {h,hub,reveal}=fixture();
  const get=await h(new Request(ORIGIN+'/api/overview',{headers:{'Tailscale-User-Login':'owner'}}));
  const selection={provider:'claude',handle:(await get.json()).accounts[0].account_handle};
  expect((await h(new Request(ORIGIN+'/api/identity',{headers:{'Tailscale-User-Login':'owner'}}))).status).toBe(405);
  for (const headers of ([{'Tailscale-User-Login':'stranger'},{'Tailscale-User-Login':''},{Origin:'https://wrong.test'}, {'X-CSRF-Token':''}] as Record<string,string>[]))
    expect((await reveal(selection,headers)).status).toBe(403);
  expect((await reveal({...selection,observed_at:'old protocol'})).status).toBe(400);
  expect((await reveal({...selection,provider:'other'})).status).toBe(400);
  const r=await reveal(selection);
  expect(r.headers.get('Cache-Control')).toBe('no-store');
  expect(r.headers.has('ETag')).toBe(false);
  const unavailable=async(body=selection)=>expect(await (await reveal(body)).json()).toEqual({status:'unavailable'});
  await unavailable({...selection,handle:'a'.repeat(32)});
  await unavailable({...selection,provider:'antigravity'});
  hub.obs[0]!.disabled=true; await unavailable();
  hub.obs[0]!.disabled=false; hub.obs[0]!.email=undefined; await unavailable();
  hub.observations=async()=>{throw Error('fixture failure');}; await unavailable();
});

test('vendor reveal rechecks the selected handle across a suspended source read',async()=>{
  const handle='a'.repeat(32);
  let row={account_handle:handle,stale:true};
  let release!: (v:string)=>void;
  const h=createHandler({logins:['owner'],origin:ORIGIN,secret:'fixture',hub:fakeHub() as never,ch:{queryJSON:async()=>[]},
    path:'/nonexistent-identity/state.json', vendors:async()=>({vendors:{codex:row}}) as any,
    vendorIdentity:async()=>new Promise(resolve=>{release=resolve;})});
  const pending=h(new Request(ORIGIN+'/api/identity',{method:'POST',headers:{'Tailscale-User-Login':'owner',Origin:ORIGIN,
    'X-CSRF-Token':createHmac('sha256','fixture').update('owner').digest('hex')},body:JSON.stringify({provider:'codex',handle})}));
  while(!release) await Promise.resolve();
  row={...row,account_handle:'b'.repeat(32)}; release(email('generated'));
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
  for (const route of ['/','/api/overview','/api/limits','/api/tools','/api/usage']) {
    const r=await h(new Request(ORIGIN+route,{headers:{'Tailscale-User-Login':'owner'}}));
    expect(r.status).toBe(200);
    const text=await r.text();
    for(const c of hub.obs) expect(text.includes(c.email!)).toBe(false);
  }
});

test('masked Claude handles distinguish accounts and survive stale readings', async () => {
  const {h,hub,reveal}=fixture();
  const cards=async()=> (await (await h(new Request(ORIGIN+'/api/overview',{headers:{'Tailscale-User-Login':'owner'}}))).json()).accounts;
  const accounts=await cards();
  expect(accounts).toHaveLength(2);
  expect(accounts.every((a:any)=>/^[a-f0-9]{32}$/.test(a.account_handle))).toBe(true);
  expect(accounts[0].account_handle).not.toBe(accounts[1].account_handle);
  for(const account of accounts){
    const c=hub.obs.find(x=>labelHash(x.auth_index)===account.credential)!;
    c.quota!.observed_at=new Date(0).toISOString();
    const selection={provider:'claude',handle:account.account_handle};
    const result=await (await reveal(selection)).json();
    expect(result.status==='available' && result.email===c.email).toBe(true);
    c.email=email('replacement');
    expect((await (await reveal(selection)).json()).status).toBe('unavailable');
  }
});

test('a Claude quota cooldown preserves the signed-in handle and Reveal', async () => {
  const {h, hub, reveal} = fixture();
  const credential = hub.obs[0]!;
  const card = async () => {
    const response = await h(new Request(ORIGIN + '/api/overview', {
      headers: {'Tailscale-User-Login': 'owner', 'X-Tokenlayer-Refresh': '1'},
    }));
    return (await response.json()).accounts.find((a: {credential: string}) =>
      a.credential === labelHash(credential.auth_index));
  };
  const selection = {provider: 'claude', handle: (await card()).account_handle};
  expect(selection.handle).toMatch(/^[0-9a-f]{32}$/);
  credential.status = 'error';
  credential.unavailable = true;
  credential.status_message = 'quota exhausted';
  expect((await card()).account_handle).toBe(selection.handle);
  expect(await (await reveal(selection)).json()).toMatchObject({status: 'available', email: credential.email});
  credential.disabled = true;
  expect(await (await reveal(selection)).json()).toEqual({status: 'unavailable'});
  credential.disabled = false;
  credential.status_message = 'invalid credentials';
  expect((await card()).account_handle).toBeNull();
  expect(await (await reveal(selection)).json()).toEqual({status: 'unavailable'});
});

test('rotating the mask key invalidates old selections for the same signed-in account', async () => {
  const before = fixture('old fixture key');
  const after = fixture('new fixture key');
  const previous = (await before.overview()).accounts[0].account_handle;
  const current = (await after.overview()).accounts[0].account_handle;
  expect(current).toMatch(/^[a-f0-9]{32}$/);
  expect(current).not.toBe(previous);
  expect(await (await after.reveal({provider:'claude', handle:previous})).json()).toEqual({status:'unavailable'});
  expect(await (await after.reveal({provider:'claude', handle:current})).json()).toMatchObject({status:'available'});
});

test('a missing installation key keeps quota cards available and disables identity selection', async () => {
  const dashboard = fixture(null);
  const accounts = (await dashboard.overview()).accounts;
  expect(accounts).toHaveLength(2);
  for (const account of accounts) expect(account.account_handle).toBeNull();
  const old = (await fixture().overview()).accounts[0].account_handle;
  expect(await (await dashboard.reveal({provider:'claude', handle:old})).json()).toEqual({status:'unavailable'});
});

test('Reveal refuses a selection when two hub observations match the same handle', async () => {
  const dashboard = fixture();
  const handle = (await dashboard.overview()).accounts[0].account_handle;
  const selection = {provider:'claude', handle};
  expect(await (await dashboard.reveal(selection)).json()).toMatchObject({status:'available'});
  // Duplicate both rows so ordering on the card cannot affect the ambiguity.
  dashboard.hub.obs.push(...structuredClone(dashboard.hub.obs));
  expect(await (await dashboard.reveal(selection)).json()).toEqual({status:'unavailable'});
});

 test('Reveal keeps a model-cooled sign-in and refuses terminal auth even with another cooldown', async () => {
  const {hub,reveal,overview}=fixture();
  const c=hub.obs[0]!;
  const selection={provider:'claude',handle:(await overview()).accounts[0].account_handle};
  c.status='error'; c.unavailable=true; c.status_message='upstream 503';
  c.cooldowns=[{scope:'model',retry_at:new Date(Date.now()+3600000).toISOString()}];
  expect((await(await reveal(selection)).json()).status).toBe('available');
  c.status_message='401 unauthorized';
  expect((await(await reveal(selection)).json()).status).toBe('unavailable');
  c.status_message='upstream 503';
  c.cooldowns=[];
  expect((await(await reveal(selection)).json()).status).toBe('unavailable');
 });
