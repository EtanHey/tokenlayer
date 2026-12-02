// Antigravity's quota, read from agy's own /usage panel on the M1 (docs/agy-quota.md). agy runs under a pseudo-terminal
// (Bun's `terminal` spawn option); only "/usage" is typed, and Enter is pressed only once agy's slash menu has offered
// that command, so no prompt reaches a model. The panel's Account line is never parsed, kept, logged or stored.
import { constants } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { constants as osConstants, homedir } from "node:os";
import { join } from "node:path";
import { writeErr, writeOut } from "../lib/egress";

export const AGY_POOLS = [["gemini", "Gemini models"], ["other", "Claude and GPT models"]] as const;
export type PoolId = typeof AGY_POOLS[number][0];
export type Meter = { left_pct: number; refreshes_at: string | null };
/** Why agy printed "Disabled: ..." instead of a five-hour bar: "weekly" when the pool's weekly limit is used up (the
 * five-hour limit does not apply until the weekly one refreshes), "unknown" for any other wording. Never a number. */
export const AGY_OFF = ["weekly", "unknown"] as const;
export type OffMeter = { left_pct: null; refreshes_at: null; off: typeof AGY_OFF[number] };
export type AgyPool = { id: PoolId; label: string; models: string[]; weekly: Meter; five_hour: Meter | OffMeter };
export type AgyQuota = { read_at: string; pools: AgyPool[] };
/** Fixed failure codes: the only words a failed read leaves behind. */
export const AGY_ERRORS = ["busy", "no-agy", "not-ready", "no-menu", "no-panel", "garbled", "timeout"] as const;
export type AgyErrorCode = typeof AGY_ERRORS[number];
export class AgyError extends Error { constructor(readonly code: AgyErrorCode) { super(code); } }
/** What the job leaves on disk: the last good reading (if any) and how the latest attempt went. */
export type AgyFile = { read_at: string | null; pools: AgyPool[]; attempted_at: string; last_error: AgyErrorCode | null };

const MODEL = /^[A-Za-z0-9 .()+_-]{1,60}$/;
const PCT = /(\d{1,3}(?:\.\d{1,3})?)%\s*$/;

/** The terminal stream as plain text: cursor-forward becomes spaces, every other control sequence goes. */
export function screenText(raw: string) {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[(\d*)C/g, (_, n) => " ".repeat(Math.min(Number(n || 1), 200)))
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[()][0-9A-Za-z]|\x1b[=>78]/g, "")
    .replace(/[\r\x08]/g, "");
}

/** "6d 6h 20m" → milliseconds; null when the words are not a duration. */
function duration(words: string) {
  if (!/^(?:\d{1,4}[dhms]\s*){1,4}$/.test(words)) return null;
  const unit: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
  let ms = 0;
  for (const [, n, u] of words.matchAll(/(\d+)([dhms])/g)) ms += Number(n) * unit[u];
  return ms;
}

type DraftMeter = Partial<Meter> & { done?: boolean; off?: OffMeter["off"] };
type Draft = { id: PoolId; label: string; models: string[]; weekly: DraftMeter; five_hour: DraftMeter };

/** Parse the panel agy printed after "/usage". "Quota available" is 100% left with no refresh time. A pool counts only
 * when both of its windows have a percentage and a refresh line, or its five-hour window says "Disabled: ..." (off, no
 * number); zero complete pools is an error, never an empty read. */
