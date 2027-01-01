import { execFileSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { statePath } from "../fable/storage";
import { hubTarget, type Target } from "../hubupdate/target";
import { loadEnvFiles } from "../lib/env";
import { sanitizeNaming, writeOut } from "../lib/egress";
import { flockLock } from "../lib/flock";
import { claude } from "../usage/recovery-transfer";
import { accountLabel, isOff, modelHold, storedReadings, troubles, valid, type Account, type Trouble } from "./accounts";
import { creditAlarms } from "./api-credits";
import { dailyCodexLong, readLive } from "./codex-long";

const repo = "pingdotgg/t3code";
const nightly = /^v\d+\.\d+\.\d+-nightly\.(\d{8})\.(\d+)$/;
const plist = "/Applications/T3 Code (Nightly).app/Contents/Info.plist";
const home = homedir();
const GET_LIMIT_S = 20;
const UNCLEAR = "an answer the check could not understand";

/** Why a read failed. The alarm and the log print this text, so it holds only fixed words and numbers, never a raw error message. */
class Miss extends Error {}

function run(program: string, file: string, args: string[], limitS?: number) {
  try {
    return execFileSync(file, args,
      { encoding: "utf8", timeout: limitS && limitS * 1000, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 8 << 20 });
  } catch (error) {
    const { code, status, signal } = error as { code?: string; status?: number | null; signal?: string | null };
    throw new Miss(code === "ETIMEDOUT" ? "timed out after " + limitS + " s"
      : typeof status === "number" ? "exit code " + status
      : signal ? "stopped by a signal" : program + " could not be started");
  }
}

function webMiss(error: unknown) {
  const { name, code } = error as { name?: string; code?: unknown };
  return new Miss(name === "TimeoutError" ? "timed out after " + GET_LIMIT_S + " s" : name === "SyntaxError" ? UNCLEAR
    : code === "UnexpectedRedirect" ? "redirected to another address" : "the connection failed");
}
async function json(res: Response): Promise<unknown> {
  if (!res.ok) throw new Miss("HTTP status " + res.status);
  try { return await res.json(); } catch (error) { throw webMiss(error); }
}

export function newest(tags: string[]) {
  // Compare the build date and sequence, even across release number changes.
  const builds = tags.map(t => t.match(nightly)).filter(m => m !== null);
  const latest = builds.sort((a, b) => Number(b[1]) - Number(a[1]) || Number(b[2]) - Number(a[2]))[0];
  if (!latest) throw new Miss("an answer without any nightly");
  return latest[0];
}

function latest(limitS: number) {
  const refs = run("git", "git", ["ls-remote", "--tags", "--refs", "https://github.com/" + repo, "v*-nightly.*"], limitS);
  return newest(refs.split("\n").map(line => line.split("refs/tags/")[1] ?? ""));
}

function installed() {
  if (!existsSync(plist)) return;
  return "v" + run("plutil", "/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", plist]).trim();
}

type Options = {
  target: Target; inbox: string; state: string; now: Date; log: (message: string) => void;
  /** The Fable controller's state file. */
  stored: string;
  latest: () => string; installed: () => string | undefined;
  get: (url: string, headers: HeadersInit) => Promise<Response>;
};

/** Holds use the day they end so a single hold crossing midnight still posts just once. A name in place of the day is a record
 * for good: what stands there is never posted again. */
export function alarm(o: Pick<Options, "inbox" | "state" | "now">, kind: string, entries: Pick<Trouble, "id" | "title" | "details">[],
  emails: string[] = [], record: Date | string = o.now) {
  const zone = { timeZone: "Asia/Jerusalem" };
  const day = typeof record === "string" ? record : record.toLocaleDateString("sv-SE", zone);
  const time = o.now.toLocaleTimeString("en-GB", { ...zone, hour: "2-digit", minute: "2-digit" });
  mkdirSync(o.state, { recursive: true });
  const file = o.state + "/" + day;
  const seen = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  const fresh = entries.filter(e => !seen.includes(e.id));
  if (!fresh.length) return;
  const heading = "### hub-modelcheck -> @orc @t3code-lead (" + time + " IST) " + kind + fresh.map(e => e.title).join(", ");
  const post = () => appendFileSync(o.inbox, sanitizeNaming(["", heading, ...fresh.flatMap(e => e.details), ""].join("\n"), emails));
  const mark = () => appendFileSync(file, fresh.map(e => e.id + "\n").join(""));
  if (typeof record !== "string") { post(); mark(); return; }
  // No new day clears this record, so a post that could not be marked would come every run: it is marked first.
  mark();
  try { post(); } catch (error) { writeFileSync(file, seen.join("\n")); throw error; }
}
/** The free API credits, each alarm once for good. */
export const creditPost = (o: Pick<Options, "inbox" | "state" | "now">) => (id: string, title: string) =>
  alarm(o, "API CREDIT: ", [{ id, title, details: [] }], [], "api-credits-posted");

