import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Serving } from "../fable/serving";
import { parseServing } from "../fable/serving";
import { backLine, heldOf, byHandOf, needsPerson, newestReturn, NOBODY, parseBack, SAME_MS, wokenFor, type Back } from "./back";
import { BATCH, EXCLUDE, judge, type Exclude, type Source, type Stopped, type Verdict, type Woken } from "./filter";
import { judgeCut, line, notice, parseSeen, tally, type Continued, type Cut, type CutVerdict, type Relaunch, type Seen, type Server } from "./relaunch";

export type Machine = "m1" | "m4";
/**
 * What the ratchet row reads on each Mac, and what the job logs. Counts and times only: no title, id, project or address.
 * The titles of the threads that need a person are in wake-back.json (see back.ts) and must not come here.
 */
export type Status = {
  version: 1; at: string;
  /** Does T3 run here? When it does not, nothing here can be continued or judged. */
  t3: boolean;
  /** What this pass could not read or do, and since when passes have had a problem; null when there was none. */
  problem: string | null; problemSince: string | null;
  /**
   * Agents' threads whose model is served again but which are still stopped, and since when this job could have continued
   * the longest: not before `upSince`.
   */
  waiting: number; waitingSince: string | null;
  /** Since when T3 has run here with this job looking, without a gap; null while T3 does not run. */
  upSince: string | null;
  /** Agents' stopped threads left alone because it is not known when their account came back. */
  unsure: number;
  /** Delegated children that have their message but that T3 itself holds, and until when at the latest (null: not known). Not in `waiting`. */
  held: number; heldUntil: string | null;
  /** Threads continued in this pass, after a return or after a relaunch. */
  woke: number;
  /** Stopped threads that this job never wakes and a person must, the owner's own among them. The "account is back" line names them. */
  byHand: number;
};
/** Throws on anything that is not a whole status, or that contradicts itself: half a record must not read as "all is well". */
export function parseStatus(text: string): Status {
  const s = JSON.parse(text) as Status, orNull = (v: unknown) => v === null || time(v);
  const ok = s?.version === 1 && time(s.at) && typeof s.t3 === "boolean" && (s.problem === null || typeof s.problem === "string" && s.problem !== "") &&
    orNull(s.problemSince) && (s.problem === null) === (s.problemSince === null) &&
    [s.waiting, s.unsure, s.held, s.woke, s.byHand].every(n => Number.isInteger(n) && n >= 0) &&
    orNull(s.waitingSince) && (s.waiting === 0) === (s.waitingSince === null) &&
    orNull(s.heldUntil) && (s.held > 0 || s.heldUntil === null) && orNull(s.upSince) && (!s.t3 || s.upSince !== null);
  if (!ok) throw Error("wake status unreadable");
  return s;
}
export const MESSAGE = "Continue where you left off.";
/** The `t3` program is not there or may not be run. Any other failure may have come after the message arrived. */
export class NotStarted extends Error {}
/** A used-up week can hold a thread for seven days before its account is back. */
export const LOOK_BACK_MS = 8 * 24 * 3600_000;
/** A relaunch, and what this job did about it, is over after this long. */
const RELAUNCH_MS = 48 * 3600_000;
/** The line about a return waits for both Macs, but goes out within 5 minutes of it: a look before that, as looks are 45 s apart. */
const LATE_MS = 4 * 60_000;
/** A Mac that slept through the return still gets a few looks before it tells. */
const LOOKS_MS = 2 * 60_000;
/** The controller writes about every 30 s. */
const STALE_MS = 3 * 60_000;
/** Passes further apart than this do not continue one problem: the Mac slept between them. */
const APART_MS = 5 * 60_000;

export type Deps = {
  now: () => number; machine: Machine;
  /** The job's own folder: wake.json (settings), wake-memory.json, wake-status.json, wake-relaunch.json and wake-back.json. */
  dir: string;
  /** Who runs T3 here; throws when that cannot be told. */
  server: () => Server | "off";
  serving: () => Promise<string>;
  threads: (since: number, only?: string) => Stopped[];
  cuts: (previous: number, startedAt: number, only?: string) => Cut[];
  save: (path: string, text: string) => void;
  /** `t3 thread send`; throws when T3 did not take it, and NotStarted only when the program never ran. */
  send: (id: string, message: string) => Promise<void>;
  /** On the M4 only: the M1's wake-relaunch.json and, when it exists, wake-back.json, a line each, so that one Mac posts for both. */
  other?: () => Promise<string>;
  /** Add one line to the inbox, which must exist. */
  post: (inbox: string, text: string) => void;
  dryRun?: boolean;
};
type Memory = {
  woken: Woken; continued: Continued;
  /** The last relaunch told, per Mac. */
  posted: Partial<Record<Machine, string | null>>;
  /** The last return told, and the one still to tell: its first end when it came and went, and when this Mac first saw it. */
  back?: { told: string | null; next: { since: string; first: string; seen: string } | null };
};
const read = (path: string) => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as unknown : undefined;
const time = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v));