export function parseAgyUsage(raw: string, readAt: number): AgyQuota {
  const text = screenText(raw);
  const start = text.lastIndexOf("Models & Quota");
  if (start < 0) throw new AgyError("no-panel");
  const drafts: Draft[] = [];
  let pool: Draft | null = null, win: "weekly" | "five_hour" | null = null;
  // agy first draws "Loading quota summary..." and its footer, then fills the pools in place, so a heading can follow
  // other text on its line (the status line, after a cursor move) and the footer can come before the pools.
  const lines = text.slice(start).split("\n").map(l => l.trim());
  for (const [i, line] of lines.entries()) {
    if (drafts.length && line.startsWith("│Within each group")) break;
    const heading = /([A-Z][A-Z0-9&+/-]*(?: [A-Z0-9&+/-]+)*) MODELS$/.exec(line);
    if (heading) {
      const id: PoolId | null = /GEMINI/.test(heading[1]) ? "gemini" : /CLAUDE|GPT/.test(heading[1]) ? "other" : null;
      pool = id && !drafts.some(d => d.id === id) ? { id, label: AGY_POOLS.find(p => p[0] === id)![1], models: [], weekly: {}, five_hour: {} } : null;
      if (pool) drafts.push(pool);
      win = null;
      continue;
    }
    if (!pool) continue;
    const models = /^Models within this group:\s*(.+)$/.exec(line);
    if (models) { pool.models = models[1].split(",").map(m => m.trim()).filter(m => MODEL.test(m)).slice(0, 20); continue; }
    if (/^Weekly Limit Remaining$/.test(line)) { win = "weekly"; continue; }
    if (/^Five Hour Limit Remaining$/.test(line)) { win = "five_hour"; continue; }
    if (!win) continue;
    const meter = pool[win];
    // A used-up weekly limit switches the five-hour limit off: agy prints this line where that bar would be.
    // Only a finished line counts: a terminal read can end mid-sentence, before the words that give the reason.
    if (win === "five_hour" && meter.left_pct === undefined && !meter.done && /^Disabled:/.test(line) && i < lines.length - 1) {
      meter.off = /hit your weekly limit/i.test(line) ? "weekly" : "unknown";
      meter.done = true;
      continue;
    }
    const pct = PCT.exec(line);
    if (pct && meter.left_pct === undefined && line.includes("]")) { meter.left_pct = Number(pct[1]); continue; }
    if (meter.left_pct === undefined || meter.done) continue;
    if (/^Quota available$/.test(line)) { meter.refreshes_at = null; meter.done = true; continue; }
    const refresh = /^Refreshes in (.+)$/.exec(line);
    const ms = refresh ? duration(refresh[1].trim()) : null;
    if (ms !== null) { meter.refreshes_at = new Date(readAt + ms).toISOString(); meter.done = true; }
  }
  const ok = (m: Draft["weekly"]): m is Meter & { done: true } =>
    m.done === true && typeof m.left_pct === "number" && m.left_pct >= 0 && m.left_pct <= 100;
  const pools = AGY_POOLS.flatMap(([id]) => {
    const d = drafts.find(x => x.id === id);
    const off = d?.five_hour.done && d.five_hour.off ? d.five_hour.off : null;
    if (!d || !ok(d.weekly) || (!off && !ok(d.five_hour))) return [];
    const meter = (m: Meter) => ({ left_pct: m.left_pct, refreshes_at: m.refreshes_at ?? null });
    const five_hour: Meter | OffMeter = off ? { left_pct: null, refreshes_at: null, off } : meter(d.five_hour as Meter);
    return [{ id: d.id, label: d.label, models: d.models, weekly: meter(d.weekly), five_hour }];
  });
  if (!pools.length) throw new AgyError("garbled");
  return { read_at: new Date(readAt).toISOString(), pools };
}

// ---------- the pseudo-terminal run ----------
type AgyRunReceipt = {
  spawn: string;
  pid: number | null;
  first_byte_ms: number | null;
  raw_bytes: number;
  ready_ms: number | null;
  exit_code: number | null;
  signal: NodeJS.Signals | number | null;
  alive_at_ready_cutoff: boolean | null;
  error: AgyErrorCode | null;
};

const newReceipt = (): AgyRunReceipt => ({
  spawn: "UNKNOWN", pid: null, first_byte_ms: null, raw_bytes: 0, ready_ms: null,
  exit_code: null, signal: null, alive_at_ready_cutoff: null, error: null,
});

export type ReadOptions = { bin?: string; args?: string[]; cwd?: string; timeoutMs?: number; now?: () => number;
  /** Test hook: every byte written to agy, in order. */
  sent?: (bytes: string) => void;
  /** Called with the screen text (e-mail addresses masked) when a read fails, for a local diagnosis. */
  failedScreen?: (text: string) => void };

/** agy asks before it works in a folder it does not trust; the empty working folder is trusted for this session only
 * (`--settings` is never saved), so no trust prompt appears and agy's own settings stay untouched. */
