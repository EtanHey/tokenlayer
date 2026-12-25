import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { statePath } from "../fable/storage";
import { hubTarget, type Target } from "../hubupdate/target";
import { loadEnvFiles } from "../lib/env";
import { sanitizeNaming, writeOut } from "../lib/egress";
import { storedFull, troubles, type Trouble } from "./accounts";
import { dailyCodexLong, readLive } from "./codex-long";

const repo = "pingdotgg/t3code";
const nightly = /^v\d+\.\d+\.\d+-nightly\.(\d{8})\.(\d+)$/;
const plist = "/Applications/T3 Code (Nightly).app/Contents/Info.plist";
const home = homedir();

export function newest(tags: string[]) {
  // Compare the build date and sequence, even across release number changes.
  const builds = tags.map(t => t.match(nightly)).filter(m => m !== null);
  const latest = builds.sort((a, b) => Number(b[1]) - Number(a[1]) || Number(b[2]) - Number(a[2]))[0];
  if (!latest) throw Error("no nightlies");
  return latest[0];
}

function latest() {
  const refs = execFileSync("git", ["ls-remote", "--tags", "--refs", "https://github.com/" + repo, "v*-nightly.*"],
    { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 8 << 20 });
  return newest(refs.split("\n").map(line => line.split("refs/tags/")[1] ?? ""));
}

function installed() {
  if (!existsSync(plist)) return;
  return "v" + execFileSync("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", plist],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

type Options = {
  target: Target; inbox: string; state: string; now: Date; log: (message: string) => void;
  /** The Fable controller's state file. */
  stored: string;
  latest: () => string; installed: () => string | undefined;
  get: (url: string, headers: HeadersInit) => Promise<Response>;
};

/** Posts when at least one of the ids is new that day. Only the address the alarm is about gets past the redactor. */
function alarm(o: Options, ids: string[], title: string, details: string[], email: string | null = null) {
  const zone = { timeZone: "Asia/Jerusalem" };
  const day = o.now.toLocaleDateString("sv-SE", zone);
  const time = o.now.toLocaleTimeString("en-GB", { ...zone, hour: "2-digit", minute: "2-digit" });
  mkdirSync(o.state, { recursive: true });
  const file = o.state + "/" + day;
  const seen = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  const fresh = ids.filter(id => !seen.includes(id));
  if (!fresh.length) return;
  const heading = "### hub-modelcheck -> @orc @t3code-lead (" + time + " IST) " + title;
  appendFileSync(o.inbox, sanitizeNaming(["", heading, ...details, ""].join("\n"), email ? [email] : []));
  appendFileSync(file, fresh.join("\n") + "\n");
}

export async function check(o: Options) {
  const errors: string[] = [], gaps: string[] = [];
  const missing = new Set<string>();
  let hub: Set<string> | undefined;
  try {
    const key = loadEnvFiles([o.target.envFile], {})[o.target.accessKeyVar];
    if (!key) throw Error();
    const res = await o.get(o.target.hubUrl + "/v1/models", { Authorization: "Bearer " + key });
    if (!res.ok) throw Error();
    const { data } = await res.json() as { data: { id: string }[] };
    hub = new Set(data.map(row => {
      if (typeof row.id !== "string" || !row.id.trim()) throw Error();
      return row.id;
    }));
  } catch {
    errors.push("hub /v1/models");
    o.log("hub /v1/models unreadable");
  }

  let accounts: Trouble[] = [];
  try {
    const key = loadEnvFiles([o.target.envFile], {})[o.target.mgmtKeyVar];
    if (!key) throw Error();
    const res = await o.get(o.target.hubUrl + "/v8/management/credentials", { Authorization: "Bearer " + key });
    if (!res.ok) throw Error();
    const { files } = await res.json() as { files: unknown[] };
    const now = o.now.getTime();
    let full = new Set<string>();
    // Without the file, only the hub's own readings count.
    try { full = storedFull(JSON.parse(readFileSync(o.stored, "utf8")), now); } catch {}
    const { found, malformed } = troubles(files, now, full);
    accounts = found;
    if (malformed) errors.push("hub accounts");
    const lines = found.map(a => a.title);
    if (malformed) lines.push(malformed + " hub accounts unreadable");
    o.log(lines.join("; ") || "hub accounts ok");
  } catch {
    errors.push("hub accounts");
    o.log("hub accounts unreadable");
  }

  for (const source of ["latest", "installed"] as const) {
    let label: string = source;
    try {
      const tag = o[source]();
      if (!tag && source === "installed") { o.log("installed skipped (app absent)"); continue; }
      if (!tag || !nightly.test(tag)) throw Error();
      label += " " + tag;
      const res = await o.get("https://raw.githubusercontent.com/" + repo + "/" + tag +
        "/apps/server/src/provider/model-manifest.json", {});
      if (source === "installed" && res.status === 404) { o.log(label + " skipped (manifest absent)"); continue; }
      if (!res.ok) throw Error();
      const body = await res.json() as {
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
      if (diff.length) gaps.push(line);
      for (const id of diff) missing.add(id);
    } catch {
      errors.push(label);
      o.log(label + " unreadable");
    }
  }
  try {
    const ids = [...missing].sort().join(", ");
    if (ids) alarm(o, [ids], "MODEL GAP: " + ids,
      [...gaps, "The hub refuses these models until its catalog lists them."]);
    for (const a of accounts) alarm(o, [a.id], a.title, a.details, a.email);
    // One id per source without its nightly tag, so a source that fails later the same day still alarms.
    const sources = errors.map(e => "unreadable " + e.replace(/ v\d.*$/, ""));
    if (errors.length) alarm(o, sources, "UNREADABLE", ["Could not read " + errors.join(", ")]);
  } catch {
    o.log("alarm or state write failed");
    return 2;
  }
  return errors.length ? 2 : missing.size || accounts.length ? 1 : 0;
}

if (import.meta.main) {
  const options = { inbox: { type: "string" }, state: { type: "string" } } as const;
  let args;
  try {
    args = parseArgs({ options }).values;
  } catch {
    writeOut(process.argv.includes("--inbox") && process.argv.at(-1) !== "--inbox"
      ? "Usage: modelcheck --inbox <path> [--state <directory>]" : "--inbox is required");
    process.exit(2);
  }
  if (!args.inbox?.trim()) {
    writeOut("--inbox is required");
    process.exit(2);
  }
  const now = new Date(), inbox = args.inbox;
  const state = args.state ?? home + "/.local/state/tokenlayer/modelcheck";
  process.exitCode = await check({
    target: hubTarget(), now, log: writeOut, latest, installed, inbox, state, stored: statePath(),
    get: (url, headers) => fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(20000) }),
  });
  // Its own job on the same schedule: it handles its own failures and never changes the exit code above.
  await dailyCodexLong({ inbox, state, now, log: writeOut, read: readLive });
}
