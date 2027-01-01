// Antigravity quota from the signed-in M1 CLI (docs/agy-quota.md).
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { constants as osConstants, homedir } from "node:os";
import { join } from "node:path";
import { writeErr, writeOut } from "../lib/egress";
import { flockHeld, flockLock } from "../lib/flock";

export const AGY_POOLS = [["gemini", "Gemini models"], ["other", "Claude and GPT models"]] as const;
export type PoolId = typeof AGY_POOLS[number][0];
export type Meter = { left_pct: number; refreshes_at: string | null };
/** Why a reported window is off. An absent window has no off reason. */
export const AGY_OFF = ["weekly", "unknown"] as const;
export type OffMeter = { left_pct: null; refreshes_at: null; off: typeof AGY_OFF[number] };
type MissingMeter = { left_pct: null; refreshes_at: null };
export type AgyWindow = Meter | OffMeter | MissingMeter;
export type AgyPool = { id: PoolId; label: string; models: string[]; weekly: AgyWindow; five_hour: AgyWindow };
export type AgyQuota = { read_at: string; pools: AgyPool[] };
/** Legacy failure codes still decode from older quota files. */
export const AGY_ERRORS = ["busy", "no-agy", "not-ready", "no-menu", "no-panel", "garbled", "timeout"] as const;
export type AgyErrorCode = typeof AGY_ERRORS[number];
export class AgyError extends Error { constructor(readonly code: AgyErrorCode) { super(code); } }
export type AgyFile = { read_at: string | null; pools: AgyPool[]; attempted_at: string; last_error: AgyErrorCode | null };

const MODEL = /^[A-Za-z0-9 .()+_-]{1,60}$/;
const modelNames = (raw: unknown) => Array.isArray(raw)
  ? raw.filter((m): m is string => typeof m === "string" && MODEL.test(m) && m.trim().length > 0).slice(0, 20)
  : [];
const missingMeter = (): MissingMeter => ({ left_pct: null, refreshes_at: null });
const hasMeter = (m: AgyWindow) => m.left_pct !== null || "off" in m;
const hasNumericPool = (pools: AgyPool[]) => pools.some(p => p.weekly.left_pct !== null || p.five_hour.left_pct !== null);
const WINDOWS = [["weekly", "weekly"], ["5h", "five_hour"]] as const;
const BUCKET_PREFIX = { gemini: "gemini", other: "3p" } as const;

function readBucket(bucket: Record<string, unknown>, weekly: boolean): AgyWindow {
  if (bucket.disabled === true) {
    const weeklyLimit = !weekly && typeof bucket.description === "string" && /hit your weekly limit/i.test(bucket.description);
    return { ...missingMeter(), off: weeklyLimit ? "weekly" : "unknown" };
  }
  const fraction = bucket.remaining_fraction;
  if (bucket.disabled !== undefined && bucket.disabled !== false) throw new AgyError("garbled");
  if (fraction === undefined) return missingMeter();
  if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) throw new AgyError("garbled");
  const reset = bucket.reset_time;
  if (reset === undefined) return { left_pct: fraction * 100, refreshes_at: null };
  const date = iso(reset);
  if (date === null) throw new AgyError("garbled");
  // The epoch sentinel means the bucket has not started.
  return { left_pct: fraction * 100, refreshes_at: Date.parse(date) > 0 ? date : null };
}

/** Decode only known pools and bucket IDs. Ignore additive fields and future pools. */
export function parseAgyUsage(raw: string, readAt: number): AgyQuota {
  let response: Record<string, unknown>;
  try { response = rec(JSON.parse(raw)); } catch { throw new AgyError("garbled"); }
  const command = rec(response.command), groups = rec(command.data).groups;
  if (response.status !== "SUCCESS" || command.name !== "usage" || !Array.isArray(groups)) throw new AgyError("garbled");
  const pools: AgyPool[] = [];
  for (const [id, label] of AGY_POOLS) {
    const matches = groups.map(rec).filter(g => typeof g.name === "string" && g.name.trim().toLowerCase() === label.toLowerCase());
    if (matches.length > 1) throw new AgyError("garbled");
    const group = matches[0];
    if (!group || group.buckets === undefined) continue;
    if (!Array.isArray(group.buckets)) throw new AgyError("garbled");
    const buckets = group.buckets.map(rec);
    const pool: AgyPool = { id, label, models: [], weekly: missingMeter(), five_hour: missingMeter() };
    for (const [window, field] of WINDOWS) {
      const matches = buckets.filter(b => b.id === `${BUCKET_PREFIX[id]}-${window}`);
      if (matches.length > 1 || (matches[0] && matches[0].window !== window)) throw new AgyError("garbled");
      if (matches[0]) pool[field] = readBucket(matches[0], window === "weekly");
    }
    if (!hasMeter(pool.weekly) && !hasMeter(pool.five_hour)) continue;
    const listed = typeof group.description === "string" ? /(?:^|\s)Models within this group:\s*([^\r\n]+)/i.exec(group.description)?.[1] : undefined;
    const models = modelNames(group.models);
    pool.models = models.length ? models : modelNames(listed?.split(",").map(name => name.trim()));
    pools.push(pool);
  }
  if (!hasNumericPool(pools)) throw new AgyError("garbled");
  return { read_at: new Date(readAt).toISOString(), pools };
}