export const agyArgs = (cwd: string) => ["--settings", JSON.stringify({ trustedWorkspaces: [cwd] })];
const masked = (text: string) => text.replace(/Account:[^\n]*/gi, "Account: <removed>").replace(/[\w.%+-]+@[\w-]+(?:\.[\w-]+)+/g, "<e-mail>");

/** Run agy, type /usage, read the panel, close agy (Esc, Ctrl-C twice, SIGTERM, SIGKILL). Hard deadline `timeoutMs`. */
export async function readAgyPanel(o: ReadOptions = {}, receipt = newReceipt()): Promise<AgyQuota> {
  const timeoutMs = o.timeoutMs ?? 30_000, now = o.now ?? Date.now;
  const deadline = Date.now() + timeoutMs;
  let buf = "";
  let firstByteMs: number | null = null, rawBytes = 0;
  const decoder = new TextDecoder();
  let proc: ReturnType<typeof Bun.spawn>;
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  try {
    proc = Bun.spawn([o.bin ?? "agy", ...(o.args ?? [])], {
      cwd: o.cwd, env: { ...process.env, TERM: "xterm-256color" },
      terminal: { cols: 160, rows: 80, data(_t: unknown, d: Uint8Array) {
        if (d.byteLength) firstByteMs ??= elapsed();
        rawBytes += d.byteLength;
        buf += decoder.decode(d, { stream: true });
      } },
    } as Parameters<typeof Bun.spawn>[1]);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code && Object.hasOwn(osConstants.errno, code)) receipt.spawn = code;
    throw new AgyError("no-agy");
  }
  receipt.spawn = "ok";
  receipt.pid = proc.pid;
  const term = (proc as unknown as { terminal: { write(s: string): void; close(): void } }).terminal;
  const send = (s: string) => { o.sent?.(s); try { term.write(s); } catch {} };
  const exited = () => proc.exitCode !== null || proc.signalCode !== null;
  /** Wait until `done()` or `ms` (never past the deadline); true when done. */
  const until = async (done: () => boolean, ms: number) => {
    const stop = Math.min(Date.now() + ms, deadline);
    while (Date.now() < stop) { if (done()) return true; if (exited()) return done(); await Bun.sleep(100); }
    return done();
  };
  try {
    if (!await until(() => /for shortcuts/.test(screenText(buf)), 15_000)) {
      receipt.alive_at_ready_cutoff = !exited();
      throw new AgyError(!receipt.alive_at_ready_cutoff && !buf ? "no-agy" : Date.now() >= deadline ? "timeout" : "not-ready");
    }
    receipt.ready_ms = elapsed();
    await Bun.sleep(300);
    const typed = buf.length;
    for (const ch of "/usage") { send(ch); await Bun.sleep(60); }
    // The slash menu only opens when "/" arrived first: its line for /usage proves Enter runs the command, not a prompt.
    if (!await until(() => screenText(buf.slice(typed)).includes("View model quota usage"), 4000)) throw new AgyError("no-menu");
    await Bun.sleep(300);
    const asked = buf.length, readAt = now();
    send("\r");
    let quota: AgyQuota | null = null;
    const parsed = () => {
      try { quota = parseAgyUsage(buf.slice(asked), readAt); } catch { quota = null; }
      return (quota as AgyQuota | null)?.pools.length === AGY_POOLS.length;
    };
    await until(parsed, 10_000);
    if (!quota) throw new AgyError(Date.now() >= deadline ? "timeout" : /Models & Quota/.test(screenText(buf.slice(asked))) ? "garbled" : "no-panel");
    return quota;
  } catch (e) {
    o.failedScreen?.(masked(screenText(buf)));
    throw e;
  } finally {
    receipt.first_byte_ms = firstByteMs;
    receipt.raw_bytes = rawBytes;
    receipt.exit_code = proc.exitCode;
    receipt.signal = proc.signalCode;
    await close(proc, send, exited);
    try { term.close(); } catch {}
  }
}

