import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { connect } from "node:net";
import { kegState, versionPattern, versions } from "./core";
import { gate, type GateDeps, type GateResult } from "./gate";
import { command, CommandError, describeProbe, failure, probeOk, READ_LIMITS, retried, type ProbeAttempt, type ProbeReport, type Timing } from "./probe";
import type { Target } from "./target";
export { probeOk } from "./probe";

import { replaceFileSync } from "../lib/atomic-write";
import { flockLock, type Lock } from "../lib/flock";
export { flockLock, type Lock } from "../lib/flock";
/** Connect to 127.0.0.1:port and hang up. Only "refused" proves that nothing listens. */
export type Connect = (port: number, timeout?: number) => Promise<"open" | "refused" | "unknown">;
export const tcpConnect: Connect = (port, timeout = 2_000) => new Promise(resolve => {
  const socket = connect({ host: "127.0.0.1", port });
  const done = (r: "open" | "refused" | "unknown") => { clearTimeout(timer); socket.destroy(); resolve(r); };
  const timer = setTimeout(() => done("unknown"), timeout);
  socket.on("connect", () => done("open"));
  socket.on("error", error => done((error as { code?: string }).code === "ECONNREFUSED" ? "refused" : "unknown"));
});
export type Deps = GateDeps & { uid: number; pid?: number; alive: (pid: number) => boolean; env: Record<string, string | undefined>; log: (line: string) => void; lock?: Lock; connect?: Connect };
/** A listener observation: one PID, verified absence, or unknown (failed, ambiguous or several PIDs). */
type Listener = number | "none" | "unknown";
type Step = "saving" | "upgrading" | "rechecking" | "restarting" | "verifying" | "probing" | "rolling_back";
/** A long external command, recorded before waiting on it, so a later run can tell whether it outlived its run. */
type Child = { cmd: string; pid: number; start?: string; since: string };
type Journal = {
  id: string; from: string; to: string; step: Step; startedAt: string; updatedAt: string; oldPid?: number; kegsBefore?: string[];
  configSha?: string; plistSha?: string; configMode?: number; plistMode?: number; child?: Child; aside?: string[];
  reason?: string; failedStep?: Step; markFailed?: boolean; halt?: string; pendingSince?: string;
  upgradeProbe?: ProbeReport; rollbackProbe?: ProbeReport;
};
type State = {
  failed?: Record<string, { at: string; reason: string; step: string }>; lastSuccessAt?: string;
  lastSuccess?: { id: string; from: string; to: string; at: string }; halted?: { at: string; reason: string; version?: string; commandError?: HaltFailure; opt?: Opt };
  journal?: Journal; last?: unknown; cleared?: { at: string; what: string }[];
};
type Fail = ReturnType<typeof failure>;
type CheckFailure =
  | "cellar_unreadable" | "brew_info_unparsable" | "backup_hash_missing" | "backup_unreadable" | "backup_corrupt"
  | "restore_failed" | "restore_unverified" | "rollback_link_mismatch" | "rollback_inconsistent"
  | "rollback_not_running" | "rollback_probe_failed" | "rollback_unexpected";
type HaltFailure = NonNullable<Fail> | { step: CheckFailure; kind: "check_failed"; probe?: ProbeReport };
class HubCheckError extends Error {
  constructor(readonly step: CheckFailure, readonly probe?: ProbeReport) { super(step); }
}
export type Result = {
  mode: "enabled" | "dry_run"; checkedAt: string; decision: string; reason?: string; what?: string; refresh?: string; refreshError?: Fail; versionError?: Fail; runningError?: Fail;
  forced?: { reason: string; waitedMs: number; limitMs: number; gate: string };
  installed?: string | null; available?: string | null; gate?: GateResult; recheck?: GateResult;
  upgrade?: { id: string; from: string; to: string; step?: string; commandError?: Fail; probe?: ProbeReport; rollbackProbe?: ProbeReport };
  failedVersions?: string[]; lastSuccessAt?: string; halted?: State["halted"];
  /** Every Homebrew step of this run, in order: total duration and tries (see `READ_LIMITS`, `LINK_LIMITS`). */
  timings?: Timing[];
};
type Opt = { version?: string; runnable: boolean | "unknown"; repaired?: boolean };

export const LOUD = ["rollback_failed", "halted", "rollback_pending", "command_still_running", "locked", "interrupted_run_pending"];

/** The new version failed real requests, its version check, or never came up: its rollback may cut a stream sooner. */
const UNHEALTHY = new Set(["probe_failed", "version_mismatch", "version_unreadable", "listener_timeout"]);

// Homebrew must not delete the old keg (rollback source), touch other formulae, or auto-update mid-run.
const brewEnv = { HOMEBREW_NO_INSTALL_CLEANUP: "1", HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK: "1", HOMEBREW_NO_ENV_HINTS: "1" };
/** `brew update`: one try; a failed refresh already ends the run safely. */
const UPDATE_LIMITS = [120_000];
/**
 * `brew link` / `brew unlink`: 120 s and one try. They change the prefix, and the runner waits only for the process it
 * spawned, not for anything that process started: a second try could overlap a write of the first. A timed-out one
 * fails the rollback as any other failure does (put back, opt check, halt).
 */
