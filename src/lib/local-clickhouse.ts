import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClickHouse } from "./clickhouse";
import { writeErr } from "./egress";
import { dlopen, ptr } from "bun:ffi";

/** Path to a local clickhouse binary, or null (integration tests then skip). Never the M1. */
export function clickhouseBinary(): string | null {
  if (process.env.TOKENLAYER_SKIP_IT === "1") return null;
  return Bun.which("clickhouse");
}

export type LocalClickHouse = { client: ClickHouse; stop: () => Promise<void> };

function freePorts() {
  const http = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  try {
    const tcp = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try { return { http: http.port, tcp: tcp.port }; }
    finally { tcp.stop(true); }
  } finally { http.stop(true); }
}

export type LocalClickHouseOptions = {
  queryLog?: boolean;
  keepFreeSpaceBytes?: number;
  /** Runs on the fresh server before it is handed over (e.g. applySchema); a failure stops the server and throws. */
  prepare?: (client: ClickHouse) => Promise<unknown>;
};

/**
 * Test-only pre-warming (tests/preload.ts turns it on). Once a set of options has been asked for twice,
 * up to `depth` servers with those options are started in the background for the next caller. Every
 * caller still gets its own fresh server process and data directory; only the start (and `prepare`)
 * overlaps earlier work. Spares are kept for the 3 most recently used option sets; older ones are stopped.
 * Off unless enabled, so production callers (src/archaeology/validation.ts) never leave a spare running.
 */
type Spare = { proc: ReturnType<typeof Bun.spawn>; dir: string; key: string; timing: boolean; cancelled?: boolean };
const KEPT_OPTION_SETS = 3;
const prewarm = {
  depth: 0,
  asked: new Map<string, number>(),
  ready: new Map<string, Promise<LocalClickHouse>[]>(), // insertion order = least recently used first
  starting: new Set<Spare>(),
};
const prepareIds = new Map<NonNullable<LocalClickHouseOptions["prepare"]>, number>();
const prepareId = (prepare: LocalClickHouseOptions["prepare"]) => {
  if (!prepare) return 0;
  if (!prepareIds.has(prepare)) prepareIds.set(prepare, prepareIds.size + 1);
  return prepareIds.get(prepare)!;
};
const optionsKey = (options: LocalClickHouseOptions) =>
  `${options.queryLog === true}|${options.keepFreeSpaceBytes ?? 0}|${prepareId(options.prepare)}`;

let exitHooked = false;
/** Set the pre-warm depth (0 = off) and return the previous one. Spares are always stopped on exit. */
export function prewarmLocalClickHouse(depth: number): number {
  const previous = prewarm.depth;
  prewarm.depth = Number.isFinite(depth) ? Math.max(0, Math.floor(depth)) : 0;
  if (prewarm.depth && !exitHooked) {
    exitHooked = true;
    process.on("exit", () => { stopPrewarmedLocalClickHouse(); });
    let terminating = false;
    for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
      process.on(signal, () => {
        if (terminating) return;
        terminating = true;
        prewarm.depth = 0;
        // Exit remains bounded even if a child never acknowledges SIGKILL.
        const deadline = setTimeout(() => process.exit(code), 2000);
        void drainPrewarmedLocalClickHouse().catch(() => {}).finally(() => {
          clearTimeout(deadline);
          process.exit(code);
        });
      });
    }
  }
  return previous;
}

// An exit hook cannot yield to Bun's reaper: exitCode/signalCode may still be null
// after SIGKILL, and kill(pid, 0) succeeds for zombies. POSIX waitid with WNOWAIT
// observes an owned child's exit without stealing the wait status from proc.exited.
let exitObserver: ReturnType<typeof createExitObserver> | undefined;
function createExitObserver() {
  const darwin = process.platform === "darwin";
  if (!darwin && process.platform !== "linux") throw Error("unsupported pre-warm exit observer platform");
  const library = dlopen(darwin ? "libSystem.B.dylib" : "libc.so.6", {
    waitid: { args: ["i32", "i32", "ptr", "i32"], returns: "i32" },
  });
  // siginfo_t is 104 bytes on Darwin and 128 on Linux; si_signo is its first int.
  const info = new Int32Array(32);
  const flags = 4 | 1 | (darwin ? 0x20 : 0x1000000); // WEXITED | WNOHANG | WNOWAIT
  return (pid: number) => {
    info.fill(0);
    return library.symbols.waitid(1, pid, ptr(info), flags) === 0 && info[0] !== 0; // P_PID
  };
}

