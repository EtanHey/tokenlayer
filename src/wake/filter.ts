import type { Serving } from "../fable/serving";
import type { Refusal } from "./refusal";

/**
 * Who started a thread. "outside": with the `t3` command line or another app that signed in to T3; T3 keeps the same marks
 * whether the owner or an agent did that. "moved": brought over from the other Mac, whoever's it was there. "system": made by
 * T3 itself, which is also how it marks a session from before T3 that was imported into it.
 */
export type Source = "owner" | "system" | "child" | "remote child" | "agent" | "remote agent" | "outside" | "moved";
/** A T3 thread, as T3's own state has it. */
export type Thread = {
  id: string; title: string; project: string; source: Source; model: string;
  /** Not when T3 settled a delegated child by itself: that says only that its parent has the result, "failed" too. */
  settled: boolean;
  archived: boolean; snoozedUntil: number | null;
  /** The last snooze was T3's own, for a used-up account. A person's snooze takes this mark away. */
  snoozedByT3: boolean;
  /** T3 will go on with it itself at the time the 429 announced. */
  resumes: boolean;
  /** The thread that delegated this one, null when none on this Mac did, "missing" when T3 no longer has it. */
  parent: null | "missing" | { settled: boolean; archived: boolean };
  /** Every thread above it, nearest first. One on the other Mac is known by its title only (project ""). */
  above: { title: string; project: string }[];
};
/** A thread whose newest failed run ended in the hub's refusal. */
export type Stopped = Thread & {
  /** No later run exists: nobody has gone on since. */
  latest: boolean;
  /** A newer turn exists, but T3 has not started it. */
  unstarted: boolean;
  /** Somebody asked for the refused turn, or for the parent's turn that delegated it, to stop. */
  stopped: boolean;
  /** The refused run: its number in the thread, and when it began. */
  run: number; startedAt: number;
  refusedAt: number; refusal: Refusal;
};
/** Every field given must match: the project's name, and how the thread's title starts. Case does not matter. */
export type Exclude = { project?: string; title?: string };
export const EXCLUDE: Exclude[] = [{ project: "coach" }, { title: "coach" }, { title: "usage" }];
/** One entry per thread: the last wake, the return (an ISO time) it was for, and the refused run it was about. */
export type Woken = Record<string, { at: string; since: string; run: number; refusedAt?: number; outcome?: "unconfirmed" | "ended" }>;
export type Verdict = {
  thread: Stopped; wake: boolean; reason: string;
  /** Set when the thread is this job's to bring back and its model is served again: since when it should be going. */
  since?: string;
  /** It has its message, but T3 itself holds it until this time (null: not known). Nobody can act on it, so it has no `since`. */
  heldUntil?: number | null;
  /** An agent's thread left alone only because nobody can say when its account came back. Counted, so that it is not forgotten. */
  unsure?: true;
};

/** What T3 gets to start or continue a thread by itself once the time the 429 announced has come. */
export const T3_SLACK_MS = 60_000;
/** The controller looks every 30 s, so a refusal can be a little older than the last time it saw the model served. */
const EDGE_MS = 60_000;
/** A refusal the controller saw no outage for: wait until it has looked again a few times. */
const UNSEEN_MS = 120_000;
/** Threads sent a message in one pass, after a return and after a relaunch together, so that it does not flood one account. */
export const BATCH = 3;
/** From this long before T3's own time a thread is left to T3: its message and this job's would start two turns. */
const T3_NEAR_MS = 2 * 60_000;
/** A run that went on for this long was served. The Claude CLI gives up on a refusal within a few minutes. */
const SERVED_MS = 15 * 60_000;

/** When T3 itself goes on with a thread after a 429, if it does: at the announced time, or when a later snooze ends. 0: no time known. */
export const t3Time = (t: Stopped) => t.refusal.status !== 429 ? 0 :
  Math.max(t.snoozedUntil ?? 0, t.refusal.waitMs === undefined ? 0 : t.refusedAt + t.refusal.waitMs);
/**
 * Our own message was refused: this is the run right after the one it was about, and it was never served. Anything later is
 * another matter, and so is a run that worked for a while.
 */
const refusedAgain = (t: Stopped, last: Woken[string] | undefined) =>
  last !== undefined && t.run === last.run + 1 && t.refusedAt - t.startedAt < SERVED_MS;

const excluded = (t: { title: string; project: string }, list: Exclude[]) => list.some(e =>
  (e.project !== undefined || e.title !== undefined) &&
  (e.project === undefined || t.project.trim().toLowerCase() === e.project.toLowerCase()) &&
  (e.title === undefined || t.title.trim().toLowerCase().startsWith(e.title.toLowerCase())));

export const snoozedByHand = (t: Thread, now: number) => t.snoozedUntil !== null && t.snoozedUntil > now && !t.snoozedByT3;
/** Why this job never touches the thread, whatever stopped it. */
export function blocked(thread: Thread, exclude: Exclude[]): string | undefined {
  const { parent, source } = thread;
  if (thread.archived) return "archived";
  if (thread.settled) return "settled";
  if (source === "owner") return "the owner's own thread";
  if (source === "system") return "not made by an agent";
  if (excluded(thread, exclude)) return "on the exclude list";
  if (thread.above.some(t => excluded(t, exclude))) return "a thread above it is on the exclude list";
  if (parent === "missing") return "its parent thread is gone";
  if (parent?.archived || parent?.settled) return "its parent thread is finished";
  if (source === "outside" || source === "moved") return "T3 does not say whether the owner or an agent started it";
  return undefined;
}

