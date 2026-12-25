// hub_tells_the_truth: does the hub give the right reason when no account can serve, and do the threads it stopped go on
// once an account serves again? The first half is read from the hub itself, because a dead controller (src/fable/answer.ts)
// is one of the failures this row is for. The second half is read from what the wake job (src/wake) leaves on each Mac.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readAnswer, wantedAnswer } from '../src/fable/answer';
import type { Hub } from '../src/fable/io';
import { parseServing, servingPath } from '../src/fable/serving';
import type { Status } from '../src/wake/run';
import type { Measured } from './live-schedule';
import { awakeSeconds, sshM4, unreachable, USAGE_HOST, USAGE_WAKE_GRACE_S, WAKE_REMOTE, type Probe } from './usage-age';

const minute = 60_000;
/** The controller looks every second and tries again every 30 s; this long means it does not work. */
export const ANSWER_MS = 5 * minute;
/** The wake job looks every 45 s and sends to three threads at a time. */
export const PARKED_MS = 10 * minute;
/** Older than this, a file that is written at least once a minute says nothing about now. */
const STALE_MS = 5 * minute;
const NAME = { 401: 'a sign-in is needed', 429: 'used up, come back later' } as const;

/** One part of the row: fine, wrong (in words), or nothing to say yet. */
type Part = 'ok' | { wrong: string } | { skip: string };
const minutes = (ms: number) => `${Math.floor(ms / minute)} min`;

export async function answerPart(hub: Pick<Hub, 'observations' | 'request'>, serving: () => string, now: number): Promise<Part> {
  const wanted = wantedAnswer(await hub.observations(), now);
  if (!wanted) return { skip: 'the hub lists no enabled account to judge by' };
  const is = await readAnswer(hub);
  if (is === wanted) return 'ok';
  let since: number | undefined;
  try {
    const s = parseServing(serving());
    if (Math.abs(now - Date.parse(s.at)) < STALE_MS && s.signIn.missing === (wanted === 401)) since = Date.parse(s.signIn.since);
  } catch { /* Then nobody vouches that this only just began. */ }
  if (since !== undefined && now - since < ANSWER_MS) return { skip: 'the accounts changed less than 5 minutes ago' };
  return { wrong: `the hub is set to answer ${is}${is in NAME ? ` (${NAME[is as 401 | 429]})` : ''}, but its accounts call for ${wanted} (${NAME[wanted]})` +
    (since === undefined ? ', and the controller that sets it is not reporting' : `, for ${minutes(now - since)}`) };
}

/** `text`: the wake job's status file on that Mac, undefined when it could not be read. */
export function wakePart(mac: 'M1' | 'M4', text: string | undefined, now: number): Part {
  let s: Status | undefined;
  try { s = JSON.parse(text ?? '') as Status; } catch { /* Judged below. */ }
  const at = Date.parse(s?.at ?? '');
  if (!s || s.version !== 1 || !Number.isFinite(at) || typeof s.t3 !== 'boolean' || !Number.isInteger(s.waiting))
    return { wrong: `the wake job leaves no readable status on the ${mac}` };
  if (Math.abs(now - at) > STALE_MS) return { wrong: `the wake job on the ${mac} last reported ${minutes(Math.abs(now - at))} ago` };
  const waited = now - Date.parse(s.waitingSince ?? ''), troubled = now - Date.parse(s.problemSince ?? '');
  if (s.waiting && !(waited <= PARKED_MS)) return { wrong: `${s.waiting} agent thread${s.waiting === 1 ? '' : 's'} on the ${mac} still stopped by the hub's refusal, ` +
    `${Number.isFinite(waited) ? minutes(waited) : 'unknown time'} after an account serves again` };
  // The problem is one of the job's own fixed texts, but it is not repeated here: the job's log on that Mac has it.
  if (s.problem) return troubled <= PARKED_MS ? { skip: `the wake job on the ${mac} has had a problem for less than 10 minutes` }
    : { wrong: `the wake job on the ${mac} has had a problem for ${Number.isFinite(troubled) ? minutes(troubled) : 'an unknown time'} (see its log)` };
  return s.t3 ? 'ok' : { skip: `T3 does not run on the ${mac}` };
}
export function wakePartM4(probe: Probe, now: number): Part {
  if (unreachable(probe)) return { skip: 'the M4 is not reachable' };
  if (awakeSeconds(probe.stdout) < USAGE_WAKE_GRACE_S) return { skip: 'the M4 just woke' };
  return wakePart('M4', probe.exitCode === 0 ? probe.stdout.split('\n').slice(3).join('\n') : undefined, now);
}

const REMOTE = `${WAKE_REMOTE}; cat ~/.config/tokenlayer/wake-status.json 2>/dev/null`;
export type Sources = { serving: () => string; m1: () => string; m4: () => Probe };
const live: Sources = {
  serving: () => readFileSync(servingPath(), 'utf8'),
  m1: () => readFileSync(join(homedir(), '.config/tokenlayer/wake-status.json'), 'utf8'),
  m4: () => sshM4(REMOTE, process.env.TOKENLAYER_USAGE_HOST || USAGE_HOST),
};
/** Throws when the hub cannot be read, which reads as MISSING and fails. */
export async function readHubTruth(hub: Pick<Hub, 'observations' | 'request'>, from: Sources = live, clock = Date.now): Promise<Measured | { skip: string }> {
  let m1: string | undefined;
  try { m1 = from.m1(); } catch { /* wakePart says so. */ }
  const parts = [await answerPart(hub, from.serving, clock()), wakePart('M1', m1, clock()), wakePartM4(from.m4(), clock())];
  const wrong = parts.flatMap(p => p !== 'ok' && 'wrong' in p ? [p.wrong] : []), skip = parts.flatMap(p => p !== 'ok' && 'skip' in p ? [p.skip] : []);
  // A proven fault stands whatever else could not be read; without one, an unread part is not a pass.
  if (!wrong.length && skip.length) return { skip: skip.join('; ') };
  return { value: wrong.length, threshold: 0, say: wrong.join('; ') || 'the hub gives the right reason, and no agent thread is left standing by its refusals' };
}
