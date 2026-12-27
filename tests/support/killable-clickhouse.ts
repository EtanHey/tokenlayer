import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dlopen } from "bun:ffi";
import { join } from "node:path";
import { ClickHouse } from "../../src/lib/clickhouse";
import { waitForChildExit } from "../../src/lib/local-clickhouse";
import { redactText } from "../../src/lib/redact";

export function freePorts() {
  const listen = () => Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const http = listen();
  try {
    const tcp = listen();
    try { return { http: http.port, tcp: tcp.port }; }
    finally { tcp.stop(true); }
  } finally { http.stop(true); }
}

// ClickHouse StatusFile takes flock(LOCK_EX | LOCK_NB). A zombie leader alone
// does not tell us whether the last thread has closed this descriptor.
async function waitForStatus(path: string, deadline: number) {
  const libc = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
    flock: { args: ["i32", "i32"], returns: "i32" },
  });
  try {
    const fd = openSync(path, "r+");
    try {
      while (libc.symbols.flock(fd, 2 | 4) !== 0) {
        if (Date.now() >= deadline) throw Error(`Timed out waiting for ${path} lock`);
        await Bun.sleep(10);
      }
    } finally { closeSync(fd); }
  } finally { libc.close(); }
}

/** A throwaway server that can be SIGKILLed and started again on the same data (startLocalClickHouse deletes its data). */
export async function startKillableClickHouse(keepFreeSpaceBytes = 0, allocatePorts = freePorts) {
  const root = join(import.meta.dir, "../../.local");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "ch-kill-"));
  try {
    return await launch(dir, keepFreeSpaceBytes, allocatePorts);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
}

async function launch(dir: string, keepFreeSpaceBytes: number, allocatePorts: typeof freePorts) {
  mkdirSync(join(dir, "data"));
  let { http, tcp } = allocatePorts();
  const url = () => `http://127.0.0.1:${http}`;
  writeFileSync(join(dir, "config.xml"), `<clickhouse><profiles><default/></profiles><users><default><password/>
    <networks><ip>127.0.0.1</ip></networks><profile>default</profile><quota>default</quota></default></users><quotas><default/></quotas></clickhouse>`);
  const status = join(dir, "data/status");
  const start = async (deadline: number, retry = false, freshRetries = 0): Promise<Bun.Subprocess> => {
    if (Date.now() >= deadline) throw Error(`ClickHouse startup deadline expired in ${dir}`);
    const log = join(dir, "server.err.log");
    const offset = Bun.file(log).size;
    const serverLog = join(dir, "server.log");
    const logStart = Bun.file(serverLog).size;
    const proc = Bun.spawn([Bun.which("clickhouse")!, "server", `--config-file=${join(dir, "config.xml")}`, "--",
      `--http_port=${http}`, `--tcp_port=${tcp}`, "--listen_host=127.0.0.1", `--path=${join(dir, "data")}/`,
      `--storage_configuration.disks.default.keep_free_space_bytes=${keepFreeSpaceBytes}`,
      `--logger.log=${serverLog}`, `--logger.errorlog=${log}`, "--logger.console=0", "--logger.async=0"],
    { cwd: dir, stdout: "ignore", stderr: "pipe", env: { ...process.env, CLICKHOUSE_WATCHDOG_ENABLE: "0" } });
    // XML parsing can fail before the logger is configured.
    const stderr = new Response(proc.stderr).text().catch(() => "");
    const ended = () => proc.exitCode !== null || proc.signalCode != null;
    while (!ended() && Date.now() < deadline) {
      try {
        // A different server can answer ping on a stolen port.
        if ((await Bun.file(serverLog).slice(logStart).text()).includes("Application: Ready for connections.")) {
          const signal = AbortSignal.timeout(Math.max(1, Math.min(500, deadline - Date.now())));
          const ping = await fetch(`${url()}/ping`, { signal });
          if (ping.ok && (await ping.text()).trim() === "Ok." && !ended()) return proc;
        }
      } catch { /* not up yet */ }
      await Bun.sleep(Math.max(0, Math.min(50, deadline - Date.now())));
    }
    const timedOut = !ended();
    if (timedOut) {
      proc.kill("SIGKILL");
      await waitForChildExit(proc, dir, "kill");
    }
    const exit = proc.exitCode ?? proc.signalCode ?? "pending";
    const errors = await Bun.file(log).slice(offset).text().catch(() => "");
    const lines = errors.split("\n").filter(line => /<(Error|Fatal)>/.test(line));
    const reason = lines.at(-1) ?? "";
    if (freshRetries && !timedOut && Date.now() < deadline && /Listen .*Address already in use/.test(reason)) {
      ({ http, tcp } = allocatePorts());
      return start(deadline, false, freshRetries - 1);
    }
    if (retry && !timedOut && Date.now() < deadline &&
        (reason.includes(`Cannot lock file ${status}. Another server instance in same directory is already running.`) ||
         /Listen .*Address already in use/.test(reason))) {
      if (reason.includes("Cannot lock file")) await waitForStatus(status, deadline);
      return start(deadline);
    }
    const detail = lines.length ? lines.slice(-3).join("\n") : timedOut ? "" : (await stderr).trim().slice(-1500);
    throw Error(`clickhouse did not start (${timedOut ? "timeout, " : ""}exit=${exit}): ${redactText(detail)}`);
  };
  let proc = await start(Date.now() + 30_000, false, 2);
  const kill = async () => {
    if (proc.exitCode !== null || proc.signalCode != null) return;
    if (!proc.killed) proc.kill("SIGKILL");
    // On Linux Bun's cached exit can lag the OS. Check the lock separately below.
    if (process.platform === "linux") return waitForChildExit(proc, dir, "kill");
    const until = Date.now() + 2000;
    while (proc.exitCode === null && proc.signalCode == null) {
      if (Date.now() >= until) throw Error(`ClickHouse exit unconfirmed in ${dir}`);
      await Bun.sleep(10);
    }
  };
  const client = new ClickHouse({ url: url(), user: "default", password: "", database: "tokenlayer" });
  let blocked: string[] = [];
  return {
    client,
    /**
     * Make the commit of the table's next parts in `partition` fail: a plain file already has each name the part would be
     * renamed to. By then ClickHouse 26.10 has written the insert's token to deduplication_logs. This is the state
     * that a SIGKILL between those two steps leaves, without having to hit that moment (about 0.1 ms).
     */
    async blockCommits(table: string, partition: string) {
      const [row] = await client.queryJSON<{ path: string }>(
        `SELECT data_paths[1] AS path FROM system.tables WHERE database = 'tokenlayer' AND name = '${table}'`);
      for (let n = 1; n <= 50; n++) for (const level of [0, 1]) blocked.push(join(row!.path, `${partition}_${n}_${n}_${level}`));
      for (const file of blocked) writeFileSync(file, "", { flag: "wx" });
    },
    async killAndRestart() {
      const deadline = Date.now() + 30_000;
      await kill();
      await waitForStatus(status, deadline);
      for (const file of blocked) unlinkSync(file);
      blocked = [];
      proc = await start(deadline, true);
    },
    async stop() { await kill(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); },
  };
}