type AgyRunReceipt = {
  spawn: string;
  pid: number | null;
  first_byte_ms: number | null;
  stdout_bytes: number;
  elapsed_ms: number | null;
  exit_code: number | null;
  signal: NodeJS.Signals | null;
  error: AgyErrorCode | null;
  /** The whole answer had arrived and the CLI was still up after the settle time, so it was stopped. */
  stopped_after_answer?: true;
};

const newReceipt = (): AgyRunReceipt => ({
  spawn: "UNKNOWN", pid: null, first_byte_ms: null, stdout_bytes: 0, elapsed_ms: null,
  exit_code: null, signal: null, error: null,
});

export type ReadOptions = { bin?: string; args?: string[]; cwd?: string; timeoutMs?: number; settleMs?: number; now?: () => number };
const MAX_STDOUT_BYTES = 256 * 1024;
const REAP_GRACE_MS = 1000;
/** After stdout holds a complete answer, how long the CLI gets to exit on its own. The installed receipts show the CLI
 * still running at the 30 s deadline after it had written about 2 KB, the size of a full answer; the receipts keep byte
 * counts only, so whether those bytes were a complete answer is inferred, not recorded. When the CLI is still up after
 * this time, or at the deadline, the whole of stdout is parsed once more and kept only if it is one complete SUCCESS
 * answer (whitespace around it allowed, nothing else); the group is then stopped. A failing exit first still fails. */
const SETTLE_MS = 3000;