/** Whether Bun saw the process end. One ended by a signal keeps `exitCode` null, so `exitCode` alone takes it for alive. */
const ended = (proc: ReturnType<typeof Bun.spawn>) => proc.exitCode !== null || proc.signalCode != null;

/**
 * Whether the server still serves. Its process can look alive when it does not: after a SIGTERM it closes its port and
 * then takes its time to exit, and Bun can see the end of a killed one later (on Linux it is a zombie until then).
 */
async function answers(url: string, proc: ReturnType<typeof Bun.spawn>): Promise<boolean> {
  try { return (await fetch(`${url}/ping`, { signal: AbortSignal.timeout(1000) })).ok && !ended(proc); }
  catch { return false; }
}

const reportedZombies = new WeakSet<object>();
function childExited(proc: ReturnType<typeof Bun.spawn>, phase: string): boolean {
  if (ended(proc)) return true;
  try { process.kill(proc.pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    throw error; // permission or probe failures are not exit evidence
  }
  if ((exitObserver ??= createExitObserver())(proc.pid)) return true;
  const { zombie, threads } = readZombieLeader(proc.pid);
  if (zombie && !reportedZombies.has(proc)) {
    reportedZombies.add(proc);
    writeErr(`local clickhouse zombie leader: pid=${proc.pid}, threads=${threads}, phase=${phase}`);
  }
  return zombie;
}

/** Shared OS evidence for teardown and tests: Z leaders are inert even if final threads remain.
 * X (dead) is a reaped process that Linux is still removing.
 * Sleeping/D-state leaders and unavailable state never count as zombie exit evidence.
 */
export function readZombieLeader(pid: number): { zombie: boolean; threads: string } {
  let zombie = false;
  let threads = "unknown";
  try {
    if (process.platform === "linux") {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      zombie = /^State:\s+[ZX](?:\s|$)/m.test(status);
      threads = /^Threads:\s+(\d+)/m.exec(status)?.[1] ?? "unknown";
    } else if (process.platform === "darwin") {
      const result = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], {
        stdout: "pipe", stderr: "ignore", timeout: 200,
      });
      zombie = result.exitCode === 0 && /^Z/.test(result.stdout.toString().trim());
    }
  } catch {} // read-failure: Unavailable state is not exit evidence, so retain the bounded wait.
  return { zombie, threads };
}

/** Process metadata only: never dump argv, environment or ClickHouse log contents. */
function exitDiagnosis(proc: ReturnType<typeof Bun.spawn>): string {
  const fields = [`cachedExit=${proc.exitCode}`, `cachedSignal=${proc.signalCode}`, `killed=${proc.killed}`];
  if (process.platform === "linux") {
    for (const file of ["status", "wchan", "stat", `task/${proc.pid}/children`] as const) {
      try {
        const raw = readFileSync(`/proc/${proc.pid}/${file}`, "utf8");
        const value = file === "status"
          ? raw.split("\n").filter(line => /^(Name|State|PPid|Threads|SigPnd|ShdPnd):/.test(line)).join("; ")
          : file === "stat" ? raw.slice(raw.lastIndexOf(")") + 2) : raw.trim();
        fields.push(`${file}=${value}`);
      } catch (error) { fields.push(`${file}=${(error as NodeJS.ErrnoException).code ?? "unavailable"}`); } // read-failure: Diagnostics record the error code instead of process details.
    }
  }
  return fields.join(", ");
}

