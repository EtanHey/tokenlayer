#!/usr/bin/env bun
import { writeOut, writeErr, installErrorHandlers } from '../lib/egress';
installErrorHandlers();
// tokenlayer-drain: poll the CLIProxyAPI usage queue every 15s and insert into ClickHouse proxy_usage.
// Usage: bun src/drain/main.ts [--once]
// Env (or files listed in TOKENLAYER_ENV_FILES, default ~/.config/tokenlayer/{hub,clickhouse}.env):
//   CLIPROXY_MGMT_KEY, TOKENLAYER_HUB_URL (default http://127.0.0.1:8317), TOKENLAYER_HUB (default m1),
//   CLICKHOUSE_URL, CLICKHOUSE_USER, CLICKHOUSE_PASSWORD, CLICKHOUSE_DB,
//   TOKENLAYER_DRAIN_INTERVAL_MS (default 15000), TOKENLAYER_STATE_DIR (default ~/.local/state/tokenlayer/drain)
import { mkdirSync } from "node:fs";
import { limitDaemonLog } from "../lib/daemon-log";
import { flockLock } from "../lib/flock";
import { join } from "node:path";
import { ClickHouse, fixed } from "../lib/clickhouse";
import { expandHome, loadEnvFiles } from "../lib/env";
import { drainOnce } from "./drain";
import { Spool } from "./spool";

const once = process.argv.includes("--once");
if (!once) limitDaemonLog("drain");
const env = loadEnvFiles(
  (process.env.TOKENLAYER_ENV_FILES ?? "~/.config/tokenlayer/hub.env:~/.config/tokenlayer/clickhouse.env").split(":"),
);
const mgmtKey = env.CLIPROXY_MGMT_KEY;
if (!mgmtKey) {
  writeErr("tokenlayer-drain: CLIPROXY_MGMT_KEY is not set");
  process.exit(2);
}

const intervalMs = Number(env.TOKENLAYER_DRAIN_INTERVAL_MS ?? 15_000);
if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
  writeErr("tokenlayer-drain: TOKENLAYER_DRAIN_INTERVAL_MS must be a finite number above 0");
  process.exit(2);
}

const dir = expandHome(env.TOKENLAYER_STATE_DIR ?? join("~/.local/state/tokenlayer", "drain"));
mkdirSync(dir, { recursive: true, mode: 0o700 });
const release = flockLock(join(dir, "drain.lock"));
if (!release) {
  writeErr("tokenlayer-drain: cannot lock spool; check for another drain process or directory permissions");
  process.exit(1);
}
process.once("exit", release);

let polled = false;
const opts = {
  onPoll: () => { polled = true; },
  stopping: false,
  hubUrl: env.TOKENLAYER_HUB_URL ?? "http://127.0.0.1:8317",
  mgmtKey,
  hub: env.TOKENLAYER_HUB ?? "m1",
  clickhouse: fixed(ClickHouse.fromEnv(env)),
  spool: new Spool(dir),
  onInsertError: (err: unknown) => writeErr(`tokenlayer-drain: insert failed, spooled: ${(err as Error).message}`),
};

for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => (opts.stopping = true));

do {
  const started = Date.now();
  try {
    const r = await drainOnce(opts);
    if (once && opts.stopping && !polled) {
      writeErr("tokenlayer-drain: stopped before polling the usage queue");
      process.exitCode = 1;
    }
    if (r.drained || r.inserted || r.spooled || r.rejected) {
      writeOut(`${new Date().toISOString()} drained=${r.drained} inserted=${r.inserted} spooled=${r.spooled} rejected=${r.rejected}`);
    }
  } catch (err) {
    writeErr(`${new Date().toISOString()} tokenlayer-drain: ${(err as Error).message}`);
    if (once) process.exitCode = 1;
  }
  if (once) break;
  const wait = Math.max(0, intervalMs - (Date.now() - started));
  for (let waited = 0; waited < wait && !opts.stopping; waited += 250) await Bun.sleep(Math.min(250, wait - waited));
} while (!opts.stopping);