const LINK_LIMITS = [120_000];


const enabledFile = (path: string) => { try { return readFileSync(path, "utf8").trim() === "enabled"; } catch { return false; } }; // read-failure: An unreadable switch never enables updates.
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const newer = (a: string, b: string) => {
  const x = a.split(/[._]/).map(Number), y = b.split(/[._]/).map(Number);
  return (Array.from({ length: Math.max(x.length, y.length) }, (_, i) => (x[i] ?? 0) - (y[i] ?? 0)).find(n => n !== 0) ?? 0) > 0;
};
/** A fresh name each time: beside the hub's own config no fixed name is ours. */
const writeAtomic = (path: string, data: string | Buffer, mode: number) => replaceFileSync(path, data, mode, `${path}.${randomUUID()}`);
function privateDir(path: string) { mkdirSync(path, { recursive: true, mode: 0o700 }); chmodSync(path, 0o700); }

function baseResult(d: Deps, t: Target): Result {
  return { mode: enabledFile(t.enableFile) ? "enabled" : "dry_run", checkedAt: new Date(d.now()).toISOString(), decision: "busy_unknown" };
}
/** Runs `body` holding the run lock with the loaded state; saves the state afterwards. */
async function withState(d: Deps, t: Target, base: Result, body: (state: State, save: () => void) => Promise<Result>): Promise<Result> {
  try { privateDir(t.stateDir); } catch { return { ...base, reason: "state_dir_unwritable" }; }
  const release = (d.lock ?? flockLock)(join(t.stateDir, "run.lock"));
  if (!release) return { ...base, decision: "locked", reason: "another_run_holds_the_lock" };
  let failed = false;
  try {
    const path = join(t.stateDir, "state.json"); let state: State = {};
    if (existsSync(path)) try { state = JSON.parse(readFileSync(path, "utf8")); } catch { return { ...base, reason: "state_unreadable" }; } // read-failure: Stop before saving over unknown state.
    const save = () => writeAtomic(path, JSON.stringify(state) + "\n", 0o600);
    const out = await body(state, save);
    Object.assign(out, { failedVersions: Object.keys(state.failed ?? {}), lastSuccessAt: state.lastSuccessAt, halted: state.halted });
    return out;
  } catch (error) { failed = true; throw error; }
  finally {
    try { release(); } catch (error) {
      if (!failed) throw error;
      d.log(JSON.stringify({ event: "unlock_failed", at: new Date(d.now()).toISOString() }));
    }
  }
}

export async function run(d: Deps, t: Target): Promise<Result> {
  const base = baseResult(d, t);
  return withState(d, t, base, async (state, save) => {
    const r = new Run(d, t, state, base.mode === "enabled", base, save);
    const out = await r.decide();
    out.timings = r.timings;
    // Preserve the interrupted run on disk until recovery can establish lock ownership.
    if (out.decision === "command_still_running" && out.reason === "brew_lock_unknown") return out;
    state.last = out; save();
    return out;
  });
}

/** Clear one failed version, or the halt, by hand; recorded in `cleared` and logged. */
export async function clear(d: Deps, t: Target, what: { failed?: string; halt?: boolean }): Promise<Result> {
  const base = baseResult(d, t);
  return withState(d, t, base, async (state, save) => {
    const at = new Date(d.now()).toISOString(); let label: string | undefined;
    if (what.failed && state.failed?.[what.failed]) { delete state.failed[what.failed]; label = `failed:${what.failed}`; }
    else if (what.halt && state.halted) { label = `halt:${state.halted.reason}`; delete state.halted; }
    if (!label) return { ...base, decision: "nothing_to_clear" };
    (state.cleared ??= []).push({ at, what: label }); save();
    d.log(JSON.stringify({ event: "cleared", at, what: label }));
    return { ...base, decision: "cleared", what: label };
  });
}

class Run {
  constructor(readonly d: Deps, readonly t: Target, readonly state: State, readonly enabled: boolean, readonly base: Result, readonly save: () => void) {}
  at = () => new Date(this.d.now()).toISOString();
  log(event: string, fields: Record<string, unknown>) { this.d.log(JSON.stringify({ event, at: this.at(), ...fields })); }
  /** Record the step before doing it, so a killed run leaves the step it died in. */
  step(j: Journal, step: Step) { j.step = step; j.updatedAt = this.at(); this.state.journal = j; this.save(); this.log("step", { id: j.id, step, from: j.from, to: j.to }); }
  timings: Timing[] = [];
  /** Every Homebrew command goes through here: tried again only on timeout, per `limits`; timed into `timings`. */
  brew(args: string[], limits: number[]) { return retried(this.d.run, ["brew", ...args], limits, brewEnv, this.d.now, this.timings); }
  read(args: string[]) { return this.brew(args, READ_LIMITS); }
  async info() {
    const text = await this.read(["info", "--json=v2", this.t.formula]);
    try { return kegState(text, this.t.formula); } catch { throw new HubCheckError("brew_info_unparsable"); }
  }
  backup(id: string) { return join(this.t.stateDir, "backups", id); }
  aside(j: Journal) { return join(this.backup(j.id), "aside"); }
  gateOptions() { return { confirmMs: this.t.confirmMs, pollMs: this.t.pollMs, waitMs: this.t.waitMs }; }