/** A stalled Bun reaper promise must not hold teardown (or a beforeAll) forever.
 * Confirm OS exit independently; keep the directory if neither source confirms it.
 */
export async function waitForChildExit(proc: ReturnType<typeof Bun.spawn>, dir: string, phase: string): Promise<void> {
  let reaped = false;
  void proc.exited.then(() => { reaped = true; }, () => {});
  const deadline = Date.now() + 2000;
  while (!reaped && !childExited(proc, phase)) {
    if (Date.now() >= deadline) throw Error(`local clickhouse exit unconfirmed: pid=${proc.pid}, phase=${phase}, ${exitDiagnosis(proc)}, logs in ${dir}`);
    await Bun.sleep(10);
  }
}

/** Retry successful-but-incomplete removals too: zombie threads can leave directory entries. */
function removeLocalClickHouseDirectory(dir: string): void {
  for (let attempt = 0; attempt < 4; attempt++) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }); }
    catch (error) {
      if (attempt === 3 || !["ENOTEMPTY", "EBUSY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    if (!existsSync(dir)) return;
    if (attempt < 3) Bun.sleepSync(25);
  }
  throw Error(`local clickhouse directory removal unconfirmed: ${dir}`);
}

// Opt-in, numeric/allowlisted metadata only. A file survives a suite timeout and
// avoids changing stderr contracts in subprocess tests. CI renders every line.
// Labels are a closed vocabulary: never copy arbitrary environment text to CI logs.
function timingLabel(): string {
  const label = process.env.TOKENLAYER_CH_TIMING_LABEL;
  return label && ["base", "candidate", "property"].includes(label) ? label : "default";
}

let timingFailureReported = false;
function recordPhase(pid: number, phase: "spawn" | "startup cancelled" | "startup failed" | "ready" | "reload" | "stop" | "exit" | "prewarm drain" | "wait for exit" | "directory removal", started: number, dir?: string): void {
  try {
    const file = process.env.TOKENLAYER_CH_TIMING_FILE;
    if (!file) return;
    const milestones: { event: string; ms: number }[] = [];
    if (dir) {
      try {
        let first: number | undefined;
        for (const line of readFileSync(join(dir, "server.log"), "utf8").split("\n")) {
          const stamp = /^(\d{4}\.\d{2}\.\d{2} \d{2}:\d{2}:\d{2}\.\d{3})/.exec(line)?.[1];
          if (!stamp) continue;
          const time = Date.parse(stamp.replace(/^(\d{4})\.(\d{2})\.(\d{2}) /, "$1-$2-$3T"));
          if (!Number.isFinite(time)) continue;
          first ??= time;
          // Match only fixed message prefixes. Never retain host names, paths,
          // addresses, configuration values or the rest of a log message.
          // Specific listener names precede the legacy generic fallback.
          const message = /> [^:]+: (.*)$/.exec(line)?.[1] ?? "";
          const event = [
            "Starting ClickHouse", "starting up", "Available RAM", "Writing pid", "Set max number of threads",
            "Generating new RSA key pair.", "Requested any available port", "Loading configuration", "Initializing DateLUT.", "Initialized DateLUT",
            "Configuration parameter 'interserver_http_host'", "Initializing interserver credentials.",
            "DNS cache", "Updating DNS cache", "Updated DNS cache", "DNS caching disabled", "Update period",
            "Loading config", "Loaded config", "Loading metadata", "Loaded metadata.",
            "Parsed metadata", "Start asynchronous loading of databases",
            "Listening for replica communication (interserver)", "Listening for http://",
            "Listening for native protocol (tcp)", "Listening for MySQL compatibility protocol",
            "Listening for PostgreSQL compatibility protocol", "Listening for", "Ready for connections.",
          ].find(prefix => message.startsWith(prefix));
          if (event) milestones.push({ event, ms: time - first });
        }
      } catch {} // read-failure: Missing logs yield no timing milestones.
    }
    appendFileSync(file, JSON.stringify({ pid, suite: timingLabel(), phase, ms: Math.round(performance.now() - started), ...(dir ? { milestones } : {}) }) + "\n");
  } catch {
    if (!timingFailureReported) {
      timingFailureReported = true;
      try { writeErr("local clickhouse timing unavailable"); } catch {}
    }
  }
}

// Resolve super.exec at call time so existing client instrumentation and failure
// injection keep their normal dispatch semantics.
class TimedLocalClickHouse extends ClickHouse {
  constructor(config: ConstructorParameters<typeof ClickHouse>[0], private readonly pid: number) { super(config); }
  override async exec(sql: string, opts: Parameters<ClickHouse["exec"]>[1] = {}): Promise<string> {
    if (!/^\s*SYSTEM\s+RELOAD\s+CONFIG\s*;?\s*$/i.test(sql)) return super.exec(sql, opts);
    const started = performance.now();
    try { return await super.exec(sql, opts); }
    finally { recordPhase(this.pid, "reload", started); }
  }
}

/**
 * Stop pre-warmed servers nobody took: one option set's, or all of them (which also forgets what was asked).
 * Synchronous, so it also runs on `exit`.
 */
export function stopPrewarmedLocalClickHouse(key?: string): number {
  const spares = [...prewarm.starting].filter(spare => key === undefined || spare.key === key);
  if (key === undefined) { prewarm.ready.clear(); prewarm.asked.clear(); } else prewarm.ready.delete(key);
  for (const spare of spares) {
    spare.cancelled = true;
    try { spare.proc.kill("SIGKILL"); } catch {} // still signal every spare, then require exit evidence
  }
  const errors: unknown[] = [];
  for (const spare of spares) {
    try {
      const started = performance.now();
      // Wait for an inert child before unlinking: a starting server could recreate files.
      const deadline = Date.now() + 2000;
      while (!childExited(spare.proc, "exit")) {
        if (Date.now() >= deadline) throw Error(`pre-warm child exit could not be confirmed: pid=${spare.proc.pid}, phase=exit, ${exitDiagnosis(spare.proc)}, logs in ${spare.dir}`);
        Bun.sleepSync(1);
      }
      if (spare.timing) recordPhase(spare.proc.pid, "wait for exit", started);
      const removing = performance.now();
      removeLocalClickHouseDirectory(spare.dir);
      if (spare.timing) recordPhase(spare.proc.pid, "directory removal", removing);
      prewarm.starting.delete(spare);
      if (spare.timing) recordPhase(spare.proc.pid, "exit", started);
    } catch (error) { errors.push(error); }
  }
  if (errors.length) {
    // Preserve the first failure's diagnostic contract while retaining every cause.
    const first = errors[0];
    throw new AggregateError(errors, first instanceof Error ? first.message : String(first));
  }
  return spares.length;
}

/** Confirm owned children have exited before removing their directories (normal shutdown/eviction).
 * The synchronous stop above is only the best-effort process-exit fallback. SIGKILL of the
 * runner cannot be caught and requires a supervisor; no cleanup guarantee is made for it.
 */
export async function drainPrewarmedLocalClickHouse(key?: string): Promise<number> {
  const spares = [...prewarm.starting].filter(spare => key === undefined || spare.key === key);
  if (key === undefined) { prewarm.ready.clear(); prewarm.asked.clear(); } else prewarm.ready.delete(key);
  const results = await Promise.allSettled(spares.map(async spare => {
    const started = performance.now();
    spare.cancelled = true; // prevent a cancelled startup from spawning a replacement
    spare.proc.kill("SIGKILL");
    await waitForChildExit(spare.proc, spare.dir, "prewarm drain");
    if (spare.timing) recordPhase(spare.proc.pid, "wait for exit", started);
    const removing = performance.now();
    removeLocalClickHouseDirectory(spare.dir);
    if (spare.timing) recordPhase(spare.proc.pid, "directory removal", removing);
    prewarm.starting.delete(spare);
    if (spare.timing) recordPhase(spare.proc.pid, "prewarm drain", started);
  }));
  const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failures.length) throw new AggregateError(failures.map(r => r.reason), "pre-warm shutdown failed");
  return spares.length;
}