const sources = ["latest", "installed"] as const;
/** Which of the two T3 sources the last run could not read. Undefined when that is not known: then one miss must be enough. */
function lastMissed(file: string): string[] | undefined {
  try {
    const last: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(last) && last.every(s => sources.includes(s))) return last;
  } catch {} // read-failure: Unknown history alerts on the first miss.
}

export async function check(o: Options) {
  /** `id` decides whether today's alarm was already posted, so it never changes with the wording. */
  const unread: { id: string; name: string; text: string; github: boolean }[] = [];
  const miss = (id: string, name: string, step: string, error: unknown, github = false) => {
    const text = name + " (" + step + "): " + (error instanceof Miss ? error.message : UNCLEAR) + ".";
    unread.push({ id, name, text, github });
    return text;
  };
  const get = (url: string, headers: HeadersInit) => o.get(url, headers).catch(error => { throw webMiss(error); });
  const askHub = async (path: string, keyVar: string) => {
    let key: string | undefined;
    try { key = loadEnvFiles([o.target.envFile], {})[keyVar]; } catch {}
    if (!key) throw new Miss("no key for the hub on this Mac");
    return json(await get(o.target.hubUrl + path, { Authorization: "Bearer " + key }));
  };
  const gaps: string[] = [];
  const missing = new Set<string>();
  let hub: Set<string> | undefined;
  try {
    const { data } = await askHub("/v1/models", o.target.accessKeyVar) as { data: { id: string }[] };
    hub = new Set(data.map(row => {
      if (typeof row.id !== "string" || !row.id.trim()) throw Error();
      return row.id;
    }));
  } catch (error) {
    o.log("hub /v1/models unreadable: " + miss("hub /v1/models", "the hub's model list", "hub", error));
  }

  let accounts: Trouble[] = [];
  let checked: Account[] | undefined;
  const held = new Map<string, NonNullable<ReturnType<typeof modelHold>>>();
  try {
    const { files } = await askHub("/v8/management/credentials", o.target.mgmtKeyVar) as { files: unknown[] };
    const now = o.now.getTime();
    const warn = (reason: string) => o.log("Saved account readings: " + reason);
    let stored: unknown;
    try {
      stored = JSON.parse(readFileSync(o.stored, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        warn(error instanceof SyntaxError ? "invalid JSON" : "could not read the file");
    }
    const { full, answered } = storedReadings(stored, now, warn);
    // The account list does not say which models are excluded on an account, by the controller or by hand; this list does.
    // It only ever silences an alarm, so one that cannot be read is logged and leaves the alarm on.
    const models = new Map<string, string[]>();
    if (answered.size) await Promise.all(files.filter(valid).filter(f => claude(f) && !isOff(f)).map(async f => {
      try {
        const path = "/v8/management/credentials/models?name=" + encodeURIComponent(f.id);
        const answer = await askHub(path, o.target.mgmtKeyVar) as { models: { id: string }[] };
        const ids = answer.models.map(m => m.id);
        if (!ids.length || ids.some(id => typeof id !== "string" || !id.trim())) throw Error();
        models.set(f.id, ids);
      } catch (error) {
        o.log("models of claude " + accountLabel(f) + " unreadable: " + (error instanceof Miss ? error.message : UNCLEAR));
      }
    }));
    const { found, malformed } = troubles(files, now, full, answered, models);
    accounts = found;
    if (!malformed) checked = files.filter(valid);
    const lines = found.map(a => a.title);
    if (malformed) lines.push("hub accounts unreadable: " + miss("hub accounts", "the hub's accounts", "hub",
      new Miss(malformed + " of " + files.length + " entries the check could not understand")));
    o.log(lines.join("; ") || "hub accounts ok");
  } catch (error) {
    o.log("hub accounts unreadable: " + miss("hub accounts", "the hub's accounts", "hub", error));
  }

  const record = o.state + "/last-run-missed.json", last = lastMissed(record);
  for (const source of sources) {
    let label: string = source;
    let name = source === "latest" ? "the newest T3 nightly on GitHub" : "the version of the installed T3";
    let step = source === "latest" ? "tag list" : "installed app";
    try {
      const tag = o[source]();
      if (!tag && source === "installed") { o.log("installed skipped (app absent)"); continue; }
      if (!tag || !nightly.test(tag)) throw new Miss("not a nightly version");
      label += " " + tag;
      name = "the model list of the " + (source === "latest" ? "newest T3 nightly " : "installed T3 ") + tag;
      step = "manifest on GitHub";
      const res = await get("https://raw.githubusercontent.com/" + repo + "/" + tag +
        "/apps/server/src/provider/model-manifest.json", {});
      if (source === "installed" && res.status === 404) { o.log(label + " skipped (manifest absent)"); continue; }
      const body = await json(res) as {
        currentModels: { claudeAgent: string[] };
        providers: { claudeAgent: { models: { slug: string }[] } };
      };
      const current = body.currentModels.claudeAgent;
      const models = body.providers.claudeAgent.models;
      if (!Array.isArray(current) || !current.length || !models.length) throw Error();
      const ids = new Set([...current, ...models.map(m => m.slug)]);
      for (const id of ids) if (typeof id !== "string" || !/^claude-[\w.-]+$/.test(id)) throw Error();
      if (!hub) { o.log(label + " unchecked (hub unreadable)"); continue; }
      const diff = [...ids].filter(id => !hub.has(id)).sort();
      const line = label + (diff.length ? " missing " + diff.join(", ") : " ok");
      o.log(line);
      const absent = diff.filter(id => {
        if (held.has(id)) return false;
        const hold = checked && modelHold(checked, id, o.now.getTime());
        if (!hold) return true;
        held.set(id, hold);
        return false;
      });
      if (absent.length) gaps.push(label + " missing " + absent.join(", "));
      for (const id of absent) missing.add(id);
    } catch (error) {
      // The installed app is read on this Mac; everything else here comes from GitHub, where a single miss is common.
      o.log(label + " unreadable: " + miss(source, name, step, error, step !== "installed app"));
    }
  }
  let posted = true;
  /** After the first failure nothing more is posted: what cannot be marked as posted would come again every run. */
  const post = (send: () => void) => {
    if (posted) try { send(); } catch { posted = false; o.log("alarm or state write failed"); }
  };
  // One id per source without its nightly tag, so a source that fails later the same day still alarms.
  const unreadable = (list: typeof unread, why: string) => post(() => alarm(o, "UNREADABLE: ", list.map(u =>
    ({ id: "unreadable " + u.id, title: u.name, details: ["Could not read " + u.text + (u.github ? why : "")] }))));
  const noRecord = " There is no usable record of the run before, so one miss is enough.";
  // A miss that cannot be compared with the run before alarms now: waiting for the next run could hide it for good.
  const due = unread.filter(u => !u.github || !last || last.includes(u.id)), first = unread.filter(u => !due.includes(u));
  const write = (missed: readonly string[]) => {
    try {
      mkdirSync(o.state, { recursive: true });
      writeFileSync(record + ".tmp", JSON.stringify(missed));
      renameSync(record + ".tmp", record);
      return true;
    } catch { return false; }
  };
  // Posted before the new record is written: a run killed in between leaves the old record, so the next miss is due again
  // and the day's file keeps it from being posted twice. The other way round, a success in the next run hid it for good.
  // A first miss must survive that kill too, so it joins the old record before the post; a source that is fine again then
  // stays on record as well, which only makes its next miss alarm one run early.
  if (last && due.length && first.length) write(sources.filter(s => last.includes(s) || first.some(u => u.id === s)));
  unreadable(due, last ? " The run before missed it too." : noRecord);
  const recorded = write(sources.filter(s => unread.some(u => u.id === s)));
  if (!recorded) o.log("record of missed reads not written");
  if (recorded) for (const u of first) o.log(u.id + ": first miss, no alarm unless the next run misses it too");
  // The next run cannot know about these, so they alarm now.
  else unreadable(first, noRecord);
  const ids = [...missing].sort().join(", ");
  if (ids) post(() => alarm(o, "MODEL GAP: ", [{ id: ids, title: ids,
    details: [...gaps, "The hub refuses these models until its catalog lists them.",
      ...(!checked ? ["Holds could not be checked."] : [])] }]));
  for (const hold of held.values()) post(() => alarm(o, "CLAUDE HELD: ", [hold], hold.emails, new Date(hold.until)));
  for (const a of accounts) post(() => alarm(o, "", [a], a.email ? [a.email] : []));
  return !posted || unread.length || !recorded ? 2 : missing.size || held.size || accounts.length ? 1 : 0;
}

/**
 * Held for the whole job: two runs at once would both read "nothing missed before" and both call a miss the first one.
 * A lock that cannot be opened (another user's file, say) must not silence the job for good, so that is not "taken".
 */
function runLock(state: string, name = "/run.lock"): (() => void) | "taken" | undefined {
  const path = state + name;
  try {
    mkdirSync(state, { recursive: true });
    const release = flockLock(path);
    if (release) return release;
    closeSync(openSync(path, "r+"));
    return "taken";
  } catch {}
}

/** The run that holds the lock, from the note it left there. Undefined unless the note is sound and its process still lives. */
function holder(state: string): { pid: number; since: Date } | undefined {
  try {
    const { pid, at } = JSON.parse(readFileSync(state + "/run.lock", "utf8")) as { pid: unknown; at: string };
    const since = new Date(at);
    if (since.toISOString() !== at || typeof pid !== "number" || !Number.isInteger(pid) || pid < 1) return;
    // A run takes the lock a moment before it writes its note. Until then the note is an earlier run's, whose process is gone,
    // unless another program has its number by now: see the second look in reportStuck.
    try { process.kill(pid, 0); } catch (error) { if ((error as { code?: string }).code !== "EPERM") return; }
    return { pid, since };
  } catch {} // read-failure: Do not report a stuck process without a verified PID.
}

const STUCK_MS = 30 * 60_000;
/** A run takes a few minutes at most. A stuck one cannot say so itself, so a run that finds it at work does. */
function reportStuck(o: Pick<Options, "inbox" | "state" | "now" | "log">) {
  const found = holder(o.state);
  if (!found) return o.log("its lock file does not say since when: no alarm about it");
  if (o.now.getTime() - found.since.getTime() <= STUCK_MS) return;
  // A run that has just taken the lock has written its own note a second later. Only a note that stays is the holder's.
  Bun.sleepSync(1000);
  const again = holder(o.state);
  if (again?.pid !== found.pid || again.since.getTime() !== found.since.getTime()) return;
  // Two waiting runs at once would both find today's alarm unposted, so one leaves it to the other. Held until this process ends.
  if (runLock(o.state, "/stuck.lock") === "taken") return;
  const zone = { timeZone: "Asia/Jerusalem" };
  const since = found.since.toLocaleDateString("en-GB", { ...zone, day: "numeric", month: "short" }) + ", "
    + found.since.toLocaleTimeString("en-GB", { ...zone, hour: "2-digit", minute: "2-digit" }) + " IST";
  o.log("it has been at work since " + since + ", so it is stuck: posted once a day");
  try {
    alarm(o, "STUCK: ", [{ id: "stuck run", title: "the model check", details: [
      "The model check has been stuck since " + since + ", and nothing was checked since: neither the models nor the hub's accounts.",
      "Process " + found.pid + " on the Mac that runs this check is in the way. Once it has ended, the next run checks again."] }]);
  } catch { o.log("alarm or state write failed"); }
}

if (import.meta.main) {
  const options = { inbox: { type: "string" }, state: { type: "string" }, "git-timeout": { type: "string" } } as const;
  let args;
  try {
    args = parseArgs({ options }).values;
    if (!/^[1-9]\d{0,3}$/.test(args["git-timeout"] ??= "30")) throw Error();
  } catch {
    writeOut(process.argv.includes("--inbox") && process.argv.at(-1) !== "--inbox"
      ? "Usage: modelcheck --inbox <path> [--state <directory>] [--git-timeout <seconds>]" : "--inbox is required");
    process.exit(2);
  }
  if (!args.inbox?.trim()) {
    writeOut("--inbox is required");
    process.exit(2);
  }
  const now = new Date(), inbox = args.inbox;
  const state = args.state ?? home + "/.local/state/tokenlayer/modelcheck";
  const gitLimitS = Number(args["git-timeout"]);
  const lock = runLock(state);
  if (lock === "taken") {
    writeOut("another run of the model check is at work: this one checked and posted nothing");
    reportStuck({ inbox, state, now, log: writeOut });
    // 0 would say all is well and 1 that something was found. Like every other run without a full answer, this is 2.
    process.exit(2);
  }
  if (!lock) writeOut("run lock not usable: going on without it");
  process.exitCode = await check({
    target: hubTarget(), now, log: writeOut, latest: () => latest(gitLimitS), installed, inbox, state, stored: statePath(),
    get: (url, headers) => fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(GET_LIMIT_S * 1000) }),
  });
  // Two jobs of their own on the same schedule: each handles its own failures and never changes the exit code above.
  // The credits have a few seconds at most, so the list after them is never held up for longer.
  const hung = await creditAlarms({ state, now, log: writeOut, post: creditPost({ inbox, state, now }) });
  await dailyCodexLong({ inbox, state, now, log: writeOut, read: readLive });
  lock?.();
  if (hung) process.exit();
}
