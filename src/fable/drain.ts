import { allowed, currentQuota, drainRank, inventory, plan, quotaWindow, same, usesResetOrder, type State, type Observation, type Plan } from './core';
import type { ExecutorHub } from './io';
import { reloadHolds } from './reload';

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
function planTop({desired}: Plan) {
  return Object.keys(desired).reduce((a,b)=>(desired[a].priority??0)>=(desired[b].priority??0)?a:b);
}
/** The reason of a routing that is ON: the plan's own, or the reload it still owes and what holds that back. */
export const onReason = (s: State, p: Plan) => !s.reload ? p.reason :
  `${s.mode} active; affinity refresh pending${s.reload.heldBack ? ` (${s.reload.heldBack})` : ''}`;
/** Retry deferred reloads across ticks/restarts; no credential status writes exist. */
export async function releaseBindings(s: State, hub: ExecutorHub, persist: (s:State)=>void, now=Date.now(), confirmed?: Plan) {
  const pending=s.reload;
  if(!pending || now < Math.max(pending.retryAt, (s.lastReloadAttemptAt ?? -Infinity)+RELOAD_INTERVAL_MS)) return;
  const obs=(await hub.observations()).map(c=>currentQuota(s,c,now));
  if(!inventory(s,obs)) throw Error('credential inventory changed');
  if(s.mode==='partition') {
    const policy=confirmed ?? plan(s,obs,now);
    if(policy.applied!=='ON') return;
    // Sessions may have bound to an interim top. A still-excluded model,
    // however, needs coverage on the other account even if its source leads.
    const top=planTop(policy);
    if(!policy.desired[top].excluded_models?.length) {
      pending.from=obs.find(c=>c.id!==top)!.id;
      pending.to=top;
    }
  }
  if(!obs.some(c=>c.id!==pending.from && covers(c,now))) {
    // From here on the reload waits for another account's room, not for the upgrade.
    if(pending.heldBack) {delete pending.heldBack;persist(s);}
    return;
  }
  if(!hub.reloadBindings) throw Error('reload API unavailable');
  s.lastReloadAttemptAt=now; persist(s);
  try { await hub.reloadBindings(); }
  catch(error) {
    // Only the guard's fixed texts: any other error may carry a path.
    const why=error instanceof Error ? error.message : '';
    if(reloadHolds.includes(why)) pending.heldBack=why; else delete pending.heldBack;
    pending.failures++;
    pending.retryAt=now+Math.min(30000,1000*2**Math.min(pending.failures-1,5));
    s.reason='routing reload retry pending'; persist(s); return;
  }
  s.lastReloadAt=now; delete s.reload; persist(s);
}
/** Only a valid empty array can be evidence of a previous full exclusion. */
export class EmptyCatalog extends Error {}