  /** A long command: its PID and start time go into the journal before we wait on it. */
  async long(j: Journal, cmd: string, args: string[], timeout: number, env?: Record<string, string | undefined>, onFailureOutput?: (stdout: string) => void) {
    let saveFailure: { error: unknown } | undefined;
    const record = (operation: "start" | "clear") => {
      try { this.save(); } catch (error) {
        saveFailure ??= { error };
        this.log("save_failed", { id: j.id, cmd, operation });
      }
    };
    const onSpawn = (pid: number) => {
      j.child = { cmd, pid, since: this.at() }; this.save();
      void this.procStart(pid).then(start => { if (start && j.child?.pid === pid) { j.child.start = start; record("start"); } });
    };
    let output: string;
    try { output = await command(this.d.run, args, timeout, env, cmd, onSpawn, onFailureOutput); }
    finally { if (j.child) { delete j.child; record("clear"); } }
    // Only a successful command reaches here. Never roll back while it is running.
    if (saveFailure) throw saveFailure.error;
    return output;
  }
  async procStart(pid: number) { try { return (await command(this.d.run, ["ps", "-o", "lstart=", "-p", String(pid)])).trim() || undefined; } catch { return undefined; } }
  /**
   * "gone" only when the PID is dead or now belongs to a process with a different start time (PID reuse).
   * A live PID whose start time cannot be read, or was never recorded, is "unknown" and counts as running.
   */
  async childState(c: Child): Promise<"alive" | "gone" | "unknown"> {
    if (!this.d.alive(c.pid)) return "gone";
    const start = await this.procStart(c.pid);
    if (start === undefined || c.start === undefined) return "unknown";
    return start === c.start ? "alive" : "gone";
  }
  /** Homebrew holds an flock on <prefix>/var/homebrew/locks/<formula>.formula.lock while it installs or links. */
  async brewLock(rack: string): Promise<"held" | "free" | "unknown"> {
    const path = join(dirname(dirname(rack)), "var/homebrew/locks", `${this.t.formula}.formula.lock`);
    return this.scanLocks([path]);
  }

