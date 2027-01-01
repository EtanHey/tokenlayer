import { existsSync, readFileSync, statSync } from "node:fs";
import type { Serving } from "../fable/serving";
import { BATCH, blocked, RECENT_REFUSAL, type Exclude, type Thread } from "./filter";

/** Who runs T3's server on this Mac. T3's file holds more; nothing else of it is kept or printed. */
export type Server = { pid: number; startedAt: string };
/** A thread whose turn T3's own restart cut. */
export type Cut = Thread & {
  run: number; latest: boolean; cutAt: number;
  /** T3 went on with it itself. */
  byT3: boolean;
  /** The cut turn was already T3's continuation of an earlier cut. */
  continuation: boolean;
  /** Somebody asked for this turn, or for the parent's turn that delegated it, to stop. */
  stopped: boolean;
  /** The agent's part was finished before the cut. */
  over: boolean;
  /** It was waiting for a person's answer. */
  asked: boolean;
};
export type CutVerdict = { thread: Cut; relaunch: string; kind: "continued" | "due" | "left"; wake: boolean; reason: string; waitsForReturn?: true };
/** What the last relaunch did here. Counts and times only: the other Mac reads this file. */
export type Relaunch = { at: string; previous: string; cut: number; continued: number; due: number; left: number; why: Record<string, number>; olderOpen?: number; unreadable?: boolean };
export type Interval = Pick<Relaunch, "previous" | "at">;
export type Seen = { version: 1; server: Server; relaunch: Relaunch | null; pending?: Interval[] };
/** Only the latest run of a thread can still need a message. Never put these ids in the shared relaunch record. */
export type OpenCuts = Record<string, { run: number; cutAt: number; relaunch: string }>;
/** Older records have no run number and identify the cut by relaunch alone. */
export type Continued = Record<string, { at: string; relaunch: string; run?: number; cutAt?: number; outcome?: "unconfirmed" | "ended" }>;

/** T3 continues cut turns itself, and tries a failed start again after one and after three more minutes. */
export const WAIT_MS = 5 * 60_000;
/** Cut twice within this time: something in the turn may be what takes the server down. */
const AGAIN_MS = 3600_000;

const valid = (v: unknown): v is Server => !!v && typeof v === "object" && Number.isInteger((v as Server).pid) && (v as Server).pid > 0 &&
  typeof (v as Server).startedAt === "string" && Number.isFinite(Date.parse((v as Server).startedAt));
export function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as { code?: string }).code === "EPERM"; }
}
/**
 * The server that runs now; "off" when none does; throws when that cannot be told. T3 removes the file when it shuts down
 * and leaves it behind when it is killed. Without the file, a state file still being written says that T3 runs after all.
 */
export function readServer(path: string, state: string, now: number, isAlive = alive): Server | "off" {
  if (!existsSync(path)) {
    const wal = statSync(state + "-wal", { throwIfNoEntry: false });
    if (wal && now - wal.mtimeMs < 60_000) throw Error("T3 server file missing");
    return "off";
  }
  let v: unknown;
  try { v = JSON.parse(readFileSync(path, "utf8")); } catch { /* Refused below. */ } // read-failure: Validation below refuses the unknown server.
  if (!valid(v)) throw Error("T3 server file unreadable");
  return isAlive(v.pid) ? { pid: v.pid, startedAt: v.startedAt } : "off";
}

export const sameServer = (a: Server, b: Server) => a.pid === b.pid && a.startedAt === b.startedAt;
const NONE = { cut: 0, continued: 0, due: 0, left: 0, why: {} };
/** Remember who runs. The first look ever is no relaunch; the same server seen again is none either. */
export function notice(seen: Seen | undefined, server: Server): { seen: Seen; fresh: boolean } {
  if (!seen) return { seen: { version: 1, server, relaunch: null }, fresh: false };
  if (sameServer(seen.server, server)) return { seen, fresh: false };
  return { seen: { version: 1, server, relaunch: { at: server.startedAt, previous: seen.server.startedAt, ...NONE } }, fresh: true };
}
export function parseSeen(text: string): Seen {
  const v = JSON.parse(text) as Seen, r = v?.relaunch;
  const time = (x: unknown) => typeof x === "string" && Number.isFinite(Date.parse(x));
  if (v?.version !== 1 || !valid(v.server) || r === undefined || r !== null && !(time(r.at) && time(r.previous) &&
    [r.cut, r.continued, r.due, r.left, r.olderOpen === undefined ? 0 : r.olderOpen].every(n => Number.isInteger(n) && n >= 0) &&
    (r.unreadable === undefined || typeof r.unreadable === "boolean") && !!r.why && Object.values(r.why).every(Number.isInteger)) ||
    v.pending !== undefined && !(Array.isArray(v.pending) && v.pending.every(i => time(i?.previous) && time(i?.at))))
    throw Error("relaunch record unreadable");
  return v;
}