async function close(proc: ReturnType<typeof Bun.spawn>, send: (s: string) => void, exited: () => boolean) {
  if (!exited()) {
    send("\x1b"); await Bun.sleep(300); send("\x03"); await Bun.sleep(300); send("\x03");
  }
  // These waits run past the read deadline on purpose: agy is always stopped before this returns.
  const wait = async (ms: number) => { const stop = Date.now() + ms; while (!exited() && Date.now() < stop) await Bun.sleep(50); };
  await wait(2000);
  // agy leads its own process group under the pseudo-terminal; signalling -pid also stops anything it started
  // (updater, MCP servers). When agy is not a group leader, -pid names no group and the call is a no-op (ESRCH).
  const signal = (sig: NodeJS.Signals) => { try { process.kill(-proc.pid, sig); } catch {} try { proc.kill(sig); } catch {} };
  if (!exited()) { signal("SIGTERM"); await wait(2000); }
  if (!exited()) { signal("SIGKILL"); await wait(1000); }
  // agy may have exited on Ctrl-C and left children behind: clear the group either way.
  try { process.kill(-proc.pid, "SIGTERM"); await Bun.sleep(300); process.kill(-proc.pid, "SIGKILL"); } catch {}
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
/** A five-hour meter is a number, or off with no number and no refresh time beside it. */
function fiveHourOf(v: unknown): Meter | OffMeter | null {
  const m = rec(v);
  if (!("off" in m)) return meterOf(v);
  // An "off" beside a number or a refresh time contradicts itself: refused, not guessed.
  return m.left_pct === null && m.refreshes_at === null && AGY_OFF.includes(m.off as OffMeter["off"])
    ? { left_pct: null, refreshes_at: null, off: m.off as OffMeter["off"] } : null;
}
/** Rebuild every level from untrusted JSON: fixed pool ids and labels, bounded model names, no extra keys. */
export function validAgyFile(raw: unknown): AgyFile | null {
  const r = rec(raw), attempted_at = iso(r.attempted_at);
  if (!attempted_at) return null;
  const last_error = AGY_ERRORS.includes(r.last_error as AgyErrorCode) ? r.last_error as AgyErrorCode : null;
  const read_at = iso(r.read_at);
  const pools = read_at && Array.isArray(r.pools) ? AGY_POOLS.flatMap(([id, label]) => {
    const p = rec((r.pools as unknown[]).find(x => rec(x).id === id));
    const weekly = meterOf(p.weekly), five_hour = fiveHourOf(p.five_hour);
    if (!weekly || !five_hour) return [];
    const models = Array.isArray(p.models) ? p.models.filter((m): m is string => typeof m === "string" && MODEL.test(m)).slice(0, 20) : [];
    return [{ id, label, models, weekly, five_hour }];
  }) : [];
  return { read_at: pools.length ? read_at : null, pools, attempted_at, last_error };
}

export const agyDir = (env: Record<string, string | undefined> = process.env) => env.TOKENLAYER_AGY_DIR || join(homedir(), ".config/tokenlayer");
export const agyFile = (dir = agyDir()) => join(dir, "agy-quota.json");
/** Opt-in diagnosis (TOKENLAYER_AGY_DEBUG=<file>): a failed read's screen, e-mail addresses masked, in a mode-600 file. */
const debugScreen = (text: string) => {
  const to = process.env.TOKENLAYER_AGY_DEBUG;
  if (to) void writePrivate(to, text).catch(() => {});
};

/** The dashboard's read: a private (mode 600) regular file under 16 KiB, else null. Never throws. */
export async function readAgyFile(file = agyFile()): Promise<AgyFile | null> {
  try {
    const fd = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const st = await fd.stat();
      if (!st.isFile() || (st.mode & 0o777) !== 0o600 || st.size > 16_384) return null;
      return validAgyFile(JSON.parse(await fd.readFile("utf8")));
    } finally { await fd.close(); }
  } catch { return null; }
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

/** A run takes at most ~40 s (30 s deadline + close); a lock older than this is stale whoever holds its pid now. */
export const LOCK_MAX_AGE_MS = 5 * 60_000;
/** A lock just created but not yet holding its pid belongs to a reader that is starting. */
const LOCK_FRESH_MS = 5_000;

/** One reader at a time: a lock file holding the owner's pid. A lock is taken over once when its owner is gone or
 * when it is older than LOCK_MAX_AGE_MS (a reboot or pid reuse can make an old pid look alive). */
export async function withLock<T>(dir: string, run: () => Promise<T>, now: () => number = Date.now): Promise<T> {
  const lock = join(dir, "agy-quota.lock");
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = await open(lock, "wx", 0o600);
      try { await fd.writeFile(String(process.pid)); } finally { await fd.close(); }
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || attempt) throw new AgyError("busy");
      const age = now() - ((await stat(lock).catch(() => null))?.mtimeMs ?? 0);
      const text = (await readFile(lock, "utf8").catch(() => "")).trim();
      if (!text && age < LOCK_FRESH_MS) throw new AgyError("busy");
      const pid = Number(text);
      let alive = false;
      try { alive = Number.isInteger(pid) && pid > 0 && process.kill(pid, 0); } catch {}
      if (alive && age < LOCK_MAX_AGE_MS) throw new AgyError("busy");
      await rm(lock, { force: true });
    }
  }
  try { return await run(); } finally { await rm(lock, { force: true }); }
}

