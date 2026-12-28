import type { Serving } from "../fable/serving";
import { snoozedByHand, t3Time, T3_SLACK_MS, type Stopped, type Verdict, type Woken } from "./filter";
import { clock } from "./relaunch";

/** Returns this close together are one, so an account that comes and goes is told once. */
export const SAME_MS = 5 * 60_000;
/** Titles in one line, both Macs together. */
const TITLES = 10;
const TITLE_LENGTH = 80;

/**
 * What one Mac has to say about the newest return. The M1 leaves it as wake-back.json for the M4, which writes the line.
 * The only file of this job with thread titles in it: they go from here to the inbox line and nowhere else.
 */
export type Back = {
  version: 1; at: string;
  /** Does T3 run here? When it does not, there is nothing to count. */
  t3: boolean;
  /** The newest return when this Mac looked, null when there is none on record. */
  since: string | null;
  /** Everything was sent, and nothing that was sent is still to be seen going. */
  ready: boolean;
  /** Agents' threads: sent the continue line for this return, still stopped, and held by T3 itself (until, null: not known). */
  woke: number; waiting: number; held: number; heldUntil: string | null;
  /** Agents' threads left alone because it is not known when their account came back. */
  unsure: number;
  byHand: ByHand;
};
/**
 * Stopped threads that this job never wakes, so that a person must: the owner's own, those whose starter T3 does not name,
 * and those T3 made or imported. It says which need a "continue".
 */
export type ByHand = {
  /** Newest first within each priority, made safe. */
  titles: string[]; more: number;
  /** Stopped on a model that no account serves yet: a "continue" would only be refused again. */
  unserved: number;
  /** T3 continues these by itself at the time the 429 announced. */
  parked: number;
  /** Optional for older Macs. Match a promised retry to the same failed run, never by title or count. */
  parkedKeys?: string[];
  /** Same order as titles, including the remaining turns counted in more. */
  openKeys?: string[];
};
export const validKeys = (keys: unknown): keys is string[] =>
  Array.isArray(keys) && keys.every(k => typeof k === "string" && /^[0-9a-f]{1,16}$/.test(k));
const turnKey = (t: Stopped) => Bun.hash(JSON.stringify([t.id, t.run, t.refusedAt])).toString(16);
export const NOBODY: ByHand = { titles: [], more: 0, unserved: 0, parked: 0 };

/** When an account last served again: null when no ended outage is on record. */
export const newestReturn = (serving: Serving) =>
  serving.outages.reduce<string | null>((best, o) => best === null || Date.parse(o.since) > Date.parse(best) ? o.since : best, null);
export const wokenFor = (since: string | null, woken: Woken) => since === null ? 0 :
  Object.values(woken).filter(w => !w.outcome && Math.abs(Date.parse(w.since) - Date.parse(since)) < SAME_MS).length;

/**
 * A title is text somebody typed, and the inbox is a file that agents read by line, by header and by "@name". So: one
 * line, nothing invisible, nothing that opens a header, a code block, a comment, a quote or another lead's mail.
 */