  async scanLocks(args: string[]): Promise<"held" | "free" | "unknown"> {
    // -t suppresses warnings unless +w follows it. macOS can return 1 even with PIDs.
    let output = "";
    try {
      output = await this.d.run(["lsof", "-t", "+w", ...args], 15_000, undefined, undefined, text => { output = text; });
    } catch (error) {
      const failure = error as { status?: number; code?: string };
      if (failure?.status !== 1) return "unknown";
      if (failure.code === "LSOF_WARNING") {
        // Only a formula scan can prove absence. Check after lsof so a newly created lock blocks recovery.
        if (args.length === 1 && output === "") {
          try { lstatSync(args[0]); }
          catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return "free"; }
        }
        return "unknown";
      }
      if (output === "") return "free";
    }
    return /^\d+(?:\n\d+)*\n?$/.test(output) ? "held" : "unknown";
  }

  async brewBusy(seen: Result): Promise<Result | undefined> {
    const prefix = dirname(dirname(Bun.which("brew") ?? "/opt/homebrew/bin/brew"));
    const lock = await this.scanLocks(["+d", join(prefix, "var/homebrew/locks")]);
    if (lock !== "free") return { ...seen, decision: "brew_busy", reason: lock === "held" ? "brew_locks_held" : "brew_lock_unknown" };
  }

  async decide(): Promise<Result> {
    const { t, state, enabled, base } = this;
    if (state.halted) return { ...base, decision: "halted", reason: state.halted.reason };
    if (state.journal) {
      if (!enabled) return { ...base, decision: "interrupted_run_pending", reason: `journal_at_${state.journal.step}` };
      return (await this.fence(state.journal)) ?? this.recover(state.journal);
    }
    const busy = await this.brewBusy(base);
    if (busy) return busy;
    let refresh = "ok", refreshError: Fail, versionError: Fail, v: ReturnType<typeof versions> | undefined;
    try { await this.brew(["update"], UPDATE_LIMITS); } catch (error) { refresh = "failed"; refreshError = failure(error); }
    try { v = versions(await this.read(["info", "--json=v2", t.formula]), t.formula); } catch (error) { versionError = failure(error); }
    const seen: Result = { ...base, refresh, refreshError, versionError, installed: v?.installed ?? null, available: v?.available ?? null };
    if (!v) return { ...seen, reason: "version_unreadable" };
    if (v.newer) {
      if (state.failed?.[v.available]) return { ...seen, decision: "version_failed", reason: state.failed[v.available].reason };
      if (refresh !== "ok") return { ...seen, decision: "refresh_failed", reason: "refresh_failed" };
      if (state.lastSuccessAt && this.d.now() - Date.parse(state.lastSuccessAt) < t.minIntervalMs) return { ...seen, decision: "rate_limited", reason: "upgraded_within_interval" };
    }
    let rack: string;
    try { rack = await this.rack(); } catch (error) { return { ...seen, reason: "running_unreadable", runningError: failure(error) }; }
    const pid = await this.listener();
    if (pid === "unknown") return { ...seen, reason: "running_unreadable" };
    if (pid === "none") return { ...seen, decision: "running_mismatch", reason: "no_listener" };
    const running = await this.exe(rack, pid);
    if (running === "unknown") return { ...seen, reason: "running_unreadable" };
    if (running !== v.installed) return { ...seen, decision: "running_mismatch", reason: "running_is_not_linked_keg" };
    if (!v.newer) return { ...seen, decision: "up_to_date", reason: "installed_not_older" };
    const key = this.d.env[t.mgmtKeyVar];
    if (!this.d.env[t.accessKeyVar]) return { ...seen, decision: "busy_unknown", reason: "access_key_missing" };
    const g = await gate(this.d, t, key, this.gateOptions());
    if (g.verdict !== "idle") return { ...seen, decision: g.verdict, reason: g.reason, gate: g };
    if (!enabled) return (await this.brewBusy({ ...seen, gate: g })) ?? { ...seen, decision: "would_upgrade_now", reason: g.reason, gate: g };
    // If the running version fails the probe too, the probe (quota, upstream) is the problem, not the new version.
    if (!(await this.probe())) return { ...seen, decision: "probe_baseline_failed", reason: "probe_failed_on_running_version", gate: g };
    return this.upgrade({ ...seen, gate: g }, rack, v.installed, v.available, v.kegs, pid, key);
  }

  /** A command of the dead run may still be changing things: change nothing while it lives; halt if it lives too long. */
  async fence(j: Journal): Promise<Result | undefined> {
    const child = j.child ? await this.childState(j.child) : "gone";
    const live = child !== "gone";
    let lock: "held" | "free" | "unknown" = "free";
    if (!live) { try { lock = await this.brewLock(await this.rack()); } catch { lock = "unknown"; } } // no Cellar, no proof the lock is free
    if (!live && lock === "free") { if (j.child) { delete j.child; this.save(); } return undefined; }
    const reason = live ? j.child!.cmd : lock === "held" ? "brew_lock_held" : "brew_lock_unknown";
    const since = Date.parse(live ? j.child!.since : j.updatedAt ?? j.startedAt);
    if (this.d.now() - since > this.t.orphanHaltMs) {
      this.state.halted = { at: this.at(), reason: "orphan_command", version: j.to };
      this.log("halted", { id: j.id, reason: "orphan_command", command: reason, pid: live ? j.child!.pid : undefined });
      return { ...this.base, decision: "halted", reason: "orphan_command" };
    }
    this.log("command_still_running", { id: j.id, command: reason, pid: live ? j.child!.pid : undefined, identified: live ? child === "alive" : undefined, step: j.step });
    return { ...this.base, decision: "command_still_running", reason };
  }

  async rack() {
    const rack = (await this.read(["--cellar", this.t.formula])).trim();
    if (!rack.startsWith("/") || !rack.endsWith(`/${this.t.formula}`) || rack.includes("..")) throw new HubCheckError("cellar_unreadable");
    return rack;
  }
  /**
   * The one PID listening on the port, "none" only when lsof finds nothing AND a TCP connect is refused, otherwise
   * "unknown" (lsof failed or timed out, odd output, several PIDs, or the port answers while lsof sees nobody).
   */
  async listener(until = Infinity): Promise<Listener> {
    let out = "";
    try { out = await command(this.d.run, ["lsof", "-nP", `-iTCP:${this.t.port}`, "-sTCP:LISTEN", "-Fp"], this.lookTimeout(until)); }
    catch (error) { if (!(error instanceof CommandError && error.kind === "nonzero")) return "unknown"; } // exit 1: no match, or an error
    const pids = [...new Set(out.match(/^p\d+$/gm) ?? [])];
    if (pids.length === 1) return Number(pids[0].slice(1));
    if (pids.length > 1 || out.trim()) return "unknown";
    const left = until - this.d.now();
    if (left <= 0) return "unknown";
    return (await (this.d.connect ?? tcpConnect)(this.t.port, Math.min(2000, left))) === "refused" ? "none" : "unknown";
  }
  lookTimeout(until: number) { return until === Infinity ? undefined : Math.max(1, Math.min(1000, until - this.d.now())); }
  /** The keg version the process was executed from (the kernel resolves the opt symlink), "foreign" if not one of ours, or "unknown". */
  async exe(rack: string, pid: number, until = Infinity): Promise<string | "foreign" | "unknown"> {
    let out: string; try { out = await command(this.d.run, ["lsof", "-nP", "-p", String(pid), "-a", "-d", "txt", "-Fn"], this.lookTimeout(until)); } catch { return "unknown"; }
    const path = out.split("\n").find(l => l.startsWith("n"))?.slice(1);
    if (!path) return "unknown";
    if (!path.startsWith(rack + "/")) return "foreign";
    const version = path.slice(rack.length + 1).split("/")[0]; return versionPattern.test(version) ? version : "foreign";
  }
  /** A new listener PID (different from `old`); "none" and "unknown" both mean keep waiting. */
  async waitListener(old: number | undefined): Promise<number | undefined> {
    const start = this.d.now();
    for (;;) {
      const pid = await this.listener(); if (typeof pid === "number" && pid !== old) return pid;
      if (this.d.now() - start >= this.t.restartWaitMs) return undefined;
      await this.d.sleep(1_000);
    }
  }
  restart(j: Journal) { return this.long(j, "launchctl_kickstart", ["launchctl", "kickstart", "-k", `gui/${this.d.uid}/${this.t.label}`], 60_000); }
  probeEnv() {
    return { ANTHROPIC_BASE_URL: this.t.hubUrl, ANTHROPIC_API_KEY: this.d.env[this.t.accessKeyVar], ANTHROPIC_AUTH_TOKEN: undefined, [this.t.mgmtKeyVar]: undefined, [this.t.accessKeyVar]: undefined };
  }
  async probe(): Promise<boolean> {
    try { return probeOk(await command(this.d.run, this.t.probe, this.t.probeTimeoutMs, this.probeEnv(), "probe")); }
    catch { return false; }
  }
  async servingPid(rack: string, expected: string, deadline: number, pid: number, confirmingRestart: boolean) {
    const until = Math.min(deadline, this.d.now() + 5000);
    let replacement = confirmingRestart ? pid : undefined;
    let failure: "no_listener" | "unreadable" = "unreadable";
    while (this.d.now() < until) {
      const current = await this.listener(until);
      failure = current === "none" ? "no_listener" : "unreadable";
      if (typeof current === "number" && this.d.now() < until) {
        if (replacement !== undefined && current !== replacement) return "second_restart";
        if (current !== pid) replacement = current;
        const version = await this.exe(rack, current, until);
        if (this.d.now() >= until) break;
        if (version === expected) return current;
        if (version !== "unknown") return "wrong_version";
      }
      if (this.d.now() + 1000 >= until) break;
      await this.d.sleep(1000);
    }
    return this.d.now() >= deadline ? "deadline" : failure;
  }
  /** Start on a fixed cadence, with a shared deadline across attempts. Each child is reaped before the next. */
  async probeReady(j: Journal, phase: "upgrade" | "rollback", rack: string, pid: number): Promise<boolean> {
    const { probeReadyAttempts, probeReadyIntervalMs, probeReadyWindowMs, probeTimeoutMs } = this.t;
    const start = this.d.now(), deadline = start + probeReadyWindowMs;
    const key = phase === "upgrade" ? "upgradeProbe" : "rollbackProbe";
    const report: ProbeReport = { tries: 0, attempts: [] };
    j[key] = report;
    const secrets = [this.d.env[this.t.accessKeyVar], this.d.env[this.t.mgmtKeyVar]]
      .filter((value): value is string => !!value).sort((a, b) => b.length - a.length);
    const env = this.probeEnv();
    const expected = phase === "upgrade" ? j.to : j.from;
    const fail = (reason: NonNullable<ProbeReport["verificationFailure"]>) => {
      report.verificationFailure = reason;
      this.save();
      return false;
    };
    let confirmingRestart = false, next = start, triesLeft = probeReadyAttempts;
    while (triesLeft-- > 0) {
      if (next >= deadline) return fail("deadline");
      const delay = next - this.d.now();
      if (delay > 0) await this.d.sleep(delay);
      const remaining = deadline - this.d.now();
      if (remaining <= 0) return fail("deadline");
      next += probeReadyIntervalMs;
      let attempt: ProbeAttempt, failedOutput = "";
      try {
        const timeout = Math.min(probeTimeoutMs, probeReadyIntervalMs, remaining);
        const output = await this.long(j, "probe", this.t.probe, timeout, env, stdout => { failedOutput = stdout; });
        attempt = describeProbe(output, secrets);
      } catch (error) {
        if (!(error instanceof CommandError)) throw error;
        attempt = describeProbe(failedOutput, secrets, error.kind);
      }
      report.tries = report.attempts.push(attempt);
      this.save();
      if (attempt.error === undefined) {
        const current = await this.servingPid(rack, expected, deadline, pid, confirmingRestart);
        if (typeof current !== "number") return fail(current);
        if (current !== pid) {
          confirmingRestart = true;
          triesLeft = 2;
          next = this.d.now();
          if (deadline - next < Math.min(probeTimeoutMs, probeReadyIntervalMs)) return fail("deadline");
          pid = current;
          continue;
        }
        if (report.tries > 1) this.log("probe_ready", { id: j.id, phase, probe: report });
        return true;
      }
      this.log("probe_attempt_failed", { id: j.id, phase, try: report.tries, attempt });
      if (confirmingRestart) {
        if (!triesLeft) return fail("confirmation_failed");
        const current = await this.servingPid(rack, expected, deadline, pid, true);
        if (typeof current !== "number") return fail(current);
      }
    }
    return false;
  }
  files() {
    const config = readFileSync(this.t.configPath), plist = readFileSync(this.t.plistPath);
    return { config, plist, configSha: sha(config), plistSha: sha(plist), configMode: statSync(this.t.configPath).mode & 0o7777, plistMode: statSync(this.t.plistPath).mode & 0o7777 };
  }
  sameFiles(j: Journal) { try { const f = this.files(); return f.configSha === j.configSha && f.plistSha === j.plistSha; } catch { return false; } }
  /** Put the saved config and plist back (bytes and mode) wherever they differ, and prove it by hash. */
  restoreFiles(j: Journal) {
    for (const [path, name, hash, mode] of [[this.t.configPath, "config", j.configSha, j.configMode], [this.t.plistPath, "plist", j.plistSha, j.plistMode]] as const) {
      if (!hash) throw new HubCheckError("backup_hash_missing");
      let current: string | undefined; try { current = sha(readFileSync(path)); } catch { /* missing counts as different */ } // read-failure: An unknown hash forces restoration from the verified backup.
      let currentMode: number | undefined; try { currentMode = statSync(path).mode & 0o7777; } catch { /* idem */ } // read-failure: Unknown permissions also force restoration.
      if (current === hash && currentMode === mode) continue;
      let bytes: Buffer;
      try { bytes = readFileSync(join(this.backup(j.id), name)); } catch { throw new HubCheckError("backup_unreadable"); }
      if (sha(bytes) !== hash) throw new HubCheckError("backup_corrupt");
      try { writeAtomic(path, bytes, mode ?? 0o644); } catch { throw new HubCheckError("restore_failed"); }
      let verified = false;
      try { verified = sha(readFileSync(path)) === hash; } catch { /* unreadable is unverified */ } // read-failure: A failed verification aborts the restore.
      if (!verified) throw new HubCheckError("restore_unverified");
      this.log("restored", { id: j.id, file: name });
    }
  }

  async upgrade(seen: Result, rack: string, from: string, to: string, kegsBefore: string[], oldPid: number, key: string | undefined): Promise<Result> {
    const busy = await this.brewBusy(seen);
    if (busy) return busy;
    const now = this.at(), id = `${now.replace(/[-:.]/g, "")}-${randomUUID().slice(0, 8)}`, dir = this.backup(id);
    const j: Journal = { id, from, to, step: "saving", startedAt: now, updatedAt: now, oldPid, kegsBefore };
    const upgrade = { id, from, to };
    this.step(j, "saving");
    try {
      privateDir(join(this.t.stateDir, "backups")); privateDir(dir);
      const f = this.files(); Object.assign(j, { configSha: f.configSha, plistSha: f.plistSha, configMode: f.configMode, plistMode: f.plistMode });
      writeAtomic(join(dir, "config"), f.config, 0o600); writeAtomic(join(dir, "plist"), f.plist, 0o600); this.save();
      await this.long(j, "ditto", ["ditto", `${rack}/${from}`, join(dir, "keg")], 300_000);
    } catch (error) {
      try { rmSync(dir, { recursive: true, force: true }); }
      catch { this.log("backup_cleanup_failed", { id }); }
      delete this.state.journal;
      this.log("failure", { id, reason: "save_failed", commandError: failure(error) });
      return { ...seen, decision: "save_failed", reason: "save_failed", upgrade: { ...upgrade, commandError: failure(error) } };
    }
    this.step(j, "upgrading");
    const began = this.d.now(); let upgradeError: { error: unknown } | undefined;
    try { await this.long(j, "brew_upgrade", ["brew", "upgrade", "--formula", this.t.formula], this.t.upgradeTimeoutMs, brewEnv); }
    catch (error) { upgradeError = { error }; }
    this.timings.push({ step: "brew_upgrade", ms: this.d.now() - began, tries: 1 });
    if (upgradeError) return this.rollback(seen, j, "upgrade_failed", { commandError: failure(upgradeError.error) });
    try { if ((await this.info()).linked !== to) return this.rollback(seen, j, "link_mismatch"); }
    catch (error) { return this.rollback(seen, j, "link_unreadable", { commandError: failure(error) }); }
    if (!this.sameFiles(j)) return this.rollback(seen, j, "config_changed", { halt: "config_changed" });
    this.step(j, "rechecking");
    // launchd KeepAlive may already have restarted the service on the new keg; that restart has happened. Only a
    // different PID or verified absence says so: an unknown listener is treated as unchanged and must pass the gate.
    const moved = (l: Listener) => l === "none" || (typeof l === "number" && l !== oldPid);
    let pid = await this.listener(), recheck: GateResult | undefined;
    if (!moved(pid)) {
      recheck = await gate(this.d, this.t, key, { confirmMs: this.t.recheckConfirmMs, pollMs: this.t.pollMs, waitMs: this.t.recheckWaitMs, fallbackWindowS: this.t.recheckFallbackWindowS, fallbackSamples: this.t.recheckFallbackSamples });
      pid = await this.listener();
      if (!moved(pid) && recheck.verdict !== "idle") return this.rollback({ ...seen, recheck }, j, "busy_before_restart", { markFailed: false });
    }
    const after = { ...seen, recheck };
    this.step(j, "restarting");
    if (moved(pid)) this.log("self_restart", { id, oldPid, pid });
    else try { await this.restart(j); } catch (error) { return this.rollback(after, j, "restart_failed", { commandError: failure(error) }); }
    const newPid = await this.waitListener(oldPid);
    if (newPid === undefined) return this.rollback(after, j, "listener_timeout");
    this.step(j, "verifying");
    const running = await this.exe(rack, newPid);
    if (running === "unknown") return this.rollback(after, j, "version_unreadable");
    if (running !== to) return this.rollback(after, j, "version_mismatch");
    this.step(j, "probing");
    const ready = await this.probeReady(j, "upgrade", rack, newPid);
    // The new version must not have rewritten its config or plist on start: that needs a person.
    if (j.upgradeProbe?.attempts.some(a => a.error === undefined) && !this.sameFiles(j)) {
      return this.rollback(after, j, "config_changed", { halt: "config_changed" });
    }
    if (!ready) return this.rollback(after, j, "probe_failed");
    const at = this.at();
    this.state.lastSuccessAt = at; this.state.lastSuccess = { id, from, to, at }; delete this.state.journal;
    this.prune(id); this.log("upgraded", { id, from, to });
    return { ...after, decision: "upgraded", reason: "probe_passed", upgrade: { ...upgrade, probe: j.upgradeProbe } };
  }

  /**
   * Back to `from`: restore its keg if Homebrew removed it; move newer kegs aside (deleted only once everything is
   * verified), relink, and put them back if that fails; restore config and plist; restart only when the hub is idle
   * or nothing listens; probe. A busy hub keeps the journal for the next run (`rollback_pending`).
   */
  async rollback(seen: Result, j: Journal, reason: string, o: { markFailed?: boolean; halt?: string; commandError?: Fail } = {}): Promise<Result> {
    const markFailed = o.markFailed ?? true, failedStep = j.step === "rolling_back" ? j.failedStep ?? j.step : j.step;
    Object.assign(j, { reason, failedStep, markFailed, halt: o.halt });
    this.log("failure", { id: j.id, reason, step: failedStep, from: j.from, to: j.to, commandError: o.commandError, probe: j.upgradeProbe });
    this.step(j, "rolling_back");
    const upgrade = { id: j.id, from: j.from, to: j.to, step: failedStep, commandError: o.commandError, probe: j.upgradeProbe, rollbackProbe: j.rollbackProbe };
    let forced: Result["forced"], rack: string | undefined;
    try {
      rack = await this.rack(); let keg = await this.info();
      if (!keg.kegs.includes(j.from)) { await this.long(j, "ditto", ["ditto", join(this.backup(j.id), "keg"), `${rack}/${j.from}`], 300_000); keg = await this.info(); }
      const ahead = keg.kegs.filter(v => newer(v, j.from)); // brew link would pick any of these over `from`
      if (keg.linked !== j.from || ahead.length) {
        const wasLinked = keg.linked !== null, cellar = rack;
        j.aside = [...new Set([...(j.aside ?? []), ...ahead])]; this.save();
        try { // the whole transition: unlink, every move, link; any failure puts back whatever was moved
          if (wasLinked) await this.brew(["unlink", this.t.formula], LINK_LIMITS);
          for (const v of ahead) { privateDir(this.aside(j)); await this.long(j, "mv", ["mv", `${cellar}/${v}`, join(this.aside(j), v)], 300_000); }
          await this.brew(["link", this.t.formula], LINK_LIMITS);
          if ((await this.info()).linked !== j.from) throw new HubCheckError("rollback_link_mismatch");
        } catch (error) { await this.putBack(j, cellar, wasLinked); throw error; }
      }
      keg = await this.info();
      if (keg.linked !== j.from || !keg.kegs.includes(j.from) || keg.kegs.some(v => newer(v, j.from))) throw new HubCheckError("rollback_inconsistent");
      this.restoreFiles(j);
      const pid = await this.listener(), running = typeof pid === "number" ? await this.exe(rack, pid) : pid;
      let verifiedPid = pid;
      if (running !== j.from) {
        // Only verified absence restarts without the gate; a listener or executable we cannot read waits like a busy hub.
        if (pid !== "none") {
          const g = await gate(this.d, this.t, this.d.env[this.t.mgmtKeyVar], this.gateOptions());
          if (g.verdict !== "idle") { // busy and unreadable alike
            const since = j.pendingSince ?? this.at(), waitedMs = this.d.now() - Date.parse(since);
            const limitMs = UNHEALTHY.has(reason) ? this.t.rollbackForceUnhealthyMs : this.t.rollbackForceMs;
            if (waitedMs < limitMs) {
              j.pendingSince = since; this.save();
              this.log("rollback_pending", { id: j.id, reason, gate: g.reason, since, waitedMs, limitMs });
              return { ...seen, decision: "rollback_pending", reason, gate: g, upgrade };
            }
            forced = { reason, waitedMs, limitMs, gate: g.reason };
            this.log("forced_rollback", { id: j.id, ...forced, since, from: j.from, to: j.to });
          }
        }
        await this.restart(j);
        const fresh = await this.waitListener(typeof pid === "number" ? pid : undefined);
        if (fresh === undefined || (await this.exe(rack, fresh)) !== j.from) throw new HubCheckError("rollback_not_running");
        verifiedPid = fresh;
      }
      const ready = typeof verifiedPid === "number" && await this.probeReady(j, "rollback", rack, verifiedPid);
      upgrade.rollbackProbe = j.rollbackProbe;
      if (!ready) throw new HubCheckError("rollback_probe_failed", j.rollbackProbe);
      if (!this.sameFiles(j)) j.halt ??= "config_changed"; // the old version rewrote it on start: a person looks
      for (const v of j.aside ?? []) if (j.kegsBefore?.includes(v)) await this.long(j, "mv", ["mv", join(this.aside(j), v), `${rack}/${v}`], 300_000);
    } catch (error) {
      if (markFailed) (this.state.failed ??= {})[j.to] = { at: this.at(), reason, step: failedStep };
      const opt = await this.ensureOpt(rack); // before halting: launchd must have a keg to start
      const commandError: HaltFailure = failure(error) ?? (error instanceof HubCheckError
        ? { step: error.step, kind: "check_failed", probe: error.probe }
        : { step: "rollback_unexpected", kind: "check_failed" });
      this.state.halted = { at: this.at(), reason: "rollback_failed", version: j.to, commandError, opt };
      this.log("rollback_failed", { id: j.id, reason, commandError, opt });
      this.save();
      return { ...seen, decision: "rollback_failed", reason, upgrade, forced };
    }
    if (markFailed) (this.state.failed ??= {})[j.to] = { at: this.at(), reason, step: failedStep };
    if (j.halt) this.state.halted = { at: this.at(), reason: j.halt, version: j.to };
    delete this.state.journal; this.prune(); this.log("rolled_back", { id: j.id, reason, from: j.from, to: j.to });
    return { ...seen, decision: markFailed ? "rolled_back" : "aborted_busy", reason, upgrade, forced };
  }
  /** Undo a relink attempt: every keg moved aside goes back to the Cellar, and if something was linked, relink it. */
  async putBack(j: Journal, rack: string, relink: boolean) {
    const left: string[] = [];
    for (const v of j.aside ?? []) {
      try { if (!(await this.info()).kegs.includes(v)) await this.long(j, "mv", ["mv", join(this.aside(j), v), `${rack}/${v}`], 300_000); }
      catch { left.push(v); }
    }
    j.aside = left;
    try { this.save(); } catch { this.log("save_failed", { id: j.id, operation: "put_back" }); }
    if (relink) try { await this.brew(["link", this.t.formula], LINK_LIMITS); } catch { /* opt still points at a keg that exists */ }
    this.log("put_back", { id: j.id, left });
  }

  /**
   * Where the opt link points and whether that keg is installed. If it is dangling and some keg is installed,
   * `brew link` (which points opt at its keg first) repairs it.
   */
  async ensureOpt(rack: string | undefined): Promise<Opt> {
    if (!rack) return { runnable: "unknown" };
    const read = async (): Promise<Opt> => {
      try {
        const target = (await command(this.d.run, ["readlink", join(dirname(dirname(rack)), "opt", this.t.formula)])).trim();
        const version = target.split("/").pop();
        return { version, runnable: !!version && (await this.info()).kegs.includes(version) };
      } catch { return { runnable: "unknown" }; }
    };
    const now = await read();
    if (now.runnable !== false) return now;
    try { await this.brew(["link", this.t.formula], LINK_LIMITS); } catch { try { await this.brew(["unlink", this.t.formula], LINK_LIMITS); await this.brew(["link", this.t.formula], LINK_LIMITS); } catch { /* reported below */ } }
    const after = await read();
    this.log("opt_repair", { before: now, after });
    return { ...after, repaired: after.runnable === true };
  }

  /** A journal left by a killed run (its commands are known to be gone). Never upgrades in the same run. */
  async recover(j: Journal): Promise<Result> {
    this.log("recovering", { id: j.id, step: j.step, from: j.from, to: j.to });
    if (j.step === "saving") {
      try {
        const keg = await this.info();
        if (keg.linked === j.from && !keg.kegs.includes(j.to)) {
          rmSync(this.backup(j.id), { recursive: true, force: true }); delete this.state.journal;
          return { ...this.base, decision: "recovered", reason: "discarded_partial_save", upgrade: { id: j.id, from: j.from, to: j.to, step: "saving" } };
        }
      } catch { /* fall through to a full rollback */ }
    }
    const resumed = j.step === "rolling_back";
    const r = await this.rollback(this.base, j, resumed ? j.reason ?? "interrupted" : `interrupted_at_${j.step}`, { markFailed: resumed ? j.markFailed : true, halt: resumed ? j.halt : undefined });
    return r.decision === "rollback_failed" || r.decision === "rollback_pending" ? r : { ...r, decision: "recovered" };
  }

  /** Keep only the backup named `keep` (the predecessor of a successful upgrade); our own folder only. */
  prune(keep?: string) {
    const root = join(this.t.stateDir, "backups"); if (!existsSync(root)) return;
    for (const name of readdirSync(root)) if (name !== keep) rmSync(join(root, name), { recursive: true, force: true });
  }
}