async function readLockedPanel(dir: string, o: ReadOptions, report?: (summary: string) => void) {
  return withLock(dir, async () => {
    const receipt = newReceipt();
    try {
      return await readAgyPanel(o, receipt);
    } catch (e) {
      receipt.error = e instanceof AgyError ? e.code : "garbled";
      throw e;
    } finally {
      const saved = await appendReceipt(dir, receipt).then(() => true, () => false);
      const { spawn, pid, first_byte_ms, raw_bytes, ready_ms, exit_code, signal, alive_at_ready_cutoff } = receipt;
      report?.(`startup spawn=${spawn} pid=${pid} first_ms=${first_byte_ms} bytes=${raw_bytes} ready_ms=${ready_ms}`
        + ` alive_at_cutoff=${alive_at_ready_cutoff} exit=${signal ?? exit_code}${saved ? "" : " receipt_write=failed"}`);
    }
  });
}

/** One scheduled run: read, then replace the private file. A failure keeps the last good reading and names the failure. */
export async function runOnce(o: ReadOptions & { dir?: string } = {}, report?: (summary: string) => void) {
  const dir = o.dir ?? agyDir(), file = agyFile(dir), now = o.now ?? Date.now;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const cwd = o.cwd ?? join(dir, "agy-cwd");
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  let next: AgyFile;
  try {
    const q = await readLockedPanel(dir, { failedScreen: debugScreen, ...o, cwd, args: o.args ?? agyArgs(cwd) }, report);
    next = { read_at: q.read_at, pools: q.pools, attempted_at: new Date(now()).toISOString(), last_error: null };
  } catch (e) {
    const code: AgyErrorCode = e instanceof AgyError ? e.code : "garbled";
    if (code === "busy") return { file: null, error: code };
    const prev = await readAgyFile(file);
    next = { read_at: prev?.read_at ?? null, pools: prev?.pools ?? [], attempted_at: new Date(now()).toISOString(), last_error: code };
  }
  await writePrivate(file, JSON.stringify(next) + "\n");
  return { file: next, error: next.last_error };
}

if (import.meta.main) {
  const print = process.argv.includes("--print");
  const stamp = () => new Date().toISOString();
  let startup = "";
  const report = (summary: string) => { startup = ` · ${summary}`; };
  try {
    if (print) {
      // Print the parsed JSON without updating the saved quota. This still records a startup receipt.
      const dir = agyDir();
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const cwd = join(dir, "agy-cwd");
      await mkdir(cwd, { recursive: true, mode: 0o700 });
      writeOut(JSON.stringify(await readLockedPanel(dir, { cwd, args: agyArgs(cwd), failedScreen: debugScreen }, report), null, 2));
    } else {
      const { file, error } = await runOnce({}, report);
      const summary = file?.pools.map(p => `${p.id} weekly ${p.weekly.left_pct}% left, 5h ${"off" in p.five_hour ? `off (${p.five_hour.off})` : `${p.five_hour.left_pct}% left`}`).join("; ");
      writeOut(`${stamp()} agy quota ${error ? `read failed: ${error}` : `read: ${summary}`}${startup}`);
      if (error) process.exitCode = 1;
    }
  } catch (e) {
    writeErr(`${stamp()} agy quota read failed: ${e instanceof AgyError ? e.code : "unexpected error"}${startup}`);
    process.exitCode = 1;
  }
}