export function safeTitle(title: string) {
  const text = title.replace(/[\p{C}\p{Z}\s]+/gu, " ").replace(/[`"“”„]/g, "'").replace(/@/g, "＠").replace(/</g, "‹").replace(/^[\s#]+/, "").trim();
  const chars = [...text];
  return chars.length > TITLE_LENGTH ? chars.slice(0, TITLE_LENGTH - 1).join("").trimEnd() + "…" : text;
}
const nameOf = (t: Stopped) => safeTitle(t.title) || `(no title, stopped at ${clock(t.refusedAt)})`;

/**
 * Not an agent's by any mark, and nobody has gone on with, stopped, settled, archived or snoozed it since the refusal. The
 * exclude list says only what the job may wake, so it has no say here.
 */
export const needsPerson = (t: Stopped, now: number) => ["owner", "outside", "moved", "system"].includes(t.source) &&
  t.latest && !t.stopped && !t.settled && !t.archived && !snoozedByHand(t, now);
export function byHandOf(threads: Stopped[], serving: Serving, now: number): ByHand {
  const mine = threads.filter(t => needsPerson(t, now)).sort((a, b) => b.refusedAt - a.refusedAt);
  // T3 comes back to a 429 at its time, by itself, if it says so. Past that time it did not, so then the thread needs a person after all.
  const parked = mine.filter(t => t.resumes && t3Time(t) + T3_SLACK_MS > now);
  const rest = mine.filter(t => !parked.includes(t)), open = rest.filter(t => serving.models[t.model]?.serves !== false);
  // When the list overflows, reserve space for missed automatic retries. Otherwise ten newer
  // manual threads can hide the one that just became actionable on every subsequent look.
  if (open.length > TITLES) open.sort((a, b) => Number(b.resumes) - Number(a.resumes));
  const named = open.slice(0, TITLES);
  return { titles: named.map(nameOf), more: open.length - named.length, unserved: rest.length - open.length, parked: parked.length,
    parkedKeys: parked.map(turnKey), openKeys: open.map(turnKey) };
}

/** Report only turns promised on the last return line. Keep outstanding promises through missing looks and unserved models. */
export function dueTitles(b: Back | undefined, promised: string[]) {
  if (!b?.t3 || !b.byHand.openKeys || !promised.length) return { record: undefined, remaining: promised };
  const remaining = new Set(promised), count = remaining.size;
  const titles = b.byHand.openKeys.flatMap((key, i) => remaining.delete(key) ? b.byHand.titles.slice(i, i + 1) : []);
  const more = count - remaining.size - titles.length;
  const record = titles.length || more ? { ...b, byHand: { ...NOBODY, titles, more } } : undefined;
  return { record, remaining: [...remaining] };
}
export function heldOf(verdicts: Verdict[]): Pick<Back, "held" | "heldUntil"> {
  const held = verdicts.filter(v => v.heldUntil !== undefined).map(v => v.heldUntil!);
  return { held: held.length, heldUntil: held.length && !held.includes(null!) ? new Date(Math.max(...held)).toISOString() : null };
}

const day = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
/** A follow-up names just the newly actionable turns, without announcing another account return. */
export function backLine(since: string | null, macs: { M4?: Back; M1?: Back }, now: number) {
  const when = (iso: string) => { const ms = Date.parse(iso); return (day(ms) === day(now) ? "" : day(ms) + " ") + clock(ms); };
  const read = (["M4", "M1"] as const).flatMap(name => macs[name] ? [{ name, ...macs[name]! }] : []);
  const lost = (["M4", "M1"] as const).filter(name => !macs[name]), on = read.filter(m => m.t3);
  const sum = (f: (m: Back) => number) => on.reduce((n, m) => n + f(m), 0);
  const say: string[] = [];

  const open = sum(m => m.byHand.titles.length + m.byHand.more);
  if (open) {
    // Each Mac may use what the other leaves free, and always has half.
    const room = (m: Back) => Math.max(TITLES / 2, TITLES - sum(o => o === m ? 0 : o.byHand.titles.length));
    const lists = on.flatMap(m => {
      const all = m.byHand.titles.length + m.byHand.more, shown = m.byHand.titles.slice(0, room(m)).map(t => `“${safeTitle(t)}”`);
      if (all && !shown.length) return [`${all} on the ${m.name} beyond the title limit`];
      return all ? [`on the ${m.name} ${shown.join(", ")}${all > shown.length ? ` and ${all - shown.length} more` : ""}`] : [];
    });
    say.push(`The owner must open ${open === 1 ? "this thread and type \"continue\" there" : `these ${open} threads and type "continue" in each`}: ${lists.join("; ")}.`);
  } else if (on.length) say.push(`No thread${lost.length ? ` on the ${on[0]!.name}` : ""} needs a continue from the owner.`);
  const header = `### tokenlayer-wake → @orc — ${new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z")}`;
  if (since === null) return `${header} T3 did not resume automatically. ${say.join(" ")}`;
  if (lost.length) say.push(`The ${lost.join(" and the ")} could not be read, so threads there are missing from this line.`);
  const unserved = sum(m => m.byHand.unserved), parked = sum(m => m.byHand.parked);
  const threads = (n: number) => `${n}${open ? " more" : ""} thread${n === 1 ? "" : "s"}`;
  if (unserved) say.push(`${threads(unserved)} will need a continue from the owner later, as no account serves ${unserved === 1 ? "its" : "their"} model yet; a later line names ${unserved === 1 ? "it" : "them"}.`);
  if (parked) say.push(`T3 itself continues ${threads(parked)} at the announced time.`);
  for (const m of read) if (!m.t3) say.push(`T3 does not run on the ${m.name}.`);

  const per = (f: (m: Back) => number) => on.map(m => `${f(m)} on the ${m.name}`).join(", ");
  if (on.length) say.push(sum(m => m.woke) ? `Agents' threads sent the continue line: ${per(m => m.woke)}.` : "No agent thread had to be woken.");
  if (sum(m => m.waiting)) say.push(`Agents' threads that have not gone on yet: ${per(m => m.waiting)}.`);
  if (sum(m => m.unsure)) say.push(`Agents' threads left alone, as it is not known when their account came back: ${per(m => m.unsure)}; the wake job's dry run there lists them.`);
  for (const m of on) if (m.held) say.push(`${m.held} delegated ${m.held === 1 ? "child" : "children"} on the ${m.name} ${m.held === 1 ? "is" : "are"} still held by T3 until ` +
    `${m.heldUntil === null ? "the announced time" : when(m.heldUntil)}; restarting T3 there frees ${m.held === 1 ? "it" : "them"}.`);
  return `${header} ACCOUNT IS BACK since ${when(since)}. ${say.join(" ")}`;
}

const time = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v));
const count = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;
/** Throws on anything that is not a whole record. */
export function parseBack(text: string): Back {
  const b = JSON.parse(text) as Back, o = b?.byHand;
  if (b?.version !== 1 || !time(b.at) || typeof b.t3 !== "boolean" || typeof b.ready !== "boolean" || !(b.since === null || time(b.since)) ||
    !(b.heldUntil === null || time(b.heldUntil)) || !o || !Array.isArray(o.titles) || !o.titles.every(t => typeof t === "string") ||
    o.parkedKeys !== undefined && (!validKeys(o.parkedKeys) || o.parkedKeys.length !== o.parked) ||
    o.openKeys !== undefined && (!validKeys(o.openKeys) || o.openKeys.length !== o.titles.length + o.more) ||
    ![b.woke, b.waiting, b.held, b.unsure, o.more, o.unserved, o.parked].every(count)) throw Error("return record unreadable");
  return b;
}
