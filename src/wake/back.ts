import type { Woken } from "./filter";
import { clock } from "./relaunch";
import type { Status } from "./run";

/** Returns this close together are one, so an account that comes and goes is told once. */
export const SAME_MS = 5 * 60_000;
/** Told at the latest this long after the last message, even when a thread has not gone on by then. */
const TELL_MS = 5 * 60_000;

/** `waiting`: threads that were still stopped when this pass looked, those it then sent a message to included. */
export function newestReturn(woken: Woken, waiting: number, now: number): Status["back"] {
  const all = Object.values(woken), newest = Math.max(...all.map(w => Date.parse(w.since)));
  if (!all.length) return null;
  const mine = all.filter(w => newest - Date.parse(w.since) < SAME_MS), last = Math.max(...mine.map(w => Date.parse(w.at)));
  return { since: new Date(newest).toISOString(), woke: mine.length, ready: !waiting || now - last >= TELL_MS };
}

const day = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
/** The one line for the orc inbox. */
export function backLine(machine: "m1" | "m4", s: Status, now: number) {
  const { since, woke } = s.back!, one = (n: number, a: string, b: string) => `${n} ${n === 1 ? a : b}`;
  const when = (iso: string) => { const ms = Date.parse(iso); return (day(ms) === day(now) ? "" : day(ms) + " ") + clock(ms); };
  const time = s.heldUntil === null ? "the announced time" : when(s.heldUntil);
  return `### tokenlayer-wake → @orc — ${new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z")} ` +
    `ACCOUNT IS BACK, a Claude account served again at ${when(since)}. On the ${machine.toUpperCase()}: ${one(woke, "thread", "threads")} sent the continue line.` +
    (s.waiting ? ` ${one(s.waiting, "thread has", "threads have")} not gone on yet.` : "") +
    (s.held ? ` ${one(s.held, "delegated child is", "delegated children are")} still held by T3 until ${time}; restarting T3 frees ${s.held === 1 ? "it" : "them"}.` : "") +
    (s.ownerStopped ? ` ${one(s.ownerStopped, "of the owner's own threads is", "of the owner's own threads are")} still stopped, not touched.` : "");
}

const time = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v));
const count = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;
/** The other Mac's status, as far as the line needs it. Throws on anything else. */
export function parseStatus(text: string): Status {
  const s = JSON.parse(text) as Status, b = s?.back;
  if (s?.version !== 1 || !time(s.at) || !count(s.waiting) || !count(s.held) || !count(s.ownerStopped) || !(s.heldUntil === null || time(s.heldUntil)) ||
    !(b === null || !!b && time(b.since) && count(b.woke) && typeof b.ready === "boolean")) throw Error("wake status unreadable");
  return s;
}