/** The scheduler uses the normal signed-in CLI. A private process group bounds cleanup even if a child inherits stdout. */
export async function readAgyUsage(o: ReadOptions = {}, receipt = newReceipt()): Promise<AgyQuota> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const spawnError = (error: Error) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && Object.hasOwn(osConstants.errno, code)) receipt.spawn = code;
    return new AgyError("no-agy");
  };
  const readAt = (o.now ?? Date.now)();
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(o.bin ?? "agy", [...(o.args ?? []), "usage", "--json"], {
      cwd: o.cwd, detached: true, stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (error) {
    throw spawnError(error as Error);
  }
  const stdout = child.stdout!;
  const chunks: Buffer[] = [];
  let failure: AgyError | undefined;
  let groupStopped = false;
  const stopGroup = () => {
    if (child.pid === undefined || groupStopped) return;
    groupStopped = true;
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  };
  return new Promise((resolve, reject) => {
    let reapTimer: ReturnType<typeof setTimeout> | undefined, settleTimer: ReturnType<typeof setTimeout> | undefined;
    let finished = false, answer: AgyQuota | undefined, endsInBrace = false;
    /** All of stdout so far, if it is exactly one complete SUCCESS answer. */
    const complete = () => { try { return parseAgyUsage(Buffer.concat(chunks).toString("utf8"), readAt); } catch { return undefined; } };
    /** Keep a complete answer from a CLI that has not exited: its exit status cannot be known, so the group is stopped. */
    const keep = (q: AgyQuota) => {
      answer = q;
      receipt.stopped_after_answer = true;
      stopGroup();
      stdout.destroy();
      child.unref();
      finish(null, null);
    };
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(reapTimer);
      clearTimeout(settleTimer);
      receipt.elapsed_ms = elapsed();
      receipt.exit_code = code !== null && code >= 0 ? code : null;
      receipt.signal = signal ?? null;
      if (answer) return resolve(answer);
      if (failure || code !== 0 || signal != null) return reject(failure ?? new AgyError("garbled"));
      try { resolve(parseAgyUsage(Buffer.concat(chunks).toString("utf8"), readAt)); }
      catch (error) { reject(error); }
    };
    const abort = (code: AgyErrorCode) => {
      if (reapTimer !== undefined) return;
      failure ??= new AgyError(code);
      reapTimer = setTimeout(() => finish(null, null), REAP_GRACE_MS);
      stopGroup();
      stdout.destroy();
      child.unref();
    };
    // The deadline is the hard wall: a complete answer already in hand is kept, anything else is a timeout.
    const timer = setTimeout(() => {
      if (finished || reapTimer !== undefined) return;
      const q = complete();
      if (q) keep(q); else abort("timeout");
    }, o.timeoutMs ?? 30_000);
    child.once("spawn", () => {
      receipt.spawn = "ok";
      receipt.pid = child.pid ?? null;
    });
    child.once("error", error => { failure ??= spawnError(error); });
    child.once("exit", stopGroup);
    stdout.once("error", () => abort("garbled"));
    stdout.on("data", (chunk: Buffer) => {
      receipt.first_byte_ms ??= elapsed();
      receipt.stdout_bytes += chunk.length;
      if (receipt.stdout_bytes > MAX_STDOUT_BYTES) return abort("garbled");
      chunks.push(chunk);
      // Any new byte restarts the settle wait, and the answer is judged again from all of stdout when it ends.
      clearTimeout(settleTimer);
      settleTimer = undefined;
      for (let i = chunk.length - 1; i >= 0; i--) if (!/\s/.test(String.fromCharCode(chunk[i]!))) { endsInBrace = chunk[i] === 0x7d; break; }
      if (!endsInBrace || !complete()) return;
      settleTimer = setTimeout(() => {
        if (finished || reapTimer !== undefined) return;
        const q = complete();
        if (q) keep(q);
      }, o.settleMs ?? SETTLE_MS);
    });
    child.once("close", finish);
  });
}

// ---------- the private file ----------
const iso = (v: unknown) => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(v) && Number.isFinite(Date.parse(v))
  ? new Date(Date.parse(v)).toISOString() : null;
const rec = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
function meterOf(v: unknown): Meter | null {
  const m = rec(v), left = m.left_pct;
  if (typeof left !== "number" || !(left >= 0 && left <= 100)) return null;
  if (m.refreshes_at !== null && iso(m.refreshes_at) === null) return null;
  return { left_pct: left, refreshes_at: m.refreshes_at === null ? null : iso(m.refreshes_at) };
}
function windowOf(v: unknown): AgyWindow | null {
  const m = rec(v);
  if (m.left_pct === null && m.refreshes_at === null) {
    if (!("off" in m)) return missingMeter();
    if (AGY_OFF.includes(m.off as OffMeter["off"])) return { ...missingMeter(), off: m.off as OffMeter["off"] };
  }
  return "off" in m ? null : meterOf(v);
}
/** Rebuild every level from untrusted JSON: fixed pool ids and labels, bounded model names, no extra keys. */
export function validAgyFile(raw: unknown): AgyFile | null {
  const r = rec(raw), attempted_at = iso(r.attempted_at);
  if (!attempted_at) return null;
  const last_error = AGY_ERRORS.includes(r.last_error as AgyErrorCode) ? r.last_error as AgyErrorCode : null;
  const read_at = iso(r.read_at);
  const pools = read_at && Array.isArray(r.pools) ? AGY_POOLS.flatMap(([id, label]) => {
    const p = rec((r.pools as unknown[]).find(x => rec(x).id === id));
    const weekly = windowOf(p.weekly), five_hour = windowOf(p.five_hour);
    if (!weekly || !five_hour || (!hasMeter(weekly) && !hasMeter(five_hour))) return [];
    return [{ id, label, models: modelNames(p.models), weekly, five_hour }];
  }) : [];
  const usable = hasNumericPool(pools);
  return { read_at: usable ? read_at : null, pools: usable ? pools : [], attempted_at, last_error };
}

