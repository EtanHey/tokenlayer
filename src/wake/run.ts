import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Serving } from "../fable/serving";
import { parseServing } from "../fable/serving";
import { clockStart, readClocks } from "./clock-start";
import { backLine, dueTitles, heldOf, byHandOf, needsPerson, newestReturn, NOBODY, parseBack, SAME_MS, validKeys, wokenFor, type Back } from "./back";
import { BATCH, EXCLUDE, judge, planReturns, type Exclude, type Source, type Stopped, type Verdict, type Woken } from "./filter";
import { judgeCut, line, notice, parseSeen, sameServer, tally, type Continued, type Cut, type CutVerdict, type Interval, type OpenCuts, type Relaunch, type Seen, type Server } from "./relaunch";

export type Machine = "m1" | "m4";
/**
 * What the ratchet row reads on each Mac, and what the job logs. Counts and times only: no title, id, project or address.
 * The titles of the threads that need a person are in wake-back.json (see back.ts) and must not come here.
 */
export type Status = {
  version: 1; at: string;
  retryT3At?: string;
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
    (s.retryT3At === undefined || time(s.retryT3At)) &&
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
const UNSEEN_RESTART_MS = 6 * 3600_000;
const UNSEEN_REASON = "unseen restart more than six hours earlier";
/** The line about a return waits for both Macs, but goes out within 5 minutes of it: a look before that, as looks are 45 s apart. */
const LATE_MS = 4 * 60_000;
/** A Mac that slept through the return still gets a few looks before it tells. */
const LOOKS_MS = 2 * 60_000;
/** The controller writes about every 30 s. */
const STALE_MS = 3 * 60_000;
/** Passes further apart than this do not continue one problem: the Mac slept between them. */
const APART_MS = 5 * 60_000;

type Reading<T> = T | Promise<T>;
const SLOW = "T3 state too slow";
export type Deps = {
  now: () => number; machine: Machine;
  /** The job's own folder: wake.json (settings), wake-memory.json, wake-status.json, wake-relaunch.json and wake-back.json. */
  dir: string;
  /** Who runs T3 here; throws when that cannot be told. */
  server: () => Server | "off";
  serving: () => Promise<string>;
  threads: (since: number, only?: string) => Reading<Stopped[]>;
  cuts: (previous: number, startedAt: number, only?: string) => Reading<(Cut & { earlierRestart?: boolean; laterRestart?: boolean })[]>;
  outcome: (id: string, run: number) => Reading<"continued" | "ended" | "unconfirmed">;
  save: (path: string, text: string) => void;
  /** `t3 thread send`; throws when T3 did not take it, and NotStarted only when the program never ran. */
  send: (id: string, message: string) => Promise<void>;
  /** On the M4 only: the M1's wake-relaunch.json and, when it exists, wake-back.json, a line each, so that one Mac posts for both. */
  other?: () => Promise<string>;
  /** Add one line to the inbox, which must exist. */
  post: (inbox: string, text: string) => void;
  log?: (message: string) => void;
  dryRun?: boolean;
};
type Memory = {
  woken: Woken; continued: Continued; open?: OpenCuts;
  /** The last relaunch told, per Mac. */
  posted: Partial<Record<Machine, string | null>>;
  /** A warning was posted for this relaunch, but its counts are still owed. */
  warned?: Partial<Record<Machine, string>>;
  /** The last return told, and the one still to tell: its first end when it came and went, and when this Mac first saw it. */
  back?: { told: string | null; next: { since: string; first: string; seen: string } | null;
    promised?: Record<Machine, string[]> };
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
  const { woken, continued, posted, warned, back, open } = v ?? {}, next = back?.next;
  const validAttempt = (w: Continued[string] | Woken[string]) => w.outcome === undefined ||
    Number.isInteger(w.run) && (w.outcome === "unconfirmed" || w.outcome === "ended");
  const isMap = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (!isMap(woken) || !isMap(continued) || !isMap(posted) || back !== undefined && !((back.told === null || time(back.told)) &&
    (back.promised === undefined || isMap(back.promised) && validKeys(back.promised.m4) && validKeys(back.promised.m1)) &&
    (next === null || !!next && time(next.since) && time(next.first) && time(next.seen))) || !Object.values(woken).every(w => time(w?.at) && time(w?.since) && Number.isInteger(w.run)) ||
    !Object.values(continued).every(c => time(c?.at) && time(c?.relaunch) && (c.run === undefined || Number.isInteger(c.run))) ||
    !Object.values(woken).every(w => w.refusedAt === undefined || Number.isFinite(w.refusedAt)) ||
    !Object.values(continued).every(c => c.cutAt === undefined || Number.isFinite(c.cutAt)) ||
    ![...Object.values(woken), ...Object.values(continued)].every(validAttempt) || !Object.values(posted).every(p => p === null || time(p)) ||
    warned !== undefined && (!isMap(warned) || !Object.values(warned).every(time)) ||
    open !== undefined && (!isMap(open) ||
      !Object.values(open).every(c => time(c?.relaunch) && Number.isInteger(c.run) && Number.isFinite(c.cutAt))))
    throw Error("wake memory unreadable");
  return { woken, continued, posted, warned, back, open };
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
export async function pass(d: Deps): Promise<{ verdicts: Verdict[]; cuts: CutVerdict[]; status: Status; posted: string[]; unconfirmed: string[] }> {
  const path = (name: string) => join(d.dir, `wake-${name}.json`), iso = () => new Date(d.now()).toISOString();
  const status: Status = { version: 1, at: iso(), t3: false, problem: null, problemSince: null, waiting: 0, waitingSince: null, upSince: null, unsure: 0, held: 0, heldUntil: null, woke: 0, byHand: 0 };
  let last: Partial<Status> | undefined;
  try { last = read(path("status")) as Partial<Status>; } catch { /* Starts over. */ }
  /** The pass before this one, unless the Mac slept or the job did not run in between. */
  const before = last && time(last.at) && Math.abs(d.now() - Date.parse(last.at!)) < APART_MS ? last : undefined;
  let ongoingProblemSince = before?.problemSince;
  // This deadline outlives the five-minute continuity window and unrelated problems.
  if (last?.retryT3At && Date.parse(last.retryT3At) > d.now()) {
    status.retryT3At = last.retryT3At;
    status.problem = SLOW;
    ongoingProblemSince = last.problemSince;
  }
  async function state<T>(read: () => Reading<T>): Promise<T> {
    if (status.retryT3At) throw Error(SLOW);
    try { return await read(); }
    catch (error) {
      if (error instanceof Error && error.message === SLOW) {
        status.problem = SLOW;
        status.retryT3At = new Date(d.now() + 10 * 60_000).toISOString();
      }
      throw error;
    }
  }
  status.upSince = before?.upSince ?? status.at;
  let verdicts: Verdict[] = [], cuts: CutVerdict[] = [];
  const posted: string[] = [];
  const trouble = (error: unknown, otherwise: string) =>
    { status.problem ??= error instanceof Error && KNOWN.test(error.message) ? error.message : otherwise; };
  const save = (name: string, value: object) => { if (!d.dryRun) d.save(path(name), JSON.stringify(value) + "\n"); };
  let memory: Memory = { woken: {}, continued: {}, posted: {} };
  // Keep the duplicate guard forever. Only investigate attempts within the original scan window.
  const unresolved = () => [...Object.entries(memory.woken), ...Object.entries(memory.continued)].filter(([, attempt]) => {
    if (attempt.outcome !== "unconfirmed") return false;
    const active = "relaunch" in attempt
      ? d.now() - (attempt.cutAt ?? Date.parse(attempt.relaunch)) < RELAUNCH_MS
      : d.now() - (attempt.refusedAt ?? Date.parse(attempt.at)) <= LOOK_BACK_MS;
    if (!active && ongoingProblemSince === attempt.at) ongoingProblemSince = null;
    return active;
  });
  const done = () => {
    const pending = unresolved(), first = pending.map(([, attempt]) => attempt.at).sort()[0];
    if (first) {
      status.problem ??= "t3 did not take a message";
      status.problemSince = first;
    } else if (status.problem) status.problemSince = ongoingProblemSince ?? status.at;
    save("status", status);
    return { verdicts, cuts, status, posted, unconfirmed: pending.map(([id]) => id) };
  };

  let config: ReturnType<typeof readConfig>;
  try { config = readConfig(join(d.dir, "wake.json")); }
  catch (error) { trouble(error, "wake config unreadable"); return done(); }
  if (d.machine === "m4" && config.inbox) {
    const warn = (message: string) => { if (!d.dryRun) d.log?.("wake: " + message); };
    let problem = "usage.json could not be read";
    try {
      const usage = read(join(d.dir, "usage.json"));
      problem = "wake-clocks.json could not be read";
      const previous = readClocks(read(path("clocks")));
      problem = "usage.json has no readable usage";
      const clocks = clockStart(usage, previous, d.now());
      for (const [key, text] of clocks.due) {
        try {
          if (!d.dryRun) d.post(config.inbox, `\n${text}\n`);
          posted.push(text);
        } catch {
          clocks.memory[key] = previous[key]!;
          warn("clock notice could not be posted");
        }
      }
      problem = "wake-clocks.json could not be saved";
      if (JSON.stringify(previous) !== JSON.stringify(clocks.memory)) save("clocks", clocks.memory);
    } catch { warn(problem); }
  }
  try { memory = readMemory(path("memory")); }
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
  const reconcile = async () => {
    let changed = false;
    for (const [id, attempt] of unresolved()) {
      let result: Awaited<ReturnType<Deps["outcome"]>>;
      try { result = await state(() => d.outcome(id, attempt.run!)); }
      catch (error) { trouble(error, "T3 state unreadable"); continue; }
      if (result === "unconfirmed") continue;
      // The previous clock belonged to this send. A different problem cannot inherit it.
      if (ongoingProblemSince === attempt.at) ongoingProblemSince = null;
      attempt.outcome = result === "ended" ? "ended" : undefined;
      changed = true;
    }
    if (changed) save("memory", memory);
  };
  const recent = (at: string) => d.now() - Date.parse(at) < RELAUNCH_MS;
  const failed: Interval[] = [];
  let returns: ReturnType<typeof planReturns> | undefined;
  const staleLegacy = new Map<string, OpenCuts[string]>();
  const look = async (r: Relaunch, only?: string, pending: Interval[] = []) => {
    const current = await state(() => d.cuts(Date.parse(r.previous), Date.parse(r.at), only));
    const open: OpenCuts = { ...memory.open };
    const reports: CutVerdict[] = [];
    const report = (thread: Cut) => reports.push({ thread, relaunch: r.at, kind: "left", wake: false, reason: UNSEEN_REASON });
    const reportOnly = (t: Cut & { earlierRestart?: boolean }, interval: Interval) => {
      // Measure at the detecting boot, even if the first successful poll is much later.
      if (!t.earlierRestart || Date.parse(interval.at) - t.cutAt <= UNSEEN_RESTART_MS) return false;
      const known = open[t.id];
      if (known?.run === t.run) {
        // Older versions used the cut time as a stand-in for an unseen boot.
        if (Date.parse(known.relaunch) !== t.cutAt) return false;
        delete open[t.id];
      }
      report(t);
      return true;
    };
    for (const interval of pending) try {
      for (const t of await state(() => d.cuts(Date.parse(interval.previous), Date.parse(interval.at)))) {
        // A run begun on this boot and recovered by a later one belongs to the next
        // interval, even when that scan is still unreadable.
        if (t.laterRestart || current.some(c => c.id === t.id) || reportOnly(t, interval)) continue;
        const known = open[t.id];
        if (known?.run === t.run && Date.parse(known.relaunch) > Date.parse(interval.at)) continue;
        if (d.now() - t.cutAt < RELAUNCH_MS)
          open[t.id] = { run: t.run, cutAt: t.cutAt, relaunch: interval.at };
      }
    } catch (error) {
      trouble(error, "T3 state unreadable");
      failed.push(interval);
    }
    const eligible = current.filter(t => !reportOnly(t, r));
    // A wider scan can only refresh known turns. It must never nominate another one for a message.
    const older = new Map([...staleLegacy, ...Object.entries(open)].filter(([id, c]) =>
      (!only || id === only) && c.relaunch !== r.at && recent(c.relaunch)));
    const candidates = new Map<string, Cut>();
    if (older.size) {
      const from = Math.min(...Array.from(older.values(), c => c.cutAt));
      const refresh = async (since: number, id?: string) => {
        for (const t of await state(() => d.cuts(since, since, id))) {
          if (older.get(t.id)?.run !== t.run) continue;
          if (staleLegacy.get(t.id)?.run === t.run) report(t);
          else candidates.set(t.id, t);
        }
      };
      try { await refresh(from, only); }
      catch (error) {
        trouble(error, "T3 state unreadable");
        // A broken row in the wider scan must not hide the other known turns.
        if (!only) for (const [id, c] of older) try { await refresh(c.cutAt, id); }
        catch { /* Keep the missing turn open for the next pass. */ }
      }
    }
    for (const t of eligible) {
      // We know when recovery cut the run, but never saw that server's start. Keep any recorded interval.
      if (t.earlierRestart && open[t.id]?.run !== t.run)
        open[t.id] = { run: t.run, cutAt: t.cutAt, relaunch: new Date(t.cutAt).toISOString() };
      candidates.set(t.id, t);
    }
    const active = [...candidates.values()].filter(t => d.now() - t.cutAt < RELAUNCH_MS);
    return { open, reports, verdicts: judgeCut(active, r.at, serving, memory.continued, exclude, d.now(), open, returns?.recent) };
  };
  let server: Server | "off" = "off";
  try {
    server = d.server();
    off = server === "off"; status.t3 = !off; if (off) status.upSince = null;
    let before: Seen | undefined, unreadable = false;
    try { before = parseSeen(readFileSync(path("relaunch"), "utf8")); }
    catch (error) {
      // Only a missing record is a first look. Keep a damaged record and its open turns for repair.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        unreadable = true;
        trouble(Error("relaunch record unreadable"), "");
      }
    }
    let seen = before;
    if (!unreadable && server !== "off") seen = notice(before, server).seen;
    relaunch = seen?.relaunch ?? null; known = seen !== undefined;
    if (status.t3) {
      // A failed scan (or an upgrade without an open list) leaves the old interval to replay.
      const pending = [...(before?.pending ?? [])];
      const prior = before?.relaunch;
      if (prior && prior.at !== relaunch?.at) {
        if (prior.unreadable || !memory.open) pending.push({ previous: prior.previous, at: prior.at });
        else {
          // A cut-time placeholder inside the last interval was first seen at its end.
          // Drop stale ones before a failed scan can overwrite that interval. Refresh only to report.
          const from = Date.parse(prior.previous), detected = Date.parse(prior.at);
          for (const [id, c] of Object.entries(memory.open)) {
            if (c.cutAt <= from || detected - c.cutAt <= UNSEEN_RESTART_MS || Date.parse(c.relaunch) !== c.cutAt) continue;
            staleLegacy.set(id, c);
            delete memory.open[id];
          }
          if (staleLegacy.size) save("memory", memory);
        }
      }
      const retry = pending.filter(i => recent(i.at));
      try {
        await reconcile();
        if (serving) try {
          returns = planReturns(await state(() => d.threads(d.now() - LOOK_BACK_MS)), serving, memory.woken, exclude, d.now());
        } catch (error) { trouble(error, "T3 state unreadable"); }
        if (seen && relaunch && recent(relaunch.at)) {
          const scan = await look(relaunch, undefined, retry);
          cuts = scan.verdicts;
          // A replay can find a turn even when neither refresh can read it again.
          const open: OpenCuts = Object.fromEntries(Object.entries(scan.open).filter(([, c]) =>
            recent(c.relaunch) && d.now() - c.cutAt < RELAUNCH_MS));
          for (const { thread: t, kind, relaunch } of cuts) {
            if (kind !== "continued" && t.latest && !t.stopped && !t.archived && !t.settled && !t.over && !t.asked)
              open[t.id] = { run: t.run, cutAt: t.cutAt, relaunch };
            else delete open[t.id];
          }
          if (JSON.stringify(open) !== JSON.stringify(memory.open)) { memory.open = open; save("memory", memory); }
          // Include stale cuts in the inbox tally only after saving the retry list.
          cuts.push(...scan.reports);
          const at = relaunch.at;
          relaunch = tally(relaunch, cuts.filter(v => v.relaunch === at));
          // Replayed report-only cuts disappear with pending. Until told (the M1
          // never sees the post), keep their count without adding repeated scans.
          if (prior?.at === at && memory.posted[d.machine] !== at) {
            const owed = prior.why[UNSEEN_REASON] ?? 0, missing = owed - (relaunch.why[UNSEEN_REASON] ?? 0);
            if (missing > 0) {
              relaunch.cut += missing;
              relaunch.left += missing;
              relaunch.why[UNSEEN_REASON] = owed;
            }
          }
          // Keep temporary exclusions for retry, but count only due or unseen cuts.
          const left = new Set(cuts.filter(v => v.kind === "left").map(v => v.thread.id));
          relaunch.olderOpen = Object.entries(open).filter(([id, c]) => c.relaunch !== at && !left.has(id)).length;
          seen = { version: 1, server: seen.server, relaunch };
          // A partial tally would consume the one inbox post before the missing cuts can be reported.
          if (failed.length) { relaunch.unreadable = true; seen.pending = retry; }
        } else if (memory.open && Object.keys(memory.open).length && relaunch) {
          memory.open = {}; save("memory", memory);
        }
      } catch (error) {
        cuts = []; trouble(error, "T3 state unreadable");
        if (seen && relaunch) {
          relaunch = { ...relaunch, unreadable: true };
          seen = { ...seen, relaunch, pending: retry };
        }
      }
    }
    if (seen && JSON.stringify(seen) !== JSON.stringify(before)) save("relaunch", seen);
  } catch (error) { trouble(error, "T3 server file unreadable"); }

  // The M4 tells about both Macs. The first look at a Mac only remembers.
  const { inbox } = config;
  if (d.other && !inbox) trouble(Error("the inbox is not named in wake.json"), "");
  if (d.other && inbox) for (const [machine, r, ok] of [[d.machine, relaunch, known], ["m1", other?.relaunch ?? null, other !== undefined]] as const) {
    const last = memory.posted[machine];
    if (!ok || last === (r?.at ?? null) || r?.unreadable && memory.warned?.[machine] === r.at) continue;
    if (r && last !== undefined) try {
      const text = line(machine, r, d.now());
      // Told first, remembered after: twice is better than never.
      if (!d.dryRun) d.post(inbox, `\n${text}\n`);
      posted.push(text);
    } catch (error) { trouble(error, "the inbox could not be written"); continue; }
    if (r?.unreadable && last !== undefined) (memory.warned ??= {})[machine] = r.at;
    else {
      memory.posted[machine] = r?.at ?? null;
      if (memory.warned) delete memory.warned[machine];
    }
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
    const remote = other?.back && Math.abs(d.now() - ms(other.back.at)) < STALE_MS ? other.back : undefined;
    // Gone again before it was told: then the next return is the one to tell.
    if (next && (!serving || serving.outages.some(o => o.since === next.since && serving.models[o.model]?.serves))) {
      if (!mine) try { mine = existsSync(path("back")) ? parseBack(readFileSync(path("back"), "utf8")) : undefined; } catch { /* Then the line says so. */ } // read-failure: The notification marks unavailable counts as unknown.
      const looked = (b?: Back) => b && b.since !== null && ms(b.since) >= ms(next.since) ? b : undefined;
      // Counts that are not from now would be told as if they were.
      const M4 = looked(mine), M1 = looked(remote);
      if (M4?.ready && M1?.ready || d.now() >= Math.max(ms(next.first) + LATE_MS, ms(next.seen) + LOOKS_MS)) try {
        const text = backLine(next.since, { M4, M1 }, d.now());
        if (!d.dryRun) d.post(inbox, `\n${text}\n`);
        posted.push(text);
        back!.told = next.since; back!.next = null;
        back!.promised = {
          m4: M4 ? M4.byHand.parkedKeys ?? [] : back!.promised?.m4 ?? [],
          m1: M1 ? M1.byHand.parkedKeys ?? [] : back!.promised?.m1 ?? [],
        };
      } catch (error) { trouble(error, "the inbox could not be written"); }
    } else if (!next && back?.promised && back.told && since !== undefined && d.now() - ms(back.told) >= SAME_MS) {
      // Use fresh observations of this return only. A distinct return gets its own ordinary line instead.
      const M4 = mine?.since === since ? mine : undefined, M1 = remote?.since === since ? remote : undefined;
      const local = dueTitles(M4, back.promised.m4), peer = dueTitles(M1, back.promised.m1);
      if (local.record || peer.record) try {
        const text = backLine(null, { M4: local.record, M1: peer.record }, d.now());
        if (!d.dryRun) d.post(inbox, `\n${text}\n`);
        posted.push(text);
        back.promised = { m4: local.remaining, m1: peer.remaining };
      } catch (error) { trouble(error, "the inbox could not be written"); }
    }
    if (JSON.stringify(memory.back) !== before) save("memory", memory);
    return done();
  };
  if (!status.t3) {
    if (serving && off) leave({ t3: false, ready: true, woke: 0, waiting: 0, held: 0, heldUntil: null, unsure: 0, byHand: NOBODY });
    return finish();
  }

  // A send can take long enough for T3 to restart. Leave the new server to the next pass.
  const stillRunning = () => {
    try {
      const current = d.server();
      return server !== "off" && current !== "off" && sameServer(server, current);
    } catch (error) {
      trouble(error, "T3 server file unreadable");
      return false;
    }
  };
  /** Save the uncertainty first so even process death after delivery cannot trigger a duplicate. */
  const send = async (id: string, remember: () => Continued[string] | Woken[string]) => {
    const woken = { ...memory.woken }, continued = { ...memory.continued };
    const attempt = remember();
    attempt.outcome = "unconfirmed";
    for (const list of [memory.woken, memory.continued]) for (const [key, w] of Object.entries(list))
      if (w.outcome !== "unconfirmed" && d.now() - Date.parse(w.at) > 2 * LOOK_BACK_MS) delete list[key];
    save("memory", memory);
    try { await d.send(id, MESSAGE); }
    catch (error) {
      if (!(error instanceof NotStarted)) return reconcile();
      // Nothing was sent for certain, so the thread keeps its turn.
      Object.assign(memory, { woken, continued }); save("memory", memory);
      return trouble(Error("t3 could not be started"), "");
    }
    delete attempt.outcome;
    if ("relaunch" in attempt && memory.open) delete memory.open[id];
    save("memory", memory);
    status.woke++;
  };
  try {
    // Each thread is looked at once more right before its message: somebody may have opened, snoozed or settled it.
    if (!d.dryRun) for (const { wake, thread } of cuts) if (wake && relaunch) {
      const again = (await look(relaunch, thread.id)).verdicts.find(v => v.thread.id === thread.id);
      if (again?.wake && again.thread.run === thread.run && again.thread.cutAt === thread.cutAt) {
        if (!stillRunning()) return finish();
        await send(thread.id, () => memory.continued[thread.id] = { at: iso(), relaunch: again.relaunch, run: thread.run, cutAt: thread.cutAt });
      }
    }
    if (!serving || !returns) return finish();
    // What the relaunch cut goes first, out of the same allowance.
    verdicts = returns.select(BATCH - cuts.filter(v => v.wake).length);
    const waiting = verdicts.filter(v => v.since !== undefined).map(v => v.since!).sort();
    // The failed wake already supplies the waiting time for the cuts it holds.
    status.waiting = waiting.length + cuts.filter(v => v.waitsForReturn).length;
    // Not from before the job could act, or the live check is red the moment a T3 that was closed starts again.
    if (waiting[0]) status.waitingSince = new Date(Math.max(Date.parse(waiting[0]), Date.parse(status.upSince!))).toISOString();
    const held = heldOf(verdicts), byHand = byHandOf(verdicts.map(v => v.thread), serving, d.now()), unsure = verdicts.filter(v => v.unsure).length;
    Object.assign(status, held, { unsure });
    status.byHand = verdicts.filter(v => needsPerson(v.thread, d.now())).length;
    const checking: string[] = [];
    if (!d.dryRun) for (const { wake, thread, since } of verdicts) if (wake) {
      checking.push(thread.id); // Include earlier wakes in this batch in case one already failed.
      const fresh: Stopped[] = [];
      for (const id of checking) fresh.push(...await state(() => d.threads(d.now() - LOOK_BACK_MS, id)));
      const again = judge(fresh, serving, memory.woken, exclude, d.now()).find(v => v.thread.id === thread.id);
      if (again?.wake && again.since === since && again.thread.refusedAt === thread.refusedAt) {
        if (!stillRunning()) return finish();
        await send(thread.id, () => memory.woken[thread.id] = { at: iso(), since: since!, run: thread.run, refusedAt: thread.refusedAt });
      }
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
export function describe({ verdicts, cuts, status, posted, unconfirmed }: Awaited<ReturnType<typeof pass>>) {
  const all = [...cuts, ...verdicts], wake = all.filter(v => v.wake).length;
  return [...posted.map(text => `POST   ${text}`),
    ...unconfirmed.map(id => `Unconfirmed send for thread ${id}`),
    ...all.map(v => `${v.wake ? "WAKE " : "leave"}  ${unconfirmed.includes(v.thread.id) ? v.thread.id : v.thread.title || v.thread.id}  [${v.thread.project || "no project"}]  (${SOURCE[v.thread.source]})  ${v.reason}`),
    `${wake} to wake, ${all.length - wake} left alone, ${status.byHand} of them for a person to continue` +
    `${status.t3 ? "" : "; T3 does not run here"}${status.problem ? `; problem: ${status.problem}` : ""}`];
}
