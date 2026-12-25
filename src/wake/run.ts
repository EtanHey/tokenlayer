import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Serving } from "../fable/serving";
import { parseServing } from "../fable/serving";
import { backLine, newestReturn, parseStatus, SAME_MS } from "./back";
import { EXCLUDE, judge, type Exclude, type Stopped, type Verdict, type Woken } from "./filter";
import { judgeCut, line, notice, parseSeen, tally, type Continued, type Cut, type CutVerdict, type Relaunch, type Seen, type Server } from "./relaunch";

export type Machine = "m1" | "m4";
/** What the ratchet row reads, on each Mac. Counts and times only: no title, id, project or address. */
export type Status = {
  version: 1; at: string;
  /** Does T3 run here? When it does not, nothing here can be continued or judged. */
  t3: boolean;
  /** What this pass could not read or do, and since when passes have had a problem; null when there was none. */
  problem: string | null; problemSince: string | null;
  /** Agents' threads whose model is served again but which are still stopped, and since when the longest has been. */
  waiting: number; waitingSince: string | null;
  /** Delegated children that have their message but that T3 itself holds, and until when at the latest (null: not known). Not in `waiting`. */
  held: number; heldUntil: string | null;
  /** Threads continued in this pass, after a return or after a relaunch. */
  woke: number;
  /** The owner's own threads the hub's refusal stopped. Never touched; the "account is back" line says how many. */
  ownerStopped: number;
  /** The newest return this job sent messages for, how many, and whether there is nothing more to wait for before telling. */
  back: { since: string; woke: number; ready: boolean } | null;
};
export const MESSAGE = "Continue where you left off.";
/** Matches how long the controller keeps an ended outage. */
export const LOOK_BACK_MS = 48 * 3600_000;
/** The controller writes about every 30 s. */
const STALE_MS = 3 * 60_000;
/** Passes further apart than this do not continue one problem: the Mac slept between them. */
const APART_MS = 5 * 60_000;

export type Deps = {
  now: () => number; machine: Machine;
  /** The job's own folder: wake.json (settings), wake-memory.json, wake-status.json and wake-relaunch.json. */
  dir: string;
  /** Who runs T3 here; throws when that cannot be told. */
  server: () => Server | "off";
  serving: () => Promise<string>;
  threads: (since: number, only?: string) => Stopped[];
  cuts: (previous: number, startedAt: number, only?: string) => Cut[];
  save: (path: string, text: string) => void;
  /** `t3 thread send`; throws when T3 did not take it. */
  send: (id: string, message: string) => Promise<void>;
  /** On the M4 only: the M1's wake-relaunch.json and wake-status.json, a line each, so that one Mac posts for both. */
  other?: () => Promise<string>;
  /** Add one line to the inbox, which must exist. */
  post: (inbox: string, text: string) => void;
  dryRun?: boolean;
};
/** `posted`: the last relaunch told per Mac. `told`: the last return. */
type Memory = { woken: Woken; continued: Continued; posted: Partial<Record<Machine, string | null>>; told: Partial<Record<Machine, string>> };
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
  if (v === undefined) return { woken: {}, continued: {}, posted: {}, told: {} };
  const { woken, continued, posted, told } = v ?? {};
  if (!woken || !continued || !posted || !told || !Object.values(told).every(time) || !Object.values(woken).every(w => time(w?.at) && time(w?.since)) ||
    !Object.values(continued).every(c => time(c?.at) && time(c?.relaunch)) || !Object.values(posted).every(p => p === null || time(p)))
    throw Error("wake memory unreadable");
  return { woken, continued, posted, told };
}
async function readServing(d: Deps): Promise<Serving> {
  let serving: Serving;
  try { serving = parseServing(await d.serving()); } catch { throw Error("which models are served: unreadable"); }
  if (Math.abs(d.now() - Date.parse(serving.at)) > STALE_MS) throw Error("which models are served: too old");
  return serving;
}
const KNOWN = /^(?:wake (?:config|memory)|which models are served|T3 (?:state|server)|relaunch record|the inbox|t3 did not)\b/;

/**
 * One pass. A relaunch of T3 is noticed and told even when nobody knows which accounts serve; a message is sent only
 * when everything its thread depends on could be read.
 */