/** What becomes of each cut thread. "due" ones get the continue line once T3 has had its time and an account serves. */
export function judgeCut(threads: Cut[], current: string, serving: Serving | undefined, continued: Continued, exclude: Exclude[], now: number, open: OpenCuts,
  recentRefusals: ReadonlySet<string> | undefined): CutVerdict[] {
  let room = BATCH;
  return threads.map((thread): CutVerdict => {
    const prior = open[thread.id], relaunch = prior?.run === thread.run ? prior.relaunch : current;
    const say = (kind: CutVerdict["kind"], reason: string): CutVerdict => ({ thread, relaunch, kind, wake: false, reason });
    const last = continued[thread.id];
    if (thread.byT3) return say("continued", "T3 continued it itself");
    if (last && (last.run === undefined ? last.relaunch === relaunch : last.run === thread.run)) {
      if (last.outcome === "unconfirmed") return say("left", "continuation unconfirmed");
      if (last.outcome === "ended") return say("left", "somebody ended it");
      return say("continued", "continued by this job after this relaunch");
    }
    const no = blocked(thread, exclude);
    if (no) return say("left", no);
    if (thread.stopped) return say("left", "somebody stopped it");
    if (!thread.latest) return say("left", "running again, or has gone on since");
    if (thread.snoozedUntil !== null && thread.snoozedUntil > now) return say("left", "snoozed");
    if (thread.over) return say("left", "its turn was finished");
    if (thread.asked) return say("left", "it was waiting for a person's answer");
    if (thread.continuation || last && thread.cutAt - Date.parse(last.at) < AGAIN_MS) return say("left", "cut again soon after it was continued");
    // Each new server gets its own chance to resume even a cut from an older restart.
    if (now < Math.max(Date.parse(relaunch), Date.parse(current)) + WAIT_MS) return say("due", "T3 may still continue it itself");
    // Only Claude goes through the hub. For its models a relaunch changes nothing about a limit that still stands.
    if (thread.model.startsWith("claude-")) {
      if (!serving) return say("due", "it is not known whether an account serves");
      if (!serving.models[thread.model]) return say("due", "the hub's controller does not know this model");
      if (!serving.models[thread.model]!.serves) return say("due", "no account serves this model yet");
      if (!recentRefusals) return say("due", "could not check for refused wakes");
      if (recentRefusals.has(thread.model)) return { ...say("due", RECENT_REFUSAL), waitsForReturn: true };
    }
    return room-- > 0 ? { thread, relaunch, kind: "due", wake: true, reason: "cut by the relaunch and not continued by T3" } : say("due", `waits its turn: ${BATCH} at a time`);
  });
}
export function tally(relaunch: Relaunch, verdicts: CutVerdict[]): Relaunch {
  const count = (kind: CutVerdict["kind"]) => verdicts.filter(v => v.kind === kind).length, why: Record<string, number> = {};
  for (const v of verdicts) if (v.kind === "left") why[v.reason] = (why[v.reason] ?? 0) + 1;
  return { at: relaunch.at, previous: relaunch.previous, cut: verdicts.length, continued: count("continued"), due: count("due"), left: count("left"), why };
}

export const clock = (ms: number) => { const d = new Date(ms); return [d.getHours(), d.getMinutes()].map(n => String(n).padStart(2, "0")).join(":"); };
/** The one line for the orc inbox. */
export function line(machine: "m1" | "m4", r: Relaunch, now: number) {
  const at = Date.parse(r.at), why = Object.entries(r.why).map(([reason, n]) => `${n}: ${reason}`).join("; ");
  const older = !r.olderOpen ? "" : r.olderOpen === 1 ? " 1 cut from an earlier relaunch is still open." :
    ` ${r.olderOpen} cuts from earlier relaunches are still open.`;
  const turns = r.unreadable ? "The job could not read the cut turns." : !r.cut ? (older ? "No new turn was cut." : "No turn was cut.") : `${r.cut} turn${r.cut === 1 ? "" : "s"} cut: ${r.continued} continued, ` +
    (r.due ? `${r.due} to be continued from ${clock(at + WAIT_MS)} on if T3 has not and an account serves, ` : "") + `${r.left} left out${why ? ` (${why})` : ""}.`;
  return `### tokenlayer-wake → @orc — ${new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z")} ` +
    `T3 RELAUNCHED on ${machine.toUpperCase()} at ${clock(at)}. Any hold on new delegated children is gone. ${turns}${older}`;
}