/** When the model came back after this refusal, or why nothing can be said yet. */
function returned(t: Stopped, serving: Serving, woken: Woken): { since: string } | { why: string; unsure?: true } {
  const now = serving.models[t.model];
  if (!now) return { why: "the hub's controller does not know this model", unsure: true };
  if (!now.serves) return { why: "no account serves this model yet" };
  const last = woken[t.id], again = refusedAgain(t, last);
  const outage = serving.outages.find(o => o.model === t.model && t.refusedAt <= Date.parse(o.since) &&
    // A retry can fail in the same millisecond as the return it used. Only a later return releases it.
    (again ? Date.parse(o.since) > Date.parse(last!.since) : t.refusedAt >= Date.parse(o.from) - EDGE_MS));
  if (outage) return { since: outage.since };
  // The local clock may put the retry just before the recorded return that triggered it.
  if (again && last!.since === now.since && serving.outages.some(o => o.model === t.model && o.since === now.since))
    return { since: now.since };
  if (t.refusedAt < Date.parse(now.since)) return { why: "refused before the outages on record", unsure: true };
  if (again) return { since: last!.since };
  if (Date.parse(serving.at) - t.refusedAt < UNSEEN_MS) return { why: "refused just now; waiting for the controller's next looks" };
  return { since: new Date(t.refusedAt).toISOString() };
}

export const RECENT_REFUSAL = "another wake on this model was refused again less than 15 minutes ago";

/** Find failed returns before reserving any of the shared batch for restart cuts. */
export function planReturns(threads: Stopped[], serving: Serving, woken: Woken, exclude: Exclude[], now: number) {
  const failedReturns = new Set<string>(), recent = new Set<string>();
  const first = threads.map((thread): Verdict => {
    const leave = (reason: string): Verdict => ({ thread, wake: false, reason });
    const no = thread.stopped ? "somebody stopped it" : blocked(thread, exclude), { refusal } = thread;
    // After a 429 T3 starts no delegated child on that account until the announced time, not even one that was sent a
    // message, unless T3 is relaunched. That is counted apart. Once the time has passed, nothing holds it any more.
    if (thread.unstarted && thread.parent !== null && refusal.status === 429 && !no && "since" in returned(thread, serving, woken)) {
      const until = refusal.waitMs === undefined ? null : thread.refusedAt + refusal.waitMs;
      return until === null || now < until + T3_SLACK_MS
        ? { thread, wake: false, heldUntil: until, reason: "has its message, but T3 holds delegated children until the announced time" }
        : { thread, wake: false, since: new Date(until).toISOString(), reason: "has its message, but T3 did not start it at the announced time" };
    }
    if (!thread.latest) return leave("running again, or has gone on since");
    // Leaving the agent alone does not undo its retry. Only a later return clears that failure.
    const back = returned(thread, serving, woken), last = woken[thread.id];
    const failed = "since" in back && last?.since === back.since && refusedAgain(thread, last);
    if (failed) {
      failedReturns.add(thread.model + " " + back.since);
      // The controller can miss a short outage. Do not hold unrelated returns or cuts indefinitely.
      if (Date.parse(serving.at) - thread.refusedAt < SERVED_MS) recent.add(thread.model);
    }
    if (no) return leave(no);
    if (snoozedByHand(thread, now)) return leave("snoozed by somebody, not by T3");
    if ("why" in back) return { ...leave(back.why), ...(back.unsure ? { unsure: true } : {}) };
    const t3 = t3Time(thread);
    if (last?.run === thread.run && last.outcome === "ended") return leave("somebody ended it");
    if (last?.run === thread.run && last.outcome === "unconfirmed") return { ...leave("continuation unconfirmed"), since: last.since };
    if (last?.since !== back.since) return t3 && now > t3 - T3_NEAR_MS && now < t3 + T3_SLACK_MS
      ? { thread, wake: false, since: back.since, reason: "left to T3, which may go on with it itself about now" }
      : { thread, wake: true, reason: "an account serves its model again", since: back.since };
    if (!failed) return { thread, wake: false, since: back.since, reason: "already woken after this return" };
    return { thread, wake: false, since: back.since, reason: "woken after this return and refused again; waits for the next return" };
  });
  const select = (room = BATCH): Verdict[] => first.map(v => {
    if (!v.wake) return v;
    if (failedReturns.has(v.thread.model + " " + v.since))
      return { ...v, wake: false, reason: "another thread woken after this return was refused again; waits for the next return" };
    if (recent.has(v.thread.model)) return { ...v, wake: false, reason: RECENT_REFUSAL };
    return room-- > 0 ? v : { ...v, wake: false, reason: "waits its turn: " + BATCH + " at a time" };
  });
  return { recent, select };
}

export function judge(threads: Stopped[], serving: Serving, woken: Woken, exclude: Exclude[], now: number, room = BATCH): Verdict[] {
  return planReturns(threads, serving, woken, exclude, now).select(room);
}