export function readConfig(path: string): { exclude: Exclude[]; inbox?: string } {
  let v: { exclude?: unknown; inbox?: unknown } | undefined;
  try { v = read(path) as typeof v; } catch { throw Error("wake config unreadable"); }
  if (v === undefined) return { exclude: EXCLUDE };
  const text = (x: unknown) => x === undefined || typeof x === "string" && x.trim() !== "";
  const list = v?.exclude ?? EXCLUDE;
  if (!v || !Array.isArray(list) || !list.every(e => e && typeof e === "object" && text(e.project) && text(e.title) &&
    (e.project !== undefined || e.title !== undefined)) || v.inbox !== undefined && !(typeof v.inbox === "string" && v.inbox.startsWith("/")))
    throw Error("wake config unreadable");
  return { exclude: list as Exclude[], ...(v.inbox === undefined ? {} : { inbox: v.inbox as string }) };
}
function readMemory(path: string): Memory {
  let v: Partial<Memory> | undefined;
  try { v = read(path) as typeof v; } catch { throw Error("wake memory unreadable"); }
  if (v === undefined) return { woken: {}, continued: {}, posted: {} };
  const { woken, continued, posted, back } = v ?? {}, next = back?.next;
  if (!woken || !continued || !posted || back !== undefined && !((back.told === null || time(back.told)) &&
    (next === null || !!next && time(next.since) && time(next.first) && time(next.seen))) || !Object.values(woken).every(w => time(w?.at) && time(w?.since) && Number.isInteger(w.run)) ||
    !Object.values(continued).every(c => time(c?.at) && time(c?.relaunch)) || !Object.values(posted).every(p => p === null || time(p)))
    throw Error("wake memory unreadable");
  return { woken, continued, posted, back };
}
async function readServing(d: Deps): Promise<Serving> {
  let serving: Serving;
  try { serving = parseServing(await d.serving()); } catch { throw Error("which models are served: unreadable"); }
  if (Math.abs(d.now() - Date.parse(serving.at)) > STALE_MS) throw Error("which models are served: too old");
  return serving;
}
const KNOWN = /^(?:wake (?:config|memory)|which models are served|T3 (?:state|server)|relaunch record|return record|the inbox|t3 (?:did|could) not)\b/;

/**
 * One pass. A relaunch of T3 is noticed and told even when nobody knows which accounts serve; a message is sent only
 * when everything its thread depends on could be read.
 */
