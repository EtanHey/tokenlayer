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
