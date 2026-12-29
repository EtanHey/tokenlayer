import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { needsSignIn } from "./answer";
import type { Observation, State } from "./core";
import { servedNow } from "./recovery";

/** What the wake job and the ratchet row read. Model names, times and yes/no only: no account, address or key. */
export type Outage = { model: string; from: string; since: string };
export type Serving = {
  version: 1; at: string;
  signIn: { missing: boolean; since: string };
  /**
   * Per model: does an account serve it by a real sign, and since when (or since when not). `seen`: the first pass that
   * found it not served, which can be a little later than the outage itself.
   */
  models: Record<string, { serves: boolean; since: string; seen?: string }>;
  /** Ended outages, oldest first: last seen serving at `from`, served again since `since`. */
  outages: Outage[];
};
export const servingPath = () => process.env.TOKENLAYER_SERVING_FILE ?? join(homedir(), ".config/tokenlayer/hub-serving.json");
/** A Mac that slept through a return still finds it after this long. */
const KEEP_MS = 48 * 3600_000;
const KEEP = 200;

const time = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v));
/** Throws on anything that is not a whole serving file. */
export function parseServing(text: string): Serving {
  const v = JSON.parse(text) as Serving;
  const ok = v?.version === 1 && time(v.at) && typeof v.signIn?.missing === "boolean" && time(v.signIn.since) &&
    !!v.models && typeof v.models === "object" && Object.values(v.models).every(m => typeof m?.serves === "boolean" && time(m.since) && (m.seen === undefined || time(m.seen))) &&
    Array.isArray(v.outages) && v.outages.every(o => typeof o?.model === "string" && time(o.from) && time(o.since));
  if (!ok) throw Error("serving file unreadable");
  return v;
}

export function nextServing(prior: Serving | undefined, s: State, accounts: Observation[], now: number): Serving {
  const at = new Date(now).toISOString();
  const missing = accounts.some(c => !c.disabled && c.status !== "disabled" && needsSignIn(c, now));
  const names = [...new Set(Object.values(s.baseline ?? {}).flatMap(b => b.models))].sort();
  const models: Serving["models"] = {}, outages = [...prior?.outages ?? []];
  for (const model of names) {
    const was = prior?.models[model], out = was && !was.serves ? Date.parse(was.seen ?? was.since) : undefined;
    const serves = servedNow(s, accounts, model, now, out);
    if (was?.serves === serves) { models[model] = was; continue; }
    // An outage starts at the last pass that still saw the model served, never later than its first refusal.
    models[model] = serves ? { serves, since: at } : { serves, since: was ? prior!.at : at, seen: at };
    if (was && serves) outages.push({ model, from: was.since, since: at });
  }
  return { version: 1, at, signIn: prior?.signIn.missing === missing ? prior.signIn : { missing, since: at }, models,
    outages: outages.filter(o => now - Date.parse(o.since) < KEEP_MS).slice(-KEEP) };
}

/** Only a missing or malformed file starts over. Leave other read failures for the next pass. */
export function publishServing(s: State, accounts: Observation[], now = Date.now(), path = servingPath()) {
  let prior: Serving | undefined;
  let text: string | undefined;
  try { text = readFileSync(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (text !== undefined) {
    try { prior = parseServing(text); } catch { /* Damaged. */ }
  }
  const next = nextServing(prior, s, accounts, now), temp = `${path}.${process.pid}.tmp`;
  const fd = openSync(temp, "w", 0o600);
  try { writeFileSync(fd, JSON.stringify(next) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
  return next;
}
