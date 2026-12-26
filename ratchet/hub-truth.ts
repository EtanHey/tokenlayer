// hub_tells_the_truth: does the hub give the right reason when no account can serve, and do the threads it stopped go on
// once an account serves again? The first half is read from the hub itself, because a dead controller (src/fable/answer.ts)
// is one of the failures this row is for. The second half is read from what the wake job (src/wake) leaves on each Mac.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readAnswer, wantedAnswer } from '../src/fable/answer';
import type { Hub } from '../src/fable/io';
import { parseServing, servingPath } from '../src/fable/serving';
import { parseStatus, type Status } from '../src/wake/run';
import type { Cause, Measured } from './live-schedule';
import { awakeSeconds, sshM4, unreachable, USAGE_HOST, USAGE_WAKE_GRACE_S, WAKE_REMOTE, type Probe } from './usage-age';

const minute = 60_000;
/** The controller looks every second and tries again every 30 s; this long means it does not work. */
export const ANSWER_MS = 5 * minute;
/** The wake job looks every 45 s and sends to three threads at a time. */
export const PARKED_MS = 10 * minute;
/** Older than this, a file that is written at least once a minute says nothing about now. */
const STALE_MS = 5 * minute;
const NAME = { 401: 'a sign-in is needed', 429: 'used up, come back later' } as const;

/**
 * One part of the row: fine, wrong (in words, and as a cause), nothing to say yet, or an answer that cannot be read. The
 * three parts fail on their own and call for different actions, so a second fault must not hide behind the first. Within
 * a Mac there are two causes: its wake job does not work, or it works and threads still stand. `unread`: the one cause that
 * a part with nothing to say could not look at; without it, none of the part's.
 */
type Part = 'ok' | { wrong: string; cause: Cause } | { skip: string; unread?: Cause } | { unreadable: string };
const minutes = (ms: number) => `${Math.floor(ms / minute)} min`;

export async function answerPart(hub: Pick<Hub, 'observations' | 'request'>, serving: () => string, now: number): Promise<Part> {
  const accounts = await hub.observations(), wanted = wantedAnswer(accounts, now);
  if (!wanted) return accounts.length && accounts.every(c => c.disabled || c.status === 'disabled') ? { skip: 'every account is switched off' }
    : { unreadable: 'the hub lists no account to judge by' };
  const is = await readAnswer(hub);
  if (is === wanted) return 'ok';
  let since: number | undefined;
  try {
    const s = parseServing(serving());
    if (Math.abs(now - Date.parse(s.at)) < STALE_MS && s.signIn.missing === (wanted === 401)) since = Date.parse(s.signIn.since);
  } catch { /* Then nobody vouches that this only just began. */ }
  if (since !== undefined && now - since < ANSWER_MS) return { skip: 'the accounts changed less than 5 minutes ago' };
  return { cause: `answer ${wanted}`, wrong: `the hub is set to answer ${is}${is in NAME ? ` (${NAME[is as 401 | 429]})` : ''}, but its accounts call for ${wanted} (${NAME[wanted]})` +
    (since === undefined ? ', and the controller that sets it is not reporting' : `, for ${minutes(now - since)}`) };
}

/** `text`: the wake job's status file on that Mac, undefined when it could not be read. */
export function wakePart(mac: 'M1' | 'M4', text: string | undefined, now: number): Part {
  const cause: Cause = `${mac} job`;
  let s: Status;
  try { s = parseStatus(text ?? ''); } catch { return { cause, wrong: `the wake job leaves no readable status on the ${mac}` }; }
  const age = Math.abs(now - Date.parse(s.at));
  if (age > STALE_MS) return { cause, wrong: `the wake job on the ${mac} last reported ${minutes(age)} ago` };
  // Null only when nothing waits and nothing is wrong: `parseStatus` sees to that.
  const waited = now - Date.parse(s.waitingSince!), troubled = now - Date.parse(s.problemSince!);
  if (s.waiting && waited > PARKED_MS) return { cause: `${mac} threads`, wrong: `${s.waiting} agent thread${s.waiting === 1 ? '' : 's'} on the ${mac} still stopped by the hub's refusal, ` +
    `${minutes(waited)} after an account serves again` };
  // The problem is one of the job's own fixed texts, but it is not repeated here: the job's log on that Mac has it.
  if (s.problem) return troubled <= PARKED_MS ? { skip: `the wake job on the ${mac} has had a problem for less than 10 minutes` }
    : { cause, wrong: `the wake job on the ${mac} has had a problem for ${minutes(troubled)} (see its log)` };
  // The job itself works: it reported just now, and has no problem.
  return s.t3 ? 'ok' : { skip: `T3 does not run on the ${mac}`, unread: `${mac} threads` };
}
export function wakePartM4(probe: Probe, now: number): Part {
  if (unreachable(probe)) return { skip: 'the M4 is not reachable' };
  const awake = awakeSeconds(probe.stdout);
  // Not a fault at once: a Mac that falls asleep in the middle of the answer looks the same, and is asleep at the next run.
  if (!Number.isFinite(awake)) return { unreadable: 'the M4 answered without its clock (ssh refused, cut off or broken)' };
  if (awake < USAGE_WAKE_GRACE_S) return { skip: 'the M4 just woke' };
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
export async function readHubTruth(hub: Pick<Hub, 'observations' | 'request'>, from: Sources = live, clock = Date.now): Promise<Measured> {
  let m1: string | undefined;
  try { m1 = from.m1(); } catch { /* wakePart says so. */ }
  const parts = [await answerPart(hub, from.serving, clock()), wakePart('M1', m1, clock()), wakePartM4(from.m4(), clock())];
  const wrong = parts.flatMap(p => p !== 'ok' && 'wrong' in p ? [p] : []), skip = parts.flatMap(p => p !== 'ok' && 'skip' in p ? [p.skip] : []);
  const unreadable = parts.flatMap(p => p !== 'ok' && 'unreadable' in p ? [p.unreadable] : []);
  const unread = parts.flatMap((p, i) => p === 'ok' || 'wrong' in p ? [] : ('unread' in p && p.unread) || ['answer', 'M1', 'M4'][i]!);
  // A proven fault stands whatever else could not be read; without one, an unread part is not a pass. `unread` tells the
  // job which open faults this says nothing about: one whose own part was read and is well has ended.
  if (!wrong.length && unreadable.length) return { value: 'skip', unread, unreadable: unreadable.join('; ') };
  if (!wrong.length && skip.length) return { value: 'skip', unread, say: skip.join('; ') };
  return { value: wrong.length, threshold: 0, cause: wrong.map(p => p.cause), unread, say: wrong.map(p => p.wrong).join('; ') || 'the hub gives the right reason, and no agent thread is left standing by its refusals' };
}