export async function pass(d: Deps): Promise<{ verdicts: Verdict[]; cuts: CutVerdict[]; status: Status; posted: string[] }> {
  const path = (name: string) => join(d.dir, `wake-${name}.json`), iso = () => new Date(d.now()).toISOString();
  const status: Status = { version: 1, at: iso(), t3: false, problem: null, problemSince: null, waiting: 0, waitingSince: null, upSince: null, unsure: 0, held: 0, heldUntil: null, woke: 0, byHand: 0 };
  let last: Partial<Status> | undefined;
  try { last = read(path("status")) as Partial<Status>; } catch { /* Starts over. */ }
  /** The pass before this one, unless the Mac slept or the job did not run in between. */
  const before = last && time(last.at) && Math.abs(d.now() - Date.parse(last.at!)) < APART_MS ? last : undefined;
  status.upSince = before?.upSince ?? status.at;
  let verdicts: Verdict[] = [], cuts: CutVerdict[] = [];
  const posted: string[] = [];
  const trouble = (error: unknown, otherwise: string) =>
    { status.problem ??= error instanceof Error && KNOWN.test(error.message) ? error.message : otherwise; };
  const save = (name: string, value: object) => { if (!d.dryRun) d.save(path(name), JSON.stringify(value) + "\n"); };
  const done = () => {
    if (status.problem) status.problemSince = before?.problemSince ?? status.at;
    save("status", status);
    return { verdicts, cuts, status, posted };
  };

  let config: ReturnType<typeof readConfig>, memory: Memory;
  try { config = readConfig(join(d.dir, "wake.json")); memory = readMemory(path("memory")); }
  catch (error) { trouble(error, "wake memory unreadable"); return done(); }
  const { exclude } = config;
  const [serving, other] = await Promise.all([
    readServing(d).catch(error => { trouble(error, ""); return undefined; }),
    d.other?.().then(text => {
      const [seen, back] = text.trim().split("\n"), parsed = parseSeen(seen!);
      try { return { ...parsed, back: back ? parseBack(back) : undefined }; }
      catch { trouble(Error("return record of the M1 unreadable"), ""); return { ...parsed, back: undefined }; }
    }).catch(() => { trouble(Error("relaunch record of the M1 unreadable"), ""); return undefined; }),
  ]);

  // Did T3 start anew here?
  let relaunch: Relaunch | null = null, known = false, off = false;
  const look = (r: Relaunch, only?: string) =>
    judgeCut(d.cuts(Date.parse(r.previous), Date.parse(r.at), only), r.at, serving, memory.continued, exclude, d.now());
  try {
    const server = d.server();
    off = server === "off"; status.t3 = !off; if (off) status.upSince = null;
    let before: Seen | undefined;
    try { before = existsSync(path("relaunch")) ? parseSeen(readFileSync(path("relaunch"), "utf8")) : undefined; }
    catch (error) { trouble(Error("relaunch record unreadable"), ""); }
    let seen = before;
    if (server !== "off") seen = notice(before, server).seen;
    relaunch = seen?.relaunch ?? null; known = seen !== undefined;
    if (seen && relaunch && status.t3 && d.now() - Date.parse(relaunch.at) < RELAUNCH_MS) {
      try { cuts = look(relaunch); relaunch = tally(relaunch, cuts); seen = { ...seen, relaunch }; }
      catch (error) { trouble(error, "T3 state unreadable"); }
    }
    if (seen && JSON.stringify(seen) !== JSON.stringify(before)) save("relaunch", seen);
  } catch (error) { trouble(error, "T3 server file unreadable"); }

  // The M4 tells about both Macs. The first look at a Mac only remembers.
  const { inbox } = config;
  if (d.other && !inbox) trouble(Error("the inbox is not named in wake.json"), "");
  if (d.other && inbox) for (const [machine, r, ok] of [[d.machine, relaunch, known], ["m1", other?.relaunch ?? null, other !== undefined]] as const) {
    const last = memory.posted[machine];
    if (!ok || last === (r?.at ?? null)) continue;
    if (r && last !== undefined) try {
      const text = line(machine, r, d.now());
      // Told first, remembered after: twice is better than never.
      if (!d.dryRun) d.post(inbox, `\n${text}\n`);
      posted.push(text);
    } catch (error) { trouble(error, "the inbox could not be written"); continue; }
    memory.posted[machine] = r?.at ?? null;
    save("memory", memory);
  }
  // The return of an account: one line for both Macs, at every return, whether or not anything was woken.
  const since = serving && newestReturn(serving);
  let mine: Back | undefined;
  const leave = (back: Omit<Back, "version" | "at" | "since">) => { mine = { version: 1, at: iso(), since: since!, ...back }; save("back", mine); };
  const finish = () => {
    if (!d.other || !inbox) return done();
    const ms = Date.parse, before = JSON.stringify(memory.back);
    // The first look only remembers. After that, a return close to the one that was told is still that one.
    if (since !== undefined && !memory.back) memory.back = { told: since, next: null };
    const { back } = memory;
    if (back && since && since !== back.next?.since && (back.told === null || ms(since) - ms(back.told) >= SAME_MS)) {
      const same = back.next && ms(since) - ms(back.next.since) < SAME_MS ? back.next : undefined;
      back.next = { since, first: same?.first ?? since, seen: same?.seen ?? iso() };
    }
    const next = back?.next;
    // Gone again before it was told: then the next return is the one to tell.
    if (next && (!serving || serving.outages.some(o => o.since === next.since && serving.models[o.model]?.serves))) {
      if (!mine) try { mine = existsSync(path("back")) ? parseBack(readFileSync(path("back"), "utf8")) : undefined; } catch { /* Then the line says so. */ }
      const looked = (b?: Back) => b && b.since !== null && ms(b.since) >= ms(next.since) ? b : undefined;
      // Counts that are not from now would be told as if they were.
      const M4 = looked(mine), M1 = looked(other?.back && Math.abs(d.now() - ms(other.back.at)) < STALE_MS ? other.back : undefined);
      if (M4?.ready && M1?.ready || d.now() >= Math.max(ms(next.first) + LATE_MS, ms(next.seen) + LOOKS_MS)) try {
        const text = backLine(next.since, { M4, M1 }, d.now());
        if (!d.dryRun) d.post(inbox, `\n${text}\n`);
        posted.push(text);
        back!.told = next.since; back!.next = null;
      } catch (error) { trouble(error, "the inbox could not be written"); }
    }
    if (JSON.stringify(memory.back) !== before) save("memory", memory);
    return done();
  };
  if (!status.t3) {
    if (serving && off) leave({ t3: false, ready: true, woke: 0, waiting: 0, held: 0, heldUntil: null, unsure: 0, byHand: NOBODY });
    return finish();
  }

  /** Remember first. If this stops halfway, a thread waits for the next return instead of getting two messages. */
  const send = async (id: string, remember: () => void) => {
    const woken = { ...memory.woken }, continued = { ...memory.continued };
    remember();
    for (const list of [memory.woken, memory.continued]) for (const [key, w] of Object.entries(list))
      if (d.now() - Date.parse(w.at) > 2 * LOOK_BACK_MS) delete list[key];
    save("memory", memory);
    try { await d.send(id, MESSAGE); status.woke++; }
    catch (error) {
      if (!(error instanceof NotStarted)) return trouble(Error("t3 did not take a message"), "");
      // Nothing was sent for certain, so the thread keeps its turn.
      Object.assign(memory, { woken, continued }); save("memory", memory);
      trouble(Error("t3 could not be started"), "");
    }
  };
  try {
    // Each thread is looked at once more right before its message: somebody may have opened, snoozed or settled it.
    if (!d.dryRun) for (const { wake, thread } of cuts) if (wake && relaunch) {
      const again = look(relaunch, thread.id).find(v => v.thread.id === thread.id);
      if (again?.wake && again.thread.cutAt === thread.cutAt)
        await send(thread.id, () => { memory.continued[thread.id] = { at: iso(), relaunch: relaunch!.at }; });
    }
    if (!serving) return finish();
    const stopped = (only?: string, room?: number) => judge(d.threads(d.now() - LOOK_BACK_MS, only), serving, memory.woken, exclude, d.now(), room);
    // What the relaunch cut goes first, out of the same allowance.
    verdicts = stopped(undefined, BATCH - cuts.filter(v => v.wake).length);
    const waiting = verdicts.filter(v => v.since !== undefined).map(v => v.since!).sort();
    status.waiting = waiting.length;
    // Not from before the job could act, or the live check is red the moment a T3 that was closed starts again.
    if (waiting[0]) status.waitingSince = new Date(Math.max(Date.parse(waiting[0]), Date.parse(status.upSince!))).toISOString();
    const held = heldOf(verdicts), byHand = byHandOf(verdicts.map(v => v.thread), serving, d.now()), unsure = verdicts.filter(v => v.unsure).length;
    Object.assign(status, held, { unsure });
    status.byHand = verdicts.filter(v => needsPerson(v.thread, d.now())).length;
    if (!d.dryRun) for (const { wake, thread, since } of verdicts) if (wake) {
      const again = stopped(thread.id).find(v => v.thread.id === thread.id);
      if (again?.wake && again.since === since && again.thread.refusedAt === thread.refusedAt)
        await send(thread.id, () => { memory.woken[thread.id] = { at: iso(), since: since!, run: thread.run }; });
    }
    // `waiting` is from before the messages, so what a message did shows at the next look.
    leave({ t3: true, ready: !status.waiting, woke: wokenFor(since!, memory.woken), waiting: status.waiting, ...held, unsure, byHand });
  } catch (error) { trouble(error, "T3 state unreadable"); }
  return finish();
}

const SOURCE: Record<Source, string> = {
  owner: "the owner's", system: "made by T3 itself or imported into it", child: "delegated by a thread here", "remote child": "delegated by a thread on another Mac",
  agent: "launched by an agent here", "remote agent": "launched by an agent on another Mac",
  outside: "started with the t3 command line or another app", moved: "moved here from another Mac",
};
/** For a person: every candidate, who started it, what would happen to it and why. */
export function describe({ verdicts, cuts, status, posted }: Awaited<ReturnType<typeof pass>>) {
  const all = [...cuts, ...verdicts], wake = all.filter(v => v.wake).length;
  return [...posted.map(text => `POST   ${text}`),
    ...all.map(v => `${v.wake ? "WAKE " : "leave"}  ${v.thread.title || v.thread.id}  [${v.thread.project || "no project"}]  (${SOURCE[v.thread.source]})  ${v.reason}`),
    `${wake} to wake, ${all.length - wake} left alone, ${status.byHand} of them for a person to continue` +
    `${status.t3 ? "" : "; T3 does not run here"}${status.problem ? `; problem: ${status.problem}` : ""}`];
}