/** One writer: clear latent exclusions even when effective catalogs already look unrestricted. */
export async function executeDrain(s: State, hub: ExecutorHub, persist: (s:State)=>void) {
  if(s.mode!=='drain' && s.mode!=='partition') return;
  try {
  let obs=await hub.observations();
  if(!inventory(s,obs)) throw Error('credential inventory changed');
  const now=Date.now();
  const p=plan(s,obs,now);
  if(p.applied!=='ON') throw Error(p.reason);
  const top=planTop(p);
  const old=s.drainTop ?? [...obs].sort((a,b)=>(b.priority??0)-(a.priority??0))[0]?.id;
  // A returned list, even [], follows normal reconciliation. Only Hub's explicit error permits repair.
  const rejectedCatalog: string[] = [];
  const catalogs: Record<string,string[]> = Object.fromEntries(await Promise.all(obs.map(async c =>
    [c.id, await hub.catalog(c.id).catch(error => {
      if (error instanceof EmptyCatalog) return rejectedCatalog;
      throw error;
    })])));
  const empty = obs.find(c => catalogs[c.id] === rejectedCatalog);
  if (empty) {
    const id = empty.id, peer = obs.find(c => c !== empty)!.id;
    const saved = s.policy?.desired;
    const owns = (c: Observation) => c.excluded_models === undefined ||
      same(c.excluded_models ?? [], s.baseline[id].models);
    if (s.mode !== 'partition' || !saved || !same(Object.keys(saved), [id, peer]) ||
        !same(saved[id]?.excluded_models ?? [], s.baseline[id].models) ||
        saved[peer]?.excluded_models !== null || !same(catalogs[peer], s.baseline[peer].models) || !owns(empty))
      throw Error('catalog unreadable or empty');
    const current = await hub.observations();
    if (!inventory(s,current) || !owns(current.find(c => c.id === id)!)) throw Error('credential inventory changed');
    await hub.patch(id, {excluded_models:null});
    if (!same(await hub.catalog(id), s.baseline[id].models)) throw Error('catalog restore unconfirmed');
    saved[id].excluded_models = null;
    s.applied = 'DEGRADED';
    s.reason = 'catalog restored; routing pending next pass';
    persist(s);
    return;
  }
  // Journal every shrink BEFORE its write. A crash or failed readback must not lose
  // the release obligation; repeated ticks preserve a pending, rate-limited release.
  let shrink: {id:string, peer:string, removed:string[]} | undefined;
  for (const c of obs) {
    const expected = allowed(s.baseline[c.id].models, p.desired[c.id]);
    if (s.mode==='partition' && catalogs[c.id].some(m => !s.baseline[c.id].models.includes(m))) throw Error('catalog changed');
    const removed = catalogs[c.id].filter(m => !expected.includes(m));
    if (removed.length) {
      const peer = obs.find(x=>x.id!==c.id)!.id;
      if (s.mode==='partition') shrink = {id:c.id,peer,removed};
      s.reload = {retryAt:0,failures:0,...s.reload,from:c.id,to:peer};
      persist(s);
    }
  }
  // Reset order can move bindings either way. The legacy split releases on A recovery
  // only, so a cap cannot consume the five-minute gate before recovery.
  if(s.mode==='partition' && old && old!==top && !s.reload) {
    const ranks=obs.map(c=>drainRank(s,c,now));
    if(usesResetOrder(s,ranks) || ranks.some((r,i)=>r.fable && obs[i].id===top)) {
      s.reload={from:old,to:top,retryAt:0,failures:0}; persist(s);
    }
  }
  s.applied='APPLYING'; persist(s);
  // Partition restricts at most one of two accounts. Restore its peer first.
  const order = [...obs].sort((a,b)=>(p.desired[b.id].priority??0)-(p.desired[a.id].priority??0));
  if (shrink && order[0].id===shrink.id) order.reverse();
  for(const c of order) {
    if (shrink && c.id===shrink.id) {
      const registered = await hub.catalog(shrink.peer);
      if (!inventory(s,await hub.observations())) throw Error('credential inventory changed');
      if (!shrink.removed.every(m=>registered.includes(m))) throw Error('partition alternate catalog unconfirmed');
    }
    const expected = allowed(s.baseline[c.id].models, p.desired[c.id]);
    if((c.priority??null)!==p.desired[c.id].priority || !same(catalogs[c.id],expected) ||
       (s.mode==='drain' && c.excluded_models?.length))
      await hub.patch(c.id,p.desired[c.id]);
  }
  obs=await hub.observations();
  if(!inventory(s,obs)) throw Error('credential inventory changed');
  for(const c of obs) {
    if((c.priority??null)!==p.desired[c.id].priority ||
       !same(await hub.catalog(c.id),allowed(s.baseline[c.id].models,p.desired[c.id]))) throw Error('write unconfirmed; catalog or priority mismatch');
  }
  if(s.mode==='drain' && old && old!==top) {
    s.reload={...s.reload,from:old,to:top,retryAt:0,failures:0};
    persist(s);
  }
  if(s.mode==='drain' && s.reload?.from===top) {delete s.reload;persist(s);}
  await releaseBindings(s,hub,persist,Date.now(),p);
  s.drainTop=top; s.policy=p; s.applied=p.applied; s.reason=onReason(s,p); persist(s);
  } catch(error) {
    s.applied='DEGRADED';
    s.reason=error instanceof Error ? error.message : 'drain failed';
    persist(s); throw error;
  }
}