export const agyDir = (env: Record<string, string | undefined> = process.env) => env.TOKENLAYER_AGY_DIR || join(homedir(), ".config/tokenlayer");
export const agyFile = (dir = agyDir()) => join(dir, "agy-quota.json");
/** The dashboard's read: a private (mode 600) regular file under 16 KiB, else null. Never throws. */
export async function readAgyFile(file = agyFile()): Promise<AgyFile | null> {
  try {
    const fd = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const st = await fd.stat();
      if (!st.isFile() || (st.mode & 0o777) !== 0o600 || st.size > 16_384) return null;
      return validAgyFile(JSON.parse(await fd.readFile("utf8")));
    } finally { await fd.close(); }
  } catch { return null; } // read-failure: Only validated private files supply quota readings.
}

async function writePrivate(file: string, body: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const fd = await open(tmp, "wx", 0o600);
    try { await fd.chmod(0o600); await fd.writeFile(body); } finally { await fd.close(); }
    await rename(tmp, file);
  } finally { await rm(tmp, { force: true }); }
}

/** Called with the reader lock held, so capping the history cannot discard a concurrent receipt. */
async function appendReceipt(dir: string, receipt: AgyRunReceipt) {
  const file = join(dir, "agy-runs.jsonl");
  const fd = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(e => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  let history = "";
  if (fd) {
    try {
      const st = await fd.stat();
      if (!st.isFile() || (st.mode & 0o777) !== 0o600 || st.size > 128 * 1024) throw new Error("invalid receipt history");
      history = await fd.readFile("utf8");
    } finally { await fd.close(); }
  }
  const lines = history.trimEnd().split("\n").filter(Boolean).slice(-499);
  lines.push(JSON.stringify(receipt));
  await writePrivate(file, lines.join("\n") + "\n");
}

/** The 5 min stale-lock threshold leaves room for the 30 s read deadline and cleanup. */
export const LOCK_MAX_AGE_MS = 5 * 60_000;
/** A lock just created but not yet holding its pid belongs to a reader that is starting. */
const LOCK_FRESH_MS = 5_000;

/** Refresh watches the PID marker disappear. Keep the kernel lock on a separate, stable file
 * so a delayed stale-owner check cannot remove a running reader's marker. */
export async function withLock<T>(dir: string, run: () => Promise<T>, now: () => number = Date.now): Promise<T> {
  const lock = join(dir, "agy-quota.lock");
  const seen = await stat(lock).catch(() => null); // read-failure: Exclusive creation still refuses an existing marker.
  if (seen) {
    const age = now() - seen.mtimeMs;
    const text = (await readFile(lock, "utf8").catch(() => "")).trim(); // read-failure: The kernel lock still excludes a running reader.
    if (!text && age < LOCK_FRESH_MS) throw new AgyError("busy");
    const pid = Number(text);
    let alive = false;
    try { alive = Number.isInteger(pid) && pid > 0 && process.kill(pid, 0); } catch {}
    if (alive && age < LOCK_MAX_AGE_MS) throw new AgyError("busy");
  }
  const release = flockLock(lock + ".flock");
  if (!release) throw new AgyError("busy");
  try {
    if (seen) {
      const current = await stat(lock).catch(() => null); // read-failure: A missing inode comparison refuses removal.
      if (current?.ino !== seen.ino || current.ctimeMs !== seen.ctimeMs) throw new AgyError("busy");
      await rm(lock);
    }
    const fd = await open(lock, "wx", 0o600).catch(() => { throw new AgyError("busy"); });
    try {
      try { await fd.writeFile(String(process.pid)); } finally { await fd.close(); }
      return await run();
    } finally { await rm(lock, { force: true }); }
  } finally { release(); }
}

/** The caller holds the lock through the receipt and any quota-file write. */
async function readWithReceipt(dir: string, o: ReadOptions, report?: (summary: string) => void) {
  const receipt = newReceipt();
  try {
    return await readAgyUsage(o, receipt);
  } catch (e) {
    receipt.error = e instanceof AgyError ? e.code : "garbled";
    throw e;
  } finally {
    const saved = await appendReceipt(dir, receipt).then(() => true, () => false);
    const { spawn, pid, first_byte_ms, stdout_bytes, elapsed_ms, exit_code, signal } = receipt;
    report?.(`usage spawn=${spawn} pid=${pid} first_ms=${first_byte_ms} bytes=${stdout_bytes} elapsed_ms=${elapsed_ms}`
      + ` exit=${signal ?? exit_code}${saved ? "" : " receipt_write=failed"}`);
  }
}

/** One scheduled run. A failure keeps the last good reading and dates the failed attempt separately. */
export async function runOnce(o: ReadOptions & { dir?: string } = {}, report?: (summary: string) => void) {
  const dir = o.dir ?? agyDir(), file = agyFile(dir), now = o.now ?? Date.now;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    return await withLock(dir, async () => {
      let next: AgyFile;
      try {
        const q = await readWithReceipt(dir, o, report);
        next = { read_at: q.read_at, pools: q.pools, attempted_at: new Date(now()).toISOString(), last_error: null };
      } catch (e) {
        const code = e instanceof AgyError ? e.code : "garbled";
        const prev = await readAgyFile(file);
        next = { read_at: prev?.read_at ?? null, pools: prev?.pools ?? [], attempted_at: new Date(now()).toISOString(), last_error: code };
      }
      await writePrivate(file, JSON.stringify(next) + "\n");
      return { file: next, error: next.last_error };
    });
  } catch (e) {
    if (e instanceof AgyError && e.code === "busy") return { file: null, error: e.code };
    throw e;
  }
}