/** Start a throwaway `clickhouse server` on free ports under .local/ (gitignored). */
export async function startLocalClickHouse(options: LocalClickHouseOptions = {}, allocatePorts = freePorts): Promise<LocalClickHouse> {
  const cold = () => spawnPrepared(options, allocatePorts);
  // A caller with its own port allocator is testing the start itself; it always gets a cold start.
  if (prewarm.depth === 0 || allocatePorts !== freePorts) return cold();
  const key = optionsKey(options);
  const asked = (prewarm.asked.get(key) ?? 0) + 1;
  prewarm.asked.set(key, asked);
  const queue = prewarm.ready.get(key) ?? [];
  const spare = queue.shift();
  if (asked >= 2) {
    prewarm.ready.delete(key);
    prewarm.ready.set(key, queue); // most recently used
    for (const old of [...prewarm.ready.keys()].slice(0, -KEPT_OPTION_SETS)) await drainPrewarmedLocalClickHouse(old);
    while (queue.length < prewarm.depth) {
      const next = spawnPrepared(options, freePorts, key);
      next.catch(() => {}); // a spare that fails to start is replaced by a cold start when taken
      queue.push(next);
    }
  }
  if (!spare) return cold();
  return spare.then(async local => {
    const taken = spareOf.get(local)!;
    // Bun sends every child of the process, spares too, a SIGTERM when a test times out. So ask the server itself.
    const usable = await answers(local.client.config.url, taken.proc) && !taken.cancelled;
    try {
      if (!usable) await local.stop();
      // A taken spare is the caller's own server now: stopPrewarmedLocalClickHouse no longer touches it.
      prewarm.starting.delete(taken);
    } catch (error) {
      // The caller still gets a server. The dead one stays the pool's: its own cleanup tries again and throws if that fails.
      writeErr(`local clickhouse spare not cleaned up yet: ${error instanceof Error ? error.message : String(error)}`);
    }
    return usable ? local : cold();
  }, cold);
}

