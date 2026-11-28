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
/** Durable two-step release. Enable is mandatory even after an ambiguous disable. */
export async function releaseBindings(s: State, hub: ExecutorHub, id: string, persist: (s:State)=>void,
  sleep: (ms:number)=>Promise<void> = ms=>Bun.sleep(ms)) {
  if (!hub.setDisabled) throw Error('release API unavailable');
  let failures=0;
  while (true) {
    const phase=s.release?.phase ?? 'disable';
    if (phase==='disable') {
      const obs=await hub.observations();
      if (!inventory(s,obs)) throw Error('credential inventory changed');
      if (!obs.some(c=>c.id!==id && covers(c,s.baseline[id].models,Date.now()))) {
        // An earlier failed disable could have committed. Always restore before deferring.
        if (!s.release) return;
        s.release={id,phase:'enable'}; persist(s); continue;
      }
    }
    s.release={id,phase}; persist(s);
    try { await hub.setDisabled(id,phase==='disable'); }
    catch {
      s.applied='UNKNOWN'; s.reason='release PATCH retry pending'; persist(s);
      await sleep(Math.min(30000,1000*2**Math.min(failures++,5)));
      continue;
    }
    failures=0;
    if (phase==='disable') { s.release={id,phase:'enable'}; persist(s); }
    else { delete s.release; persist(s); return; }
  }
}
/** One writer: clear latent exclusions even when effective catalogs already look unrestricted. */
export async function executeDrain(s: State, hub: ExecutorHub, persist: (s:State)=>void) {
  if(s.release) await releaseBindings(s,hub,s.release.id,persist);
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
  if(old && old!==top && (!activity || activity.bound.includes(old))) await releaseBindings(s,hub,old,persist);
  s.drainTop=top; s.policy=p; s.applied=p.applied; s.reason=p.reason; persist(s);
}
