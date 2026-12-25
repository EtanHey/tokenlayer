import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClickHouse } from "../../src/lib/clickhouse";
import { waitForChildExit } from "../../src/lib/local-clickhouse";

const freePort = () => {
  const l = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  try { return l.port; } finally { l.stop(true); }
};

/** A throwaway server that can be SIGKILLed and started again on the same data (startLocalClickHouse deletes its data). */
export async function startKillableClickHouse(keepFreeSpaceBytes = 0) {
  const root = join(import.meta.dir, "../../.local");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "ch-kill-"));
  mkdirSync(join(dir, "data"));
  const http = freePort(), tcp = freePort(), url = `http://127.0.0.1:${http}`;
  writeFileSync(join(dir, "config.xml"), `<clickhouse><profiles><default/></profiles><users><default><password/>
    <networks><ip>127.0.0.1</ip></networks><profile>default</profile><quota>default</quota></default></users><quotas><default/></quotas></clickhouse>`);
  const start = async () => {
    const proc = Bun.spawn([Bun.which("clickhouse")!, "server", `--config-file=${join(dir, "config.xml")}`, "--",
      `--http_port=${http}`, `--tcp_port=${tcp}`, "--listen_host=127.0.0.1", `--path=${join(dir, "data")}/`,
      `--storage_configuration.disks.default.keep_free_space_bytes=${keepFreeSpaceBytes}`,
      `--logger.log=${join(dir, "server.log")}`, `--logger.errorlog=${join(dir, "server.err.log")}`, "--logger.console=0"],
    { cwd: dir, stdout: "ignore", stderr: "ignore", env: { ...process.env, CLICKHOUSE_WATCHDOG_ENABLE: "0" } });
    for (const deadline = Date.now() + 30_000; ; await Bun.sleep(50)) {
      if (proc.exitCode !== null || Date.now() > deadline) throw Error(`clickhouse did not start (logs in ${dir})`);
      try { if ((await fetch(`${url}/ping`)).ok) return proc; } catch { /* not up yet */ }
    }
  };
  let proc = await start();
  const kill = async () => { proc.kill("SIGKILL"); await waitForChildExit(proc, dir, "kill"); };
  const client = new ClickHouse({ url, user: "default", password: "", database: "tokenlayer" });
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
      await kill();
      for (const file of blocked) unlinkSync(file);
      blocked = [];
      proc = await start();
    },
    async stop() { await kill(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); },
  };
}
