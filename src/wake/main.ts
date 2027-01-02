// launchd job on both Macs, every 45 s: when an account serves again, send "Continue where you left off." to the agents'
// threads that the hub's refusal stopped; after a relaunch of T3, tell the orc inbox and continue what it cut and T3 left.
// `--dry-run` prints what it would do and why. It sends, posts and writes nothing.
import { appendFileSync, closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { servingPath } from "../fable/serving";
import { flockLock } from "../lib/flock";
import { writeErr, writeOut } from "../lib/egress";
import { hubSSH } from "../usage/vendor-transfer";
import { readServer } from "./relaunch";
import { describe, NotStarted, pass } from "./run";
import { cutThreads, outcome, stoppedThreads } from "./threads";

const args = process.argv.slice(2), dryRun = args.includes("--dry-run"), env = process.env;
if (args.some(a => a !== "--dry-run")) { writeErr("wake: only --dry-run"); process.exit(2); }
const home = homedir(), dir = env.TOKENLAYER_WAKE_DIR ?? join(home, ".config/tokenlayer");
const machine = env.TOKENLAYER_MACHINE, base = env.TOKENLAYER_WAKE_T3_BASE ?? join(home, ".t3");
if (machine !== "m1" && machine !== "m4") { writeErr("wake: TOKENLAYER_MACHINE must be m1 or m4"); process.exit(2); }

async function run(argv: string[], timeout: number) {
  // Throws at once when the program is not there or may not be run.
  const start = () => { try { return Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout, cwd: home }); } catch { throw new NotStarted(); } };
  const p = start();
  const [out, code] = [await new Response(p.stdout).text(), await p.exited];
  if (code !== 0) throw Error("command failed");
  return out;
}
/** Replaced whole, so a reader never sees half a file. */
function save(path: string, text: string) {
  const temp = `${path}.${process.pid}.tmp`, fd = openSync(temp, "w", 0o600);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
}
let release: (() => void) | null | undefined;
if (!dryRun) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  release = flockLock(join(dir, "wake.lock"));
  if (!release) { writeErr("wake: another run is at it"); process.exit(1); }
}
const state = join(base, "userdata/statev2.sqlite");
// The hub and its controller run on the M1. The M4 reads the files there over ssh, the way it already sends usage readings.
const fromM1 = (command: string) => run(hubSSH(`cd "$HOME/.config/tokenlayer" && ${command}`), 20_000);
const result = await pass({
  now: Date.now, machine, dir, dryRun, save, log: writeErr,
  server: () => readServer(join(base, "userdata/server-runtime.json"), state, Date.now()),
  serving: async () => machine === "m1" || env.TOKENLAYER_SERVING_FILE ? readFileSync(servingPath(), "utf8") : fromM1("cat hub-serving.json"),
  threads: (since, only) => stoppedThreads(state, since, only),
  cuts: (previous, startedAt, only) => cutThreads(state, previous, startedAt, only),
  outcome: (id, run) => outcome(state, id, run),
  send: async (id, message) => { await run([env.TOKENLAYER_WAKE_T3 ?? join(base, "bin/t3"), "thread", "send", id, message, "--base-dir", base], 30_000); },
  // The M1's own outbox reaches the M4 once an hour, so the M4 reads the M1's files itself and posts for both Macs.
  ...(machine === "m4" ? { other: async () => env.TOKENLAYER_WAKE_M1_RECORD ? readFileSync(env.TOKENLAYER_WAKE_M1_RECORD, "utf8") : fromM1("cat wake-relaunch.json && { cat wake-back.json 2>/dev/null || true; }") } : {}),
  // Never created here: a wrong path must fail, not make a file nobody reads.
  post: (inbox, text) => {
    const fd = openSync(inbox, constants.O_WRONLY | constants.O_APPEND);
    try { appendFileSync(fd, text); } finally { closeSync(fd); }
  },
});
const { status, posted } = result;
if (dryRun) for (const text of describe(result)) writeOut(text);
else if (status.woke || status.problem || status.waiting || status.held || posted.length) writeOut(JSON.stringify({ ...status, posted: posted.length }));
release?.();
process.exit(status.problem ? 1 : 0);
