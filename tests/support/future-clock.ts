import { expect, setSystemTime } from 'bun:test';

const now = Date.now();
const future = Number(process.env.TOKENLAYER_AUDIT_FUTURE_MS);
if (!Number.isFinite(future) || future < now + 4 * 365 * 86400000) {
  throw Error('future-clock preload requires a clock at least four years ahead');
}
setSystemTime(future);
// Runs in the same process before the target module imports its date fixtures.
expect(Date.now()).toBe(future);
expect(new Date().getTime()).toBe(future);
// BUN_OPTIONS propagates this preload to CLI children. Only the audited test emits proof:
// CLI tests also assert that their own children keep stdout/stderr quiet.
if (process.env.TOKENLAYER_AUDIT_CLOCK_PROBE === '1') {
  delete process.env.TOKENLAYER_AUDIT_CLOCK_PROBE;
  console.error(`FUTURE_CLOCK_PROBE=${Date.now()}`);
}
