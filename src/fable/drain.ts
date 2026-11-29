import { currentQuota, inventory, plan, quotaWindow, same, type State, type Observation } from './core';
import type { ExecutorHub } from './io';

/** A reload is deferred until another account has fresh weekly allowance. */
function covers(c: Observation, now: number) {
  const week=quotaWindow(c.quota,'7d',now);
  if (!week || week.rejected || c.disabled || c.unavailable || c.status !== 'active' ||
      Date.parse(c.next_retry_after ?? '') > now ||
      c.cooldowns?.some(x=>x.scope==='credential' && (Date.parse(x.retry_at ?? '')>now || (x.remaining_seconds ?? 0)>0))) return false;
  return true;
}
/** Five minutes avoids repeated global cache churn during noisy quota changes. */
export const RELOAD_INTERVAL_MS = 5 * 60_000;
/** Retry deferred reloads across ticks/restarts; no credential status writes exist. */
export async function releaseBindings(s: State, hub: ExecutorHub, persist: (s:State)=>void, now=Date.now()) {
  const pending=s.reload;
  if(!pending || now < Math.max(pending.retryAt, (s.lastReloadAttemptAt ?? -Infinity)+RELOAD_INTERVAL_MS)) return;
  const obs=(await hub.observations()).map(c=>currentQuota(s,c,now));
  if(!inventory(s,obs)) throw Error('credential inventory changed');
  if(!obs.some(c=>c.id!==pending.from && covers(c,now))) return;
  if(!hub.reloadBindings) throw Error('reload API unavailable');
  s.lastReloadAttemptAt=now; persist(s);
  try { await hub.reloadBindings(); }
  catch {
    pending.failures++;
    pending.retryAt=now+Math.min(30000,1000*2**Math.min(pending.failures-1,5));
    s.reason='routing reload retry pending'; persist(s); return;
  }
  s.lastReloadAt=now; delete s.reload; persist(s);
}
/** One writer: clear latent exclusions even when effective catalogs already look unrestricted. */
export async function executeDrain(s: State, hub: ExecutorHub, persist: (s:State)=>void) {
  if(s.mode!=='drain') return;
  try {
  let obs=await hub.observations();
  if(!inventory(s,obs)) throw Error('credential inventory changed');
  const p=plan(s,obs);
  if(p.applied!=='ON') throw Error('account not found');
  const top=Object.keys(p.desired).reduce((a,b)=>(p.desired[a].priority??0)>=(p.desired[b].priority??0)?a:b);
  const old=s.drainTop ?? [...obs].sort((a,b)=>(b.priority??0)-(a.priority??0))[0]?.id;
  s.applied='APPLYING'; persist(s);
  for(const c of [...obs].sort((a,b)=>(p.desired[b.id].priority??0)-(p.desired[a.id].priority??0))) {
    if((c.priority??null)!==p.desired[c.id].priority || c.excluded_models?.length)
      await hub.patch(c.id,{excluded_models:null,priority:p.desired[c.id].priority});
  }
  obs=await hub.observations();
  if(!inventory(s,obs)) throw Error('credential inventory changed');
  for(const c of obs) {
    if((c.priority??null)!==p.desired[c.id].priority || c.excluded_models?.length ||
       !same(await hub.catalog(c.id),s.baseline[c.id].models)) throw Error('write unconfirmed; catalog or priority mismatch');
  }
  if(old && old!==top) {
    s.reload={from:old,to:top,retryAt:0,failures:0};
    persist(s);
  }
  if(s.reload?.from===top) {delete s.reload;persist(s);}
  await releaseBindings(s,hub,persist);
  s.drainTop=top; s.policy=p; s.applied=p.applied; s.reason=s.reload ? "drain active; affinity refresh pending" : p.reason; persist(s);
  } catch(error) {
    s.applied='DEGRADED';
    s.reason=error instanceof Error ? error.message : 'drain failed';
    persist(s); throw error;
  }
}