const spareOf = new WeakMap<LocalClickHouse, Spare>();

async function spawnPrepared(options: LocalClickHouseOptions, allocatePorts: typeof freePorts, spareKey?: string): Promise<LocalClickHouse> {
  const local = await spawnLocalClickHouse(options, allocatePorts, spareKey);
  if (!options.prepare) return local;
  try {
    await options.prepare(local.client);
  } catch (error) {
    const spare = spareOf.get(local);
    if (spare) prewarm.starting.delete(spare);
    await local.stop();
    throw error;
  }
  return local;
}

async function spawnLocalClickHouse(options: LocalClickHouseOptions, allocatePorts: typeof freePorts, spareKey?: string): Promise<LocalClickHouse> {
  const bin = clickhouseBinary();
  if (!bin) throw new Error("clickhouse binary not found");
  // Synthetic subprocess fixtures do not supply real server timings.
  const timing = !!process.env.TOKENLAYER_CH_TIMING_FILE && existsSync(bin);
  const root = join(import.meta.dir, "..", "..", ".local");
  mkdirSync(root, { recursive: true });
  for (let attempt = 1; ; attempt++) {
    const dir = mkdtempSync(join(root, "ch-it-"));
    mkdirSync(join(dir, "data"), { recursive: true });
    const { http, tcp } = allocatePorts();
    // Always use our minimal config: embedded defaults enable compatibility
    // listeners, and port 0 requests a random port rather than disabling one.
    // Omitting these keys in an explicit config disables them (ClickHouse 26.10).
    writeFileSync(join(dir, 'config.xml'), `<clickhouse>
      <profiles><default/></profiles>
      <users><default><password/><networks><ip>127.0.0.1</ip></networks><profile>default</profile><quota>default</quota></default></users>
      <quotas><default/></quotas>
      ${options.queryLog ? '<query_log><database>system</database><table>query_log</table><flush_interval_milliseconds>1000</flush_interval_milliseconds></query_log>' : ''}
    </clickhouse>`);
    const spawned = performance.now();
    const proc = Bun.spawn(
      [
        bin,
        "server",
        `--config-file=${join(dir, 'config.xml')}`,
        "--",
        `--http_port=${http}`,
        `--tcp_port=${tcp}`,
        "--listen_host=127.0.0.1",
        `--path=${join(dir, "data")}/`,
        `--storage_configuration.disks.default.keep_free_space_bytes=${options.keepFreeSpaceBytes ?? 0}`,
        `--logger.log=${join(dir, "server.log")}`,
        `--logger.errorlog=${join(dir, "server.err.log")}`,
        "--logger.console=0",
        "--logger.async=0",
      ],
      { cwd: dir, stdout: "ignore", stderr: "ignore", env: { ...process.env, CLICKHOUSE_WATCHDOG_ENABLE: "0" } },
    );
    if (timing) recordPhase(proc.pid, "spawn", spawned);
    const spare: Spare | null = spareKey === undefined ? null : { proc, dir, key: spareKey, timing };
    if (spare) prewarm.starting.add(spare);
    const url = `http://127.0.0.1:${http}`;
    const deadline = Date.now() + 30_000;
    for (;;) {
      // Shutdown owns killing/removal. A zombie can leave Bun's fields null, so
      // cancellation must not wait for cached exit or the 30-second ready deadline.
      if (spare?.cancelled) {
        if (timing) recordPhase(proc.pid, "startup cancelled", spawned);
        throw new Error("pre-warmed local clickhouse was stopped before use");
      }
      // A different server can answer on a port claimed between allocation and spawn.
      if (ended(proc) || Date.now() > deadline) {
        if (timing) recordPhase(proc.pid, "startup failed", spawned, dir);
        const exitedEarly = ended(proc);
        proc.kill("SIGKILL");
        await waitForChildExit(proc, dir, "startup cleanup");
        if (spare && (spare.cancelled || !prewarm.starting.has(spare))) throw new Error("pre-warmed local clickhouse was stopped before use");
        const retry = exitedEarly && attempt < 3;
        // A retried process has exited, so clean up its directory before handing
        // off ownership. Keep terminal failure logs for the error below.
        if (retry) removeLocalClickHouseDirectory(dir);
        if (spare) prewarm.starting.delete(spare);
        if (retry) break;
        let tail = "server.err.log unavailable";
        try {
          const lines = readFileSync(join(dir, "server.err.log"), "utf8").trimEnd().split("\n");
          tail = lines.slice(-20).join("\n");
          const lastError = lines.filter(line => /<(Error|Fatal)>/.test(line)).pop();
          if (lastError && !tail.includes(lastError)) tail = `${lastError}\n${tail}`;
        } catch {} // read-failure: Startup still throws with the log directory.
        throw new Error(`local clickhouse did not start after ${attempt} attempt(s) (logs in ${dir})\n${tail}`);
      }
      try {
        const ready = readFileSync(join(dir, "server.log"), "utf8").includes("Application: Ready for connections.");
        if (await answers(url, proc) && ready) {
          if (timing) recordPhase(proc.pid, "ready", spawned, dir);
          const config = { url, user: "default", password: "", database: "tokenlayer" };
          const client = timing ? new TimedLocalClickHouse(config, proc.pid) : new ClickHouse(config);
          const local: LocalClickHouse = {
            client,
            stop: async () => {
              const started = performance.now();
              proc.kill("SIGKILL");
              await waitForChildExit(proc, dir, "stop");
              if (timing) recordPhase(proc.pid, "wait for exit", started);
              const removing = performance.now();
              removeLocalClickHouseDirectory(dir);
              if (timing) recordPhase(proc.pid, "directory removal", removing);
              if (timing) recordPhase(proc.pid, "stop", started);
            },
          };
          if (spare) spareOf.set(local, spare);
          return local;
        }
      } catch {} // read-failure: Retry until the readiness deadline without claiming success.
      await Bun.sleep(200);
    }
  }
}
