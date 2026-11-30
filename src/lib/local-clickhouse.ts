import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
type Spare = { proc: ReturnType<typeof Bun.spawn>; dir: string; key: string; cancelled?: boolean };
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

const reportedZombies = new WeakSet<object>();
function childExited(proc: ReturnType<typeof Bun.spawn>, phase: string): boolean {
  if (proc.exitCode !== null || proc.signalCode != null) return true;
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
 * Sleeping/D-state leaders and unavailable state never count as zombie exit evidence.
 */
export function readZombieLeader(pid: number): { zombie: boolean; threads: string } {
  let zombie = false;
  let threads = "unknown";
  try {
    if (process.platform === "linux") {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      zombie = /^State:\s+Z(?:\s|$)/m.test(status);
      threads = /^Threads:\s+(\d+)/m.exec(status)?.[1] ?? "unknown";
    } else if (process.platform === "darwin") {
      const result = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], {
        stdout: "pipe", stderr: "ignore", timeout: 200,
      });
      zombie = result.exitCode === 0 && /^Z/.test(result.stdout.toString().trim());
    }
  } catch {} // unavailable state is not exit evidence; retain the bounded wait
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
      } catch (error) { fields.push(`${file}=${(error as NodeJS.ErrnoException).code ?? "unavailable"}`); }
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
  for (const spare of spares) {
    // Wait for an inert child before unlinking: a starting server could recreate files.
    const deadline = Date.now() + 2000;
    while (!childExited(spare.proc, "exit")) {
      if (Date.now() >= deadline) throw Error(`pre-warm child exit could not be confirmed: pid=${spare.proc.pid}, phase=exit, ${exitDiagnosis(spare.proc)}, logs in ${spare.dir}`);
      Bun.sleepSync(1);
    }
    rmSync(spare.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    prewarm.starting.delete(spare);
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
    spare.cancelled = true; // prevent a cancelled startup from spawning a replacement
    spare.proc.kill("SIGKILL");
    await waitForChildExit(spare.proc, spare.dir, "prewarm drain");
    prewarm.starting.delete(spare);
    rmSync(spare.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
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
  return spare.then(local => {
    // A taken spare is the caller's own server now: stopPrewarmedLocalClickHouse no longer touches it.
    const taken = spareOf.get(local)!;
    prewarm.starting.delete(taken);
    if (taken.proc.exitCode === null) return local;
    rmSync(taken.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    return cold();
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
  const root = join(import.meta.dir, "..", "..", ".local");
  mkdirSync(root, { recursive: true });
  for (let attempt = 1; ; attempt++) {
    const dir = mkdtempSync(join(root, "ch-it-"));
    mkdirSync(join(dir, "data"), { recursive: true });
    const { http, tcp } = allocatePorts();
    // Each suite can own several cold/pre-warmed servers. Host-sized defaults
    // (notably 512 scheduler threads per server) make startup/teardown expensive.
    // Keep this in the throwaway server config, never the deployed configuration.
    writeFileSync(join(dir, 'config.xml'), `<clickhouse>
      <max_server_memory_usage>${2 * 1024 ** 3}</max_server_memory_usage>
      <mark_cache_size>1048576</mark_cache_size>
      <uncompressed_cache_size>0</uncompressed_cache_size>
      <index_mark_cache_size>0</index_mark_cache_size>
      <background_pool_size>2</background_pool_size>
      <background_merges_mutations_concurrency_ratio>2</background_merges_mutations_concurrency_ratio>
      <background_schedule_pool_size>2</background_schedule_pool_size>
      <background_buffer_flush_schedule_pool_size>1</background_buffer_flush_schedule_pool_size>
      <background_message_broker_schedule_pool_size>1</background_message_broker_schedule_pool_size>
      <background_distributed_schedule_pool_size>1</background_distributed_schedule_pool_size>
      <background_move_pool_size>1</background_move_pool_size>
      <background_fetches_pool_size>1</background_fetches_pool_size>
      <background_common_pool_size>1</background_common_pool_size>
      <merge_tree>
        <!-- These must fit background_pool_size * concurrency_ratio (2 * 2). -->
        <number_of_free_entries_in_pool_to_lower_max_size_of_merge>1</number_of_free_entries_in_pool_to_lower_max_size_of_merge>
        <number_of_free_entries_in_pool_to_execute_mutation>1</number_of_free_entries_in_pool_to_execute_mutation>
        <number_of_free_entries_in_pool_to_execute_optimize_entire_partition>1</number_of_free_entries_in_pool_to_execute_optimize_entire_partition>
      </merge_tree>
      <profiles><default><max_threads>2</max_threads><max_insert_threads>1</max_insert_threads></default></profiles>
      <users><default><password/><networks><ip>127.0.0.1</ip></networks><profile>default</profile><quota>default</quota></default></users>
      <quotas><default/></quotas>
      ${options.queryLog ? '<query_log><database>system</database><table>query_log</table><flush_interval_milliseconds>1000</flush_interval_milliseconds></query_log>' : ''}
    </clickhouse>`);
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
        "--mysql_port=0",
        "--postgresql_port=0",
        "--interserver_http_port=0",
      ],
      { cwd: dir, stdout: "ignore", stderr: "ignore", env: { ...process.env, CLICKHOUSE_WATCHDOG_ENABLE: "0" } },
    );
    const spare: Spare | null = spareKey === undefined ? null : { proc, dir, key: spareKey };
    if (spare) prewarm.starting.add(spare);
    const url = `http://127.0.0.1:${http}`;
    const deadline = Date.now() + 30_000;
    for (;;) {
      // A different server can answer on a port claimed between allocation and spawn.
      if (proc.exitCode !== null || Date.now() > deadline) {
        const exitedEarly = proc.exitCode !== null;
        proc.kill("SIGKILL");
        await waitForChildExit(proc, dir, "startup cleanup");
        if (spare && (spare.cancelled || !prewarm.starting.delete(spare))) throw new Error("pre-warmed local clickhouse was stopped before use");
        if (exitedEarly && attempt < 3) break;
        let tail = "server.err.log unavailable";
        try {
          const lines = readFileSync(join(dir, "server.err.log"), "utf8").trimEnd().split("\n");
          tail = lines.slice(-20).join("\n");
          const lastError = lines.filter(line => /<(Error|Fatal)>/.test(line)).pop();
          if (lastError && !tail.includes(lastError)) tail = `${lastError}\n${tail}`;
        } catch {}
        throw new Error(`local clickhouse did not start after ${attempt} attempt(s) (logs in ${dir})\n${tail}`);
      }
      try {
        const ready = readFileSync(join(dir, "server.log"), "utf8").includes("Application: Ready for connections.");
        const res = await fetch(`${url}/ping`, { signal: AbortSignal.timeout(1000) });
        if (ready && res.ok && proc.exitCode === null) {
          const local: LocalClickHouse = {
            client: new ClickHouse({ url, user: "default", password: "", database: "tokenlayer" }),
            stop: async () => {
              proc.kill("SIGKILL");
              await waitForChildExit(proc, dir, "stop");
              rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
            },
          };
          if (spare) spareOf.set(local, spare);
          return local;
        }
      } catch {}
      await Bun.sleep(200);
    }
  }
}
