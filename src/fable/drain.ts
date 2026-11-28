import { drainOrder, inventory, plan, quotaWindow, same, isFable, type State, type Observation } from './core';
import type { ExecutorHub } from './io';

/** Require fresh allowance on every model before taking an alternative out of service. */
function covers(c: Observation, models: string[], now: number) {
  const week=quotaWindow(c.quota,'7d',now);
  if (!week || week.rejected || c.disabled || c.unavailable || c.status !== 'active' ||
      Date.parse(c.next_retry_after ?? '') > now ||
      c.cooldowns?.some(x=>Date.parse(x.retry_at ?? '')>now || (x.remaining_seconds ?? 0)>0)) return false;
  return models.every(m=> !isFable(m) || (()=>{
    const q=c.model_quotas?.[m];
    const oi=quotaWindow(q,'7d_oi',now);
    return !!oi && !oi.rejected;
  })());
}
/** Five minutes avoids repeated global cache churn during noisy quota changes. */
export const RELOAD_INTERVAL_MS = 5 * 60_000;
/** Retry deferred reloads across ticks/restarts; no credential status writes exist. */
export async function releaseBindings(s: State, hub: ExecutorHub, persist: (s:State)=>void, now=Date.now()) {
  const pending=s.reload;
  if(!pending || now < Math.max(pending.retryAt, (s.lastReloadAt ?? -Infinity)+RELOAD_INTERVAL_MS)) return;
  const obs=await hub.observations();
  if(!inventory(s,obs)) throw Error('credential inventory changed');
  if(!obs.some(c=>c.id!==pending.from && covers(c,s.baseline[pending.from].models,now))) return;
  if(!hub.reloadBindings) throw Error('reload API unavailable');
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
  let obs=await hub.observations();
  if(!inventory(s,obs)) throw Error('credential inventory changed');
  const activity=await hub.activity?.(obs);
  obs=obs.map(c=>({...c,recent_rejection_at:activity?.rejected[c.id]}));
  const p=plan(s,obs);
  if(p.applied!=='ON') throw Error('account not found');
  const top=drainOrder(s,obs)[0].id;
  const old=s.drainTop ?? [...obs].sort((a,b)=>(b.priority??0)-(a.priority??0))[0]?.id;
  s.applied='APPLYING'; persist(s);
  for(const c of obs) await hub.patch(c.id,{excluded_models:null,priority:p.desired[c.id].priority});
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
  s.drainTop=top; s.policy=p; s.applied=p.applied; s.reason=p.reason; persist(s);
}
