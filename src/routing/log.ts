// The Claude routing page's "Changes": the controller's event log, one line for each change, newest first, with its steps.
// The rules are those of logEntries() and offBands() in src/dashboard/routing.js; the words speak of "this order", as the
// page does, and an address in the log never goes out: accounts have their short names.
import { shortLabel, toMs } from "../dashboard/overview";

export type LogEvent = Record<string, any>;
export type Step = { t: number; k: string; d: string; bad?: true };
export type Change = { t: number; kind: "Order" | "Reset" | "Other"; sum: string; res: "ok" | "wait" | "bad"; actor: string | null; op: string | null;
  steps: Step[]; change: "on" | "off" | null; confirmedAt: number | null };

const ORDER = ["expand", "priority", "restrict", "off", "partition"], RESET = ["reset-consumed", "reset-recovery", "resets-set", "reset-used"];
/** A change that has no answer yet is on its way for two minutes; then it did not come. */
const WAIT = 120_000;
/** No address leaves the server in words: each is cut to the account's short name. */
export const withoutAddress = (words: string) => words.replace(/[^\s"'(),;:]+@[^\s"'(),;:]+/g, a => shortLabel(a.replace(/\.json$/, "")));
const isFable = (m: unknown) => String(m).startsWith("claude-fable-");
function serves(excluded: unknown) {
  const list = Array.isArray(excluded) ? excluded : excluded == null ? [] : [excluded];
  if (!list.length) return "every model";
  return list.some(isFable) ? list.every(isFable) ? "every model except Fable" : "some models" : "Fable only";
}
const excluded = (e: LogEvent) => e.fields ? e.fields.excluded_models : e.target ?? null;

/** `nameOf`: an account's short name by its credential id, its address or its index; undefined when the hub has no such account now. */
export function changes(events: LogEvent[], nameOf: (key: string) => string | undefined, now: number): Change[] {
  const ops = new Map<string, (LogEvent & { t: number })[]>();
  events.forEach((e, i) => {
    const t = toMs(e.at), key = e.op ? "op:" + e.op : "line:" + i;
    if (Number.isFinite(t)) ops.set(key, [...ops.get(key) ?? [], { ...e, t }]);
  });
  const who = (e: LogEvent) => { const key = String(e.id ?? e.account ?? ""); return key ? nameOf(key) ?? shortLabel(key.replace(/\.json$/, "")) : "an account"; };
  const out: Change[] = [];
  for (const list of ops.values()) {
    list.sort((a, b) => a.t - b.t);
    const first = list[0]!, last = list.at(-1)!, stages = new Set(list.map(e => e.stage)), has = (all: string[]) => all.some(s => stages.has(s));
    const late = now - last.t >= WAIT, steps: Step[] = [];
    let kind: Change["kind"] = "Other", res: Change["res"] = "ok", sum = String(first.stage ?? "Logged"), confirmedAt: number | null = null;
    if (has(RESET)) {
      kind = "Reset";
      const of = (stage: string) => list.find(e => e.stage === stage), set = of("resets-set"), seen = of("reset-used"), used = of("reset-consumed"), back = of("reset-recovery");
      const name = who(set ?? seen ?? used ?? back ?? first), word = (k: unknown) => k === "fable" ? "Fable" : k === "weekly" ? "weekly" : "";
      if (set) {
        sum = `${name}: saved resets set to ${set.left ?? "unknown"}${word(set.kind) && ` (${word(set.kind)})`}`;
        steps.push({ t: set.t, k: "Saved", d: `${set.left ?? "An unknown number"} left` });
      } else if (seen) {
        sum = `${name}: a ${word(seen.kind) && word(seen.kind) + " "}reset was used`;
        steps.push({ t: seen.t, k: "Seen", d: (seen.source === "detected" ? "The account's readings show it. " : "") + (typeof seen.left === "number" ? `${seen.left} left` : "The number left is unknown") });
      } else {
        const count = typeof used?.count === "number" ? used.count : null;
        sum = `${name}: reset recorded${count === null ? "" : `, ${count} left`}`;
        if (used) steps.push({ t: used.t, k: "Counted", d: count === null ? "The number left is unknown" : `${count} left` });
        const done = back && ["recovered", "not_needed"].includes(back.recovery);
        if (back) steps.push({ t: back.t, k: "Hub", d: back.recovery === "recovered" ? "Its pause was cleared" : done ? "There was no pause to clear" : "Its pause did not clear", ...(done ? {} : { bad: true }) });
        res = back ? done ? "ok" : "bad" : late ? "bad" : "wait";
      }
    } else if (has(ORDER)) {
      kind = "Order";
      const asked = list.filter(e => e.status === "intent"), read = list.filter(e => e.status === "readback"), off = stages.has("off");
      for (const e of list) steps.push(e.status === "intent"
        ? { t: e.t, k: "Asked", d: e.stage === "priority" ? `${who(e)}: priority ${e.fields?.priority ?? "default"}` : e.stage === "off" ? `${who(e)}: every model, default order`
          : e.stage === "partition" ? "Use this order" : `${who(e)} serves ${serves(excluded(e))}` }
        : { t: e.t, k: "Read back", d: e.stage === "off" && !e.id ? "Both accounts serve every model" : e.stage === "partition" ? "This order is on"
          : "Matches" + (Array.isArray(e.catalog) ? `: ${e.catalog.length} models` + (e.priority == null ? "" : `, priority ${e.priority}`) : "") });
      // Confirmed when the last answer it waits for came back, not when it was asked.
      const proof = off ? read.filter(e => e.stage === "off" && !e.id) : asked.map(i => read.find(r => r.stage === i.stage && r.id === i.id && r.t >= i.t));
      const done = off ? proof.length > 0 : proof.every(Boolean);
      if (done) confirmedAt = !proof.length ? last.t : off ? proof[0]!.t : Math.max(...proof.map(r => r!.t));
      res = done ? "ok" : late ? "bad" : "wait";
      if (res === "bad") steps.push({ t: last.t, k: "Read back", d: "No matching answer. The hub may still have the old order.", bad: true });
      const restricted = asked.filter(e => e.stage === "restrict"), ranked = asked.filter(e => e.stage === "priority" && typeof e.fields?.priority === "number")
        .sort((a, b) => b.fields.priority - a.fields.priority);
      const turn = (to: string) => done ? `Turned this order ${to}` : res === "bad" ? `Turning this order ${to} did not finish` : `Turning this order ${to}`;
      sum = off ? turn("off") : stages.has("partition") ? read.some(e => e.stage === "partition" && e.observed) && done ? "Confirmed that this order is on" : turn("on")
        : restricted.length ? `${turn("on")}: ${restricted.map(e => `${who(e)} serves ${serves(excluded(e))}`).join(", ")}`
        : ranked.length ? `${who(ranked[0]!)} goes first${ranked.length > 1 ? `, then ${ranked.slice(1).map(who).join(", ")}` : ""}`
        : asked.filter(e => e.stage === "expand").map(e => `${who(e)} serves ${serves(excluded(e))}`).join(", ") || "The order changed";
    } else steps.push({ t: first.t, k: "Logged", d: sum });
    const change = kind !== "Order" ? null : stages.has("off") ? "off" : stages.has("partition") || stages.has("restrict") ? "on" : null;
    const actor = typeof first.actor === "string" && first.actor !== "the controller" ? withoutAddress(first.actor) : null;
    out.push({ t: first.t, kind, sum: withoutAddress(sum), res, actor, op: typeof first.op === "string" ? withoutAddress(first.op) : null, steps, change, confirmedAt });
  }
  return out.sort((a, b) => b.t - a.t);
}

/** Since when the order is as it is now: the newest confirmed change, and only when it is the one that made today's state.
 * An older one, or a log that missed the change, never stands in. */
export function since(list: Change[], on: boolean) {
  const newest = list.find(e => e.change && e.res === "ok");
  return newest?.change === (on ? "on" : "off") ? { at: newest.confirmedAt!, actor: newest.actor } : null;
}

/** When the order was off, as far as the log says. An off without a later on reaches to now only when the hub says it is off
 * now; else nobody knows when it ended, and that stretch is not claimed. */
export function offStretches(events: LogEvent[], isOff: boolean, now: number): [number, number][] {
  const turns = events.flatMap(e => {
    const t = toMs(e.at);
    if (!Number.isFinite(t) || t > now || e.status !== "readback") return [];
    return e.stage === "off" && !e.id ? [{ t, on: false, seen: false }] : e.stage === "partition" || e.stage === "restrict" ? [{ t, on: true, seen: e.observed === true }] : [];
  }).sort((a, b) => a.t - b.t);
  const out: [number, number][] = [];
  let from: number | null = null;
  for (const x of turns) {
    if (!x.on) from = x.t; // a second off without an on between them: what lay between is not known
    else { if (from !== null && !x.seen) out.push([from, x.t]); from = null; }
  }
  if (from !== null && isOff) out.push([from, now]);
  return out.filter(([a, b]) => b > a);
}