/** What one Refresh usage request got. `joined: "scheduled"`: another read (the schedule's) held the lock, so this
 * request waited for it and reports what it saved, without starting agy a second time. `busy`: that read was still
 * running when the wait ended. `read_at` is always the newest good reading; it predates the request unless outcome is
 * "read". */
export type AgyRefresh = {
  provider: "antigravity";
  outcome: "read" | "failed" | "busy";
  joined: "scheduled" | null;
  requested_at: string;
  attempted_at: string | null;
  read_at: string | null;
  error: AgyErrorCode | null;
};
/** How long a request waits on a read already running: its 30 s deadline, the 1 s reap and the file writes. */
const JOIN_WAIT_MS = 35_000;

/** One requested read: the scheduled run itself (same lock, deadline, receipt and atomic write), never a model request. */
export async function refreshAgy(o: ReadOptions & { dir?: string; waitMs?: number; pollMs?: number } = {}): Promise<AgyRefresh> {
  const dir = o.dir ?? agyDir(), now = o.now ?? Date.now, requested = now();
  const report = (f: AgyFile | null, joined: AgyRefresh["joined"]): AgyRefresh => ({
    provider: "antigravity", outcome: f?.last_error ? "failed" : "read", joined, requested_at: new Date(requested).toISOString(),
    attempted_at: f?.attempted_at ?? null, read_at: f?.read_at ?? null, error: f?.last_error ?? null,
  });
  const ran = await runOnce(o);
  if (ran.error !== "busy") return report(ran.file, null);
  const lock = join(dir, "agy-quota.lock"), until = performance.now() + (o.waitMs ?? JOIN_WAIT_MS);
  // The scheduler owns the flock before it creates the PID marker. It can also finish between polls.
  const held = () => stat(lock).then(() => true, () => flockHeld(lock + ".flock"));
  while (performance.now() < until && await held()) await new Promise(r => setTimeout(r, o.pollMs ?? 250));
  const f = await readAgyFile(agyFile(dir));
  // Only an attempt that finished after this request counts as its answer.
  if (!await held() && f && Date.parse(f.attempted_at) >= requested) return report(f, "scheduled");
  return { ...report(f, null), outcome: "busy", attempted_at: f?.attempted_at ?? null, error: "busy" };
}

if (import.meta.main) {
  const stamp = () => new Date().toISOString();
  let receipt = "";
  const report = (summary: string) => { receipt = ` · ${summary}`; };
  try {
    if (process.argv.includes("--print")) {
      const dir = agyDir();
      await mkdir(dir, { recursive: true, mode: 0o700 });
      writeOut(JSON.stringify(await withLock(dir, () => readWithReceipt(dir, {}, report)), null, 2));
    } else {
      const { file, error } = await runOnce({}, report);
      const brief = (m: AgyWindow) => "off" in m ? `off (${m.off})` : m.left_pct === null ? "unreported" : `${m.left_pct}% left`;
      const summary = file?.pools.map(p => `${p.id} weekly ${brief(p.weekly)}, 5h ${brief(p.five_hour)}`).join("; ");
      writeOut(`${stamp()} agy quota ${error ? `read failed: ${error}` : `read: ${summary}`}${receipt}`);
      if (error) process.exitCode = 1;
    }
  } catch (e) {
    writeErr(`${stamp()} agy quota read failed: ${e instanceof AgyError ? e.code : "unexpected error"}${receipt}`);
    process.exitCode = 1;
  }
}
