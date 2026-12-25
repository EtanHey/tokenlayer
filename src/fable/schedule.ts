export const POLICY_POLL_MS = 1000;
export const POLICY_TICK_MS = 30000;
export const MAX_REPLAN_POLLS = 2;
/** Observe between regular ticks. A change returns immediately; elapsed I/O counts toward the deadline. */
export async function waitForPolicyChange(previous: string, read:()=>Promise<string>, sleep:(ms:number)=>Promise<void>, clock=Date.now) {
 const deadline=clock()+POLICY_TICK_MS;
 while(clock()<deadline) {
  await sleep(Math.min(POLICY_POLL_MS,deadline-clock()));
  const current=await read();
  if(current!==previous) return current;
 }
 return previous;
}

/**
 * Recovery always runs after policy, including failed reads or writes. It learns of the failure. If both fail, the
 * policy's error is the one thrown and `also` gets the other.
 */
export async function policyThenReconcile<T>(policy:()=>Promise<T>, recover:(failed:boolean)=>Promise<void>, also:(error:unknown)=>void): Promise<T> {
 let result: T;
 try { result=await policy(); } catch(error) {
  try { await recover(true); } catch(second) { also(second); }
  throw error;
 }
 await recover(false);
 return result;
}
/** Compare policy inputs, not traffic timestamps or running countdowns. */
export function policyFingerprint(obs: import('./core').Observation[], rejected?: Record<string,number>) {
 const meter=(q: import('./core').Observation['quota'])=>Object.entries(q?.signals??{})
   .filter(([k])=>/-(status|reset|representative-claim)$/i.test(k)).sort(([a],[b])=>a.localeCompare(b));
 return JSON.stringify([obs.map(c=>[c.id,meter(c.quota),Object.entries(c.model_quotas??{}).sort(([a],[b])=>a.localeCompare(b)).map(([k,q])=>[k,meter(q)]),
   c.cooldowns?.map(x=>[x.scope,x.model_key,x.reason]).sort(), c.quota_blocked,c.unavailable,c.disabled,c.status,!!c.requires_sign_in]).sort(),rejected]);
}
