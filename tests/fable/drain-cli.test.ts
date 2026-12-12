import { spawnFableCli } from "../support/fable-cli";
import {test,expect} from 'bun:test';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {fakeHub,state,models} from './fixtures';

test('legacy drain CLI prefers the earlier reset despite a Fable cooldown and toggles only fixture TTL before ON',async()=>{
 mkdirSync(join(import.meta.dir,'../../.local'),{recursive:true});
 const dir=mkdtempSync(join(import.meta.dir,'../../.local/drain-cli-'));
 const hub=fakeHub(),s=state();s.mode='off';s.requested.mode='off';
 const now=Date.now();
 for(const [i,c] of hub.obs.entries()) c.quota!.signals!['Anthropic-Ratelimit-Unified-7d-Reset']=String(Math.floor(now/1000)+(i?1000:2000));
 hub.obs[1].model_quotas![models[0]].signals!['Anthropic-Ratelimit-Unified-7d_oi-Status']='rejected';
 hub.obs[1].cooldowns=[{scope:'model',model_key:models[0],remaining_seconds:60}];
 const config=join(dir,'hub.conf'),path=join(dir,'state.json');
 const before='routing:\n  session-affinity-ttl: "1h"\n  strategy: fill-first\n';
 writeFileSync(config,before);writeFileSync(path,JSON.stringify(s));
 const writes:string[]=[];
 const server=Bun.serve({port:0,async fetch(req){
  const url=new URL(req.url);
  if(url.pathname==='/')return new Response('');
  if(url.pathname.endsWith('/credentials/models'))return Response.json({models:(await hub.catalog(url.searchParams.get('name')!)).map(id=>({id}))});
  if(req.method==='PATCH') {
   writes.push(url.pathname);expect(url.pathname).toEndWith('/credentials/fields');
   const fields=await req.json();await hub.patch(fields.name,fields);return Response.json({status:'ok'});
  }
  return Response.json({files:hub.obs.map(c=>({...c,provider:'claude',account_type:'oauth'}))});
 }});
 try {
  const p=spawnFableCli(['drain','--account','b'],dir,server.url.origin,path);
  const [code,out,err]=await Promise.all([p.exited,new Response(p.stdout).text(),new Response(p.stderr).text()]);
  expect(err).toBe('');expect(code).toBe(0);expect(JSON.parse(out).applied).toBe('ON');
  expect(hub.obs[1].priority).toBe(100);expect(hub.obs[0].priority).toBe(50);
  expect(hub.rules).toEqual({a:models.slice(1),b:[models[0]]});expect(writes).toHaveLength(2);
  expect(readFileSync(config,'utf8')).toBe(before.replace('"1h"','"3599s"'));
  expect(readdirSync(dir).some(n=>n.startsWith('hub.conf.backup-'))).toBe(true);
  const after=JSON.parse(readFileSync(path,'utf8'));expect(after.requested.mode).toBe('partition');expect(after.reload).toBeUndefined();expect(after.lastReloadAttemptAt).toBeGreaterThan(0);
  const events = readFileSync(join(dir, 'events'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(events.map(({ stage, status }) => [stage, status])).toEqual([
   ['partition', 'intent'], ['partition', 'readback'],
  ]);
  expect(events[0].op).toBe(events[1].op);
 } finally {server.stop(true);rmSync(dir,{recursive:true,force:true})}
});
