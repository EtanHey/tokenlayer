import type { Serving } from "../fable/serving";
import type { Refusal } from "./refusal";

/** A T3 thread, as T3's own state has it. */
export type Thread = {
  id: string; title: string; project: string; createdBy: string; model: string;
  settled: boolean; archived: boolean; snoozedUntil: number | null;
  /** The thread that delegated this one, null when it is not a delegated child, "missing" when T3 no longer has it. */
  parent: null | "missing" | { title: string; project: string; settled: boolean; archived: boolean };
};
/** A thread whose newest failed run ended in the hub's refusal. */
export type Stopped = Thread & {
  /** No later run exists: nobody has gone on since. */
  latest: boolean;
  /** A newer turn exists, but T3 has not started it. */
  unstarted: boolean;
  refusedAt: number; refusal: Refusal;
};
/** Every field given must match: the project's name, and how the thread's title starts. Case does not matter. */
export type Exclude = { project?: string; title?: string };
export const EXCLUDE: Exclude[] = [{ project: "coach" }, { title: "coach" }, { title: "usage" }];
/** One entry per thread: the last wake, and the return (an ISO time) it was for. */
export type Woken = Record<string, { at: string; since: string }>;
export type Verdict = {
  thread: Stopped; wake: boolean; reason: string;
  /** Set when the thread is this job's to bring back and its model is served again: since when it should be going. */
  since?: string;
  /** It has its message, but T3 itself holds it until this time (null: not known). Nobody can act on it, so it has no `since`. */
  heldUntil?: number | null;
};

/** T3 parks at the refusal plus the announced wait. Anything else was somebody's own choice. */
export const SNOOZE_SLACK_MS = 60_000;
/** The controller looks every 30 s, so a refusal can be a little older than the last time it saw the model served. */
const EDGE_MS = 60_000;
/** A refusal the controller saw no outage for: wait until it has looked again a few times. */
const UNSEEN_MS = 120_000;
/** Threads woken in one pass, so that a return does not flood one account. */
export const BATCH = 3;

const excluded = (t: { title: string; project: string }, list: Exclude[]) => list.some(e =>
  (e.project !== undefined || e.title !== undefined) &&
  (e.project === undefined || t.project.trim().toLowerCase() === e.project.toLowerCase()) &&
  (e.title === undefined || t.title.trim().toLowerCase().startsWith(e.title.toLowerCase())));

/** Why this job never touches the thread, whatever stopped it. */
export function blocked(thread: Thread, exclude: Exclude[]): string | undefined {
  const { parent } = thread;
  if (thread.archived) return "archived";
  if (thread.settled) return "settled";
  if (thread.createdBy === "user") return "the owner's own thread";
  if (thread.createdBy !== "agent") return "not made by an agent";
  if (excluded(thread, exclude)) return "on the exclude list";
  if (parent === "missing") return "its parent thread is gone";
  if (parent?.archived || parent?.settled) return "its parent thread is finished";
  if (parent && excluded(parent, exclude)) return "its parent thread is on the exclude list";
  return undefined;
}

/** When the model came back after this refusal, or why nothing can be said yet. */
function returned(t: Stopped, serving: Serving, woken: Woken): { since: string } | { why: string } {
  const now = serving.models[t.model];
  if (!now) return { why: "the hub's controller does not know this model" };
  if (!now.serves) return { why: "no account serves this model yet" };
  const last = woken[t.id], again = last !== undefined && t.refusedAt > Date.parse(last.at);
  const outage = serving.outages.find(o => o.model === t.model && t.refusedAt <= Date.parse(o.since) &&
    // After a wake that was refused again, any later return counts, whether or not its start was seen in time.
    (again || t.refusedAt >= Date.parse(o.from) - EDGE_MS));
  if (outage) return { since: outage.since };
  if (t.refusedAt < Date.parse(now.since)) return { why: "refused before the outages on record" };
  if (again) return { since: last.since };
  if (Date.parse(serving.at) - t.refusedAt < UNSEEN_MS) return { why: "refused just now; waiting for the controller's next looks" };
  return { since: new Date(t.refusedAt).toISOString() };
}

export function judge(threads: Stopped[], serving: Serving, woken: Woken, exclude: Exclude[], now: number): Verdict[] {
  const first = threads.map((thread): Verdict => {
    const leave = (reason: string): Verdict => ({ thread, wake: false, reason });
    const no = blocked(thread, exclude), { refusal } = thread;
    // After a 429 T3 starts no delegated child on that account until the announced time, not even one that was sent a
    // message, unless T3 is relaunched. That is counted apart. Once the time has passed, nothing holds it any more.
    if (thread.unstarted && thread.parent !== null && refusal.status === 429 && !no && "since" in returned(thread, serving, woken)) {
      const until = refusal.waitMs === undefined ? null : thread.refusedAt + refusal.waitMs;
      return until === null || now < until + SNOOZE_SLACK_MS
        ? { thread, wake: false, heldUntil: until, reason: "has its message, but T3 holds delegated children until the announced time" }
        : { thread, wake: false, since: new Date(until).toISOString(), reason: "has its message, but T3 did not start it at the announced time" };
    }
    if (!thread.latest) return leave("running again, or has gone on since");
    if (no) return leave(no);
    if (thread.snoozedUntil !== null && thread.snoozedUntil > now) {
      const parked = refusal.status === 429 && refusal.waitMs !== undefined ? thread.refusedAt + refusal.waitMs : NaN;
      if (!(Math.abs(thread.snoozedUntil - parked) <= SNOOZE_SLACK_MS)) return leave("snoozed by somebody, not by T3 for this refusal");
    }
    const back = returned(thread, serving, woken);
    if ("why" in back) return leave(back.why);
    const last = woken[thread.id];
    if (last?.since !== back.since) return { thread, wake: true, reason: "an account serves its model again", since: back.since };
    return { thread, wake: false, since: back.since, reason: thread.refusedAt > Date.parse(last.at)
      ? "woken after this return and refused again; waits for the next return" : "already woken after this return" };
  });
  // One refused wake says the return is not real for this model: nobody else is sent into it.
  const refused = new Set(first.filter(v => v.reason.startsWith("woken after this return and refused")).map(v => v.thread.model + " " + v.since));
  let room = BATCH;
  return first.map(v => {
    if (!v.wake) return v;
    if (refused.has(v.thread.model + " " + v.since)) return { ...v, wake: false, reason: "another thread woken after this return was refused again; waits for the next return" };
    return room-- > 0 ? v : { ...v, wake: false, reason: "waits its turn: " + BATCH + " at a time" };
  });
}
