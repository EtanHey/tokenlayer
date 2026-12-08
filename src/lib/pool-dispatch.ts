export type DispatchAccount = {id:string; used:number; reset:number | null; enabled:boolean; cool:number | null};
/** Confirmed fill-first in selector rank order. Inputs use hashes, never raw identities.
 * MUST stay self-contained: overviewSource injects this function via toString() into a classic browser script.
 * Keep runtime helpers/constants inside this function; imports and module-scope values will not exist there. */
export function dispatchPool(accounts: DispatchAccount[], demand: number | null, from: number, until: number) {
    const H = 3600000, D = 24 * H;
    if (demand === null || !Number.isFinite(demand) || demand < 0 || !accounts.length || until <= from) return null;
    const state = accounts.map(a => ({ ...a }));
    const routes = Object.fromEntries(state.map(a => [a.id, { pts: [{t:from,v:a.used}], resets: [] as {t:number; gain:number}[] }]));
    const points = [{t:from,v:state.reduce((n,a)=>n+a.used,0)}];
    let t = from;
    const isEmpty = () => state.every(a=>!a.enabled || a.used >= 100);
    let emptyAt = isEmpty() ? from : null;
    const push = () => {
      for (const a of state) routes[a.id].pts.push({t,v:a.used});
      points.push({t,v:state.reduce((n,a)=>n+a.used,0)});
    };
    while (t < until) {
      const serving = state.find(a => a.enabled && a.used < 100 && !((a.cool ?? 0) > t));
      const refill = Math.min(...state.map(a=>a.reset !== null && a.reset > t ? a.reset : Infinity));
      const recovery = Math.min(...state.map(a=>(a.cool ?? 0) > t ? a.cool! : Infinity));
      const full = serving && demand > 0 ? t+(100-serving.used)/demand*H : Infinity;
      const next = Math.min(until,refill,recovery,full);
      if (serving) serving.used = Math.min(100,serving.used+demand*(next-t)/H);
      if (serving && next === full) serving.used = 100;
      t = next; push();
      if (emptyAt === null && isEmpty()) emptyAt = t;
      if (t === refill) {
        for (const a of state) if (a.reset === t) {
          routes[a.id].resets.push({t,gain:a.used}); a.used=0; a.reset!+=7*D;
        }
        push();
      }
    }
    return {routes,points,emptyAt};
  }

