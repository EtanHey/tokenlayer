import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { flockLock, type Lock } from "../lib/flock";
import { troubles } from "../modelcheck/accounts";
import type { Observation } from "./core";

/**
 * The status the hub gives when every account that could serve is cooling down (`routing.cooldown.status-code`, where 0
 * means 429). 429 is "used up, come back at this time". 401 is "somebody has to sign in", because then that time is wrong:
 * the sign-in brings an account back sooner. An account whose token no longer works at all makes the hub answer 503
 * whatever this setting says.
 */
export type Answer = 401 | 429;
interface AnswerHub {
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  observations(): Promise<Observation[]>;
}
const SETTING = "/config/routing/cooldown/status-code";

/** The account check's own rule, so that the alarm and the hub's answer cannot disagree. */
export const needsSignIn = (c: Observation, now = Date.now()) =>
  troubles([{ ...c, provider: c.provider ?? c.type }], now, new Set()).found.some(t => t.id.startsWith("sign-in "));

/** What the hub should answer for these Claude accounts; undefined when the list does not say. */
export function wantedAnswer(accounts: Observation[], now = Date.now()): Answer | undefined {
  const enabled = accounts.filter(c => !c.disabled && c.status !== "disabled");
  if (!enabled.length || enabled.some(c => !c.id || typeof c.status !== "string")) return undefined;
  return enabled.some(c => needsSignIn(c, now)) ? 401 : 429;
}

/** The status in force. Any other code is returned as it is; 0 and a missing field are the hub's default, 429. */
export async function readAnswer(hub: Pick<AnswerHub, "request">): Promise<number> {
  const routing = await hub.request("GET", "/config/routing") as { cooldown?: { "status-code"?: unknown } | null } | null;
  if (!routing || typeof routing !== "object" || Array.isArray(routing)) throw Error("hub answer unreadable");
  const code = routing.cooldown?.["status-code"] ?? 0;
  if (!Number.isInteger(code)) throw Error("hub answer unreadable");
  return code as number || 429;
}

/** Why `holdUpgrades` refuses. Fixed texts, so they may be shown and logged. */
const HOLDS = { running: "a hub upgrade is running", unfinished: "a hub upgrade is unfinished", unreadable: "upgrade state unreadable" };
/** Every error text of `holdUpgrades` for a caller with this `refusal`. */
export const holdTexts = (refusal: string) => Object.values(HOLDS).map(why => `${refusal}: ${why}`);
/**
 * Keep hub upgrades out while the hub's config file changes: an upgrade compares that file before and after, and a
 * difference makes it roll back and stop for a person; an unfinished one later puts its saved copy back, which undoes
 * the change. Holds the upgrade's own run lock, and refuses while an earlier upgrade is unfinished or its state cannot
 * be read. `refusal` opens the error text: what did not happen.
 */
export function holdUpgrades(lockPath: string, refusal: string, lock: Lock = flockLock): () => void {
  const refuse = (why: keyof typeof HOLDS) => Error(`${refusal}: ${HOLDS[why]}`), release = lock(lockPath);
  if (!release) throw refuse("running");
  try {
    let text: string | undefined;
    try { text = readFileSync(join(dirname(lockPath), "state.json"), "utf8"); }
    catch (error) { if ((error as { code?: string }).code !== "ENOENT") throw refuse("unreadable"); }
    if (text !== undefined) {
      let state: unknown;
      try { state = JSON.parse(text); } catch { /* Refused below. */ }
      if (!state || typeof state !== "object" || Array.isArray(state)) throw refuse("unreadable");
      if ((state as { journal?: unknown }).journal) throw refuse("unfinished");
    }
    return release;
  } catch (error) { release(); throw error; }
}

/**
 * One pass: write the setting only when it differs from what the accounts call for, then read it back. Throws, and
 * leaves the setting alone, when the accounts or the setting cannot be read or an upgrade is in the way.
 */
export async function settleAnswer(hub: AnswerHub, lockPath: string, now = Date.now, lock?: Lock): Promise<{ from: number; to: Answer } | undefined> {
  if (await wrong(hub, now) === undefined) return undefined;
  const release = holdUpgrades(lockPath, "hub answer kept", lock);
  try {
    // Read again under the lock: the first look may be older than the wait for it.
    const change = await wrong(hub, now);
    if (!change) return undefined;
    // The reply to a config write may quote the config, keys included, so it is dropped unread. The read decides.
    try { await hub.request("PUT", SETTING, change.to === 401 ? 401 : 0); } catch { /* Judged by the read below. */ }
    if (await readAnswer(hub) !== change.to) throw Error("hub answer not changed: the hub refused or lost the write");
    return change;
  } finally { release(); }
}
async function wrong(hub: AnswerHub, now: () => number) {
  const to = wantedAnswer(await hub.observations(), now());
  if (to === undefined) throw Error("hub answer kept: accounts unreadable");
  const from = await readAnswer(hub);
  return from === to ? undefined : { from, to };
}