export async function pass(d: Deps): Promise<{ verdicts: Verdict[]; cuts: CutVerdict[]; status: Status; posted: string[] }> {
  const path = (name: string) => join(d.dir, `wake-${name}.json`), iso = () => new Date(d.now()).toISOString();
  const status: Status = { version: 1, at: iso(), t3: false, problem: null, problemSince: null, waiting: 0, waitingSince: null, held: 0, heldUntil: null, woke: 0, ownerStopped: 0, back: null };
  let verdicts: Verdict[] = [], cuts: CutVerdict[] = [];
  const posted: string[] = [];
  const trouble = (error: unknown, otherwise: string) =>
    { status.problem ??= error instanceof Error && KNOWN.test(error.message) ? error.message : otherwise; };
  const save = (name: string, value: object) => { if (!d.dryRun) d.save(path(name), JSON.stringify(value) + "\n"); };
  const done = () => {
    if (status.problem) {
      let before: Partial<Status> | undefined;
      try { before = read(path("status")) as Partial<Status>; } catch { /* Starts over. */ }
      status.problemSince = before?.problemSince && time(before.at) && d.now() - Date.parse(before.at!) < APART_MS ? before.problemSince : status.at;
    }
    save("status", status);
    return { verdicts, cuts, status, posted };
  };

  let config: ReturnType<typeof readConfig>, memory: Memory;
  try { config = readConfig(join(d.dir, "wake.json")); memory = readMemory(path("memory")); }
  catch (error) { trouble(error, "wake memory unreadable"); return done(); }
  const { exclude } = config;
  const [serving, other] = await Promise.all([
    readServing(d).catch(error => { trouble(error, ""); return undefined; }),
    d.other?.().then(text => { const [seen, state] = text.trim().split("\n"); return { ...parseSeen(seen!), status: state ? parseStatus(state) : undefined }; }).catch(() => { trouble(Error("relaunch record of the M1 unreadable"), ""); return undefined; }),
  ]);

  // Did T3 start anew here?
  let relaunch: Relaunch | null = null, known = false;
  const look = (r: Relaunch, only?: string) =>
    judgeCut(d.cuts(Date.parse(r.previous), Date.parse(r.at), only), r.at, serving, memory.continued, exclude, d.now());
  try {
    const server = d.server();
    status.t3 = server !== "off";
    let before: Seen | undefined;
    try { before = existsSync(path("relaunch")) ? parseSeen(readFileSync(path("relaunch"), "utf8")) : undefined; }
    catch (error) { trouble(Error("relaunch record unreadable"), ""); }
    let seen = before;
    if (server !== "off") seen = notice(before, server).seen;
    relaunch = seen?.relaunch ?? null; known = seen !== undefined;
    if (seen && relaunch && status.t3 && d.now() - Date.parse(relaunch.at) < LOOK_BACK_MS) {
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
  /** Once per return and Mac, and only when this job sent something for it. */
  const tellBack = (machine: Machine, s: Status) => {
    const last = memory.told[machine];
    if (!d.other || !inbox || !s.back?.ready || last && Date.parse(s.back.since) - Date.parse(last) < SAME_MS) return;
    try {
      const text = backLine(machine, s, d.now());
      if (!d.dryRun) d.post(inbox, `\n${text}\n`);
      posted.push(text);
    } catch (error) { trouble(error, "the inbox could not be written"); return; }
    memory.told[machine] = s.back.since;
    save("memory", memory);
  };
  // Counts that are not from now would be told as if they were.
  if (other?.status && Math.abs(d.now() - Date.parse(other.status.at)) < STALE_MS) tellBack("m1", other.status);
  if (!status.t3) return done();

  /** Remember first. If this stops halfway, a thread waits for the next return instead of getting two messages. */
  const send = async (id: string, remember: () => void) => {
    remember();
    for (const list of [memory.woken, memory.continued]) for (const [key, w] of Object.entries(list))
      if (d.now() - Date.parse(w.at) > 2 * LOOK_BACK_MS) delete list[key];
    save("memory", memory);
    try { await d.send(id, MESSAGE); status.woke++; } catch { trouble(Error("t3 did not take a message"), ""); }
  };
  try {
    // Each thread is looked at once more right before its message: somebody may have opened, snoozed or settled it.
    if (!d.dryRun) for (const { wake, thread } of cuts) if (wake && relaunch) {
      const again = look(relaunch, thread.id).find(v => v.thread.id === thread.id);
      if (again?.wake && again.thread.cutAt === thread.cutAt)
        await send(thread.id, () => { memory.continued[thread.id] = { at: iso(), relaunch: relaunch!.at }; });
    }
    if (!serving) return done();
    const stopped = (only?: string) => judge(d.threads(d.now() - LOOK_BACK_MS, only), serving, memory.woken, exclude, d.now());
    verdicts = stopped();
    const waiting = verdicts.filter(v => v.since !== undefined).map(v => v.since!).sort();
    status.waiting = waiting.length; status.waitingSince = waiting[0] ?? null;
    const held = verdicts.filter(v => v.heldUntil !== undefined).map(v => v.heldUntil!);
    status.held = held.length; status.heldUntil = held.length && !held.includes(null!) ? new Date(Math.max(...held)).toISOString() : null;
    status.ownerStopped =verdicts.filter(v => v.thread.createdBy === "user" && v.thread.latest && !v.thread.settled && !v.thread.archived).length;
    if (!d.dryRun) for (const { wake, thread, since } of verdicts) if (wake) {
      const again = stopped(thread.id).find(v => v.thread.id === thread.id);
      if (again?.wake && again.since === since && again.thread.refusedAt === thread.refusedAt)
        await send(thread.id, () => { memory.woken[thread.id] = { at: iso(), since: since! }; });
    }
    status.back = newestReturn(memory.woken, status.waiting, d.now());
    tellBack(d.machine, status);
  } catch (error) { trouble(error, "T3 state unreadable"); }
  return done();
}

/** For a person: every candidate, what would happen to it and why. */
export function describe({ verdicts, cuts, status, posted }: Awaited<ReturnType<typeof pass>>) {
  const all = [...cuts, ...verdicts], wake = all.filter(v => v.wake).length;
  return [...posted.map(text => `POST   ${text}`),
    ...all.map(v => `${v.wake ? "WAKE " : "leave"}  ${v.thread.title || v.thread.id}  [${v.thread.project || "no project"}]  ${v.reason}`),
    `${wake} to wake, ${all.length - wake} left alone, ${status.ownerStopped} of the owner's own threads stopped` +
    `${status.t3 ? "" : "; T3 does not run here"}${status.problem ? `; problem: ${status.problem}` : ""}`];
}
